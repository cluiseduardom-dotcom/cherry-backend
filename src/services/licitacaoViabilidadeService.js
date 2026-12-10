'use strict';

// Núcleo da análise de viabilidade de licitações (Painel GiroNex). Regras:
//  - empresa_id vem SEMPRE do vínculo do operador no servidor (empresaDoOperador), nunca do cliente;
//  - toda consulta filtra por empresa_id na própria query;
//  - o resultado financeiro é calculado aqui (motor viabilidadeLicitacao), nunca aceito do painel;
//  - finalizar congela um snapshot com hash; depois disso o banco recusa qualquer alteração.

const crypto = require('node:crypto');
const db = require('../config/db');
const AppError = require('../errors/AppError');
const { calcularViabilidade, simularLances, EntradaViabilidadeInvalida } = require('../utils/viabilidadeLicitacao');
const { hojeSP, dataDoBanco } = require('../utils/dataSaoPaulo');

const CAMPOS_PREMISSAS = [
    'faturamento', 'valor_estimado_total', 'regime_tributario', 'aliquota_impostos_pct', 'aliquota_origem',
    'aliquota_validada', 'aliquota_validada_por', 'despesas_variaveis_pct', 'despesas_fixas', 'frete_compra_adicional',
    'frete_entrega', 'embalagem', 'seguro', 'outras_despesas', 'margem_desejada_pct', 'margem_minima_pct',
    'capital_disponivel', 'prazo_pagamento_fornecedor_dias', 'prazo_recebimento_orgao_dias'
];

// JSON com chaves ordenadas: o mesmo conteúdo dá sempre o mesmo hash.
function jsonCanonico(valor) {
    if (Array.isArray(valor)) return `[${valor.map(jsonCanonico).join(',')}]`;
    if (valor && typeof valor === 'object' && !(valor instanceof Date)) {
        return `{${Object.keys(valor).sort().filter((k) => valor[k] !== undefined)
            .map((k) => `${JSON.stringify(k)}:${jsonCanonico(valor[k])}`).join(',')}}`;
    }
    return JSON.stringify(valor instanceof Date ? valor.toISOString() : valor);
}

const sha256 = (valor) => crypto.createHash('sha256').update(jsonCanonico(valor)).digest('hex');

async function emTransacao(fn) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const r = await fn(client);
        await client.query('COMMIT');
        return r;
    } catch (erro) {
        await client.query('ROLLBACK').catch(() => {});
        throw erro;
    } finally {
        client.release();
    }
}

async function empresaDoOperador(operadorId, client = db) {
    const { rows } = await client.query(
        `SELECT v.empresa_id FROM plataforma_operador_empresas v JOIN empresas e ON e.id = v.empresa_id
          WHERE v.operador_id = $1 AND e.status = 'ativa'`,
        [operadorId]
    );
    if (!rows.length) throw new AppError('Operador sem empresa vinculada para análise de licitações.', 403);
    return rows[0].empresa_id;
}

function cnpjAnoSequencial(numeroControle) {
    const m = String(numeroControle).match(/^(\d{14})-\d+-(\d+)\/(\d{4})$/);
    return m ? { orgao_cnpj: m[1], sequencial_compra: Number(m[2]), ano_compra: Number(m[3]) } : {};
}

// Idempotente: o mesmo edital para a mesma empresa vira sempre a mesma oportunidade (a primeira importação vale).
async function importarOportunidade(empresaId, operadorId, { numero_controle_pncp: controle, dados_importados: dados, origem_dados: origem }, client = db) {
    const ids = cnpjAnoSequencial(controle);
    const inserida = await client.query(
        `INSERT INTO licitacao_oportunidades
             (empresa_id, numero_controle_pncp, orgao_cnpj, ano_compra, sequencial_compra, dados_importados, origem_dados, hash_importacao, importado_por)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (empresa_id, numero_controle_pncp) DO NOTHING
         RETURNING *`,
        [empresaId, controle, ids.orgao_cnpj ?? null, ids.ano_compra ?? null, ids.sequencial_compra ?? null,
            JSON.stringify(dados), origem, sha256(dados), operadorId]
    );
    if (inserida.rows.length) return { oportunidade: inserida.rows[0], criada: true };
    const { rows } = await client.query(
        'SELECT * FROM licitacao_oportunidades WHERE empresa_id = $1 AND numero_controle_pncp = $2',
        [empresaId, controle]
    );
    return { oportunidade: rows[0], criada: false };
}

async function inserirItem(client, empresaId, analiseId, item) {
    const { rows } = await client.query(
        `INSERT INTO licitacao_analise_itens
             (empresa_id, analise_id, numero_item, participa, codigo_catalogo, descricao, marca_referencia, quantidade, unidade,
              valor_unitario_estimado, valor_total_estimado, origem, dados_importados, observacoes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id, numero_item`,
        [empresaId, analiseId, item.numero_item, item.participa ?? true, item.codigo_catalogo ?? null, item.descricao,
            item.marca_referencia ?? null, item.quantidade, item.unidade ?? null, item.valor_unitario_estimado ?? null,
            item.valor_total_estimado ?? null, item.origem, item.dados_importados ? JSON.stringify(item.dados_importados) : null,
            item.observacoes ?? null]
    );
    return rows[0];
}

// Nova análise (rascunho) de uma oportunidade da empresa. A versão é sequencial por oportunidade: o FOR UPDATE na
// oportunidade serializa duas criações simultâneas.
async function criarAnalise(empresaId, operadorId, dados) {
    return emTransacao(async (client) => {
        const op = await client.query(
            'SELECT id FROM licitacao_oportunidades WHERE id = $1 AND empresa_id = $2 FOR UPDATE',
            [dados.oportunidade_id, empresaId]
        );
        if (!op.rows.length) throw new AppError('Oportunidade não encontrada.', 404);
        const { rows: [{ proxima }] } = await client.query(
            'SELECT COALESCE(MAX(versao), 0) + 1 AS proxima FROM licitacao_analises WHERE oportunidade_id = $1 AND empresa_id = $2',
            [dados.oportunidade_id, empresaId]
        );
        const premissas = dados.premissas || {};
        const colunas = CAMPOS_PREMISSAS.filter((c) => premissas[c] !== undefined);
        const valores = colunas.map((c) => premissas[c]);
        const { rows: [analise] } = await client.query(
            `INSERT INTO licitacao_analises
                 (empresa_id, oportunidade_id, versao, analise_origem_id, dados_licitacao, dados_importados_snapshot, requisitos, criado_por
                  ${colunas.map((c) => `, ${c}`).join('')})
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8 ${colunas.map((_, i) => `, $${i + 9}`).join('')})
             RETURNING id, versao`,
            [empresaId, dados.oportunidade_id, proxima, dados.analise_origem_id ?? null, JSON.stringify(dados.dados_licitacao || {}),
                dados.dados_importados_snapshot ? JSON.stringify(dados.dados_importados_snapshot) : null,
                JSON.stringify(dados.requisitos || []), operadorId, ...valores]
        );
        for (const item of dados.itens || []) await inserirItem(client, empresaId, analise.id, item);
        return analise;
    });
}

async function carregar(client, empresaId, analiseId, { travar = false } = {}) {
    const { rows } = await client.query(
        `SELECT a.*, o.numero_controle_pncp FROM licitacao_analises a
           JOIN licitacao_oportunidades o ON o.id = a.oportunidade_id AND o.empresa_id = a.empresa_id
          WHERE a.id = $1 AND a.empresa_id = $2 ${travar ? 'FOR UPDATE OF a' : ''}`,
        [analiseId, empresaId]
    );
    if (!rows.length) throw new AppError('Análise não encontrada.', 404);
    const itens = await client.query(
        `SELECT i.*, c.preco_unitario, c.frete_aquisicao, c.validade AS cotacao_validade, c.cotada_em, c.prazo_entrega_dias,
                c.garantia, c.condicoes_pagamento, c.emite_nota_fiscal, c.fornecedor_id, f.nome AS fornecedor_nome, f.cnpj_cpf AS fornecedor_cnpj
           FROM licitacao_analise_itens i
           LEFT JOIN licitacao_cotacoes c ON c.id = i.cotacao_escolhida_id AND c.empresa_id = i.empresa_id
           LEFT JOIN fornecedores f ON f.id = c.fornecedor_id AND f.empresa_id = c.empresa_id
          WHERE i.analise_id = $1 AND i.empresa_id = $2
          ORDER BY i.numero_item`,
        [analiseId, empresaId]
    );
    return { analise: rows[0], itens: itens.rows };
}

function entradaDoMotor(analise, itens, dataReferencia) {
    const premissas = {};
    for (const c of CAMPOS_PREMISSAS) premissas[c] = analise[c];
    return {
        faturamento: analise.faturamento,
        valor_estimado_total: analise.valor_estimado_total,
        data_referencia: dataReferencia,
        itens: itens.filter((i) => i.participa).map((i) => ({
            numero_item: i.numero_item,
            quantidade: i.quantidade,
            valor_unitario_estimado: i.valor_unitario_estimado,
            preco_compra_unitario: i.cotacao_escolhida_id ? i.preco_unitario : null,
            frete_aquisicao: i.cotacao_escolhida_id ? i.frete_aquisicao : null,
            cotacao_validade: i.cotacao_escolhida_id ? dataDoBanco(i.cotacao_validade) : null
        })),
        premissas,
        requisitos: analise.requisitos
    };
}

function calcular(analise, itens, dataReferencia) {
    try {
        return calcularViabilidade(entradaDoMotor(analise, itens, dataReferencia));
    } catch (erro) {
        if (erro instanceof EntradaViabilidadeInvalida) throw new AppError(`Dados da análise inválidos (${erro.campo}).`, 400);
        throw erro;
    }
}

function conferirVersao(analise, versaoRegistro) {
    if (analise.status !== 'rascunho') throw new AppError(`A análise está ${analise.status} e não pode ser alterada.`, 409);
    if (versaoRegistro !== undefined && Number(versaoRegistro) !== analise.versao_registro) {
        throw new AppError('A análise foi alterada por outra pessoa. Recarregue antes de salvar.', 409);
    }
}

// Recalcula no servidor e grava o resultado (controle otimista por versao_registro).
async function recalcular(empresaId, analiseId, versaoRegistro, agora = new Date()) {
    return emTransacao(async (client) => {
        const { analise, itens } = await carregar(client, empresaId, analiseId, { travar: true });
        conferirVersao(analise, versaoRegistro);
        const resultado = calcular(analise, itens, hojeSP(agora));
        const { rows: [r] } = await client.query(
            `UPDATE licitacao_analises
                SET resultado = $3, classificacao = $4, versao_registro = versao_registro + 1, atualizado_em = NOW()
              WHERE id = $1 AND empresa_id = $2 RETURNING versao_registro`,
            [analiseId, empresaId, JSON.stringify(resultado), resultado.classificacao]
        );
        return { resultado, versao_registro: r.versao_registro };
    });
}

function montarSnapshot(analise, itens, resultado, dataReferencia) {
    const premissas = {};
    for (const c of CAMPOS_PREMISSAS) premissas[c] = analise[c];
    return {
        analise_id: String(analise.id),
        empresa_id: analise.empresa_id,
        numero_controle_pncp: analise.numero_controle_pncp,
        versao: analise.versao,
        data_referencia: dataReferencia,
        dados_licitacao: analise.dados_licitacao,
        dados_importados: analise.dados_importados_snapshot,
        premissas,
        requisitos: analise.requisitos,
        justificativa: analise.justificativa,
        itens: itens.map((i) => ({
            numero_item: i.numero_item, participa: i.participa, codigo_catalogo: i.codigo_catalogo, descricao: i.descricao,
            marca_referencia: i.marca_referencia, quantidade: i.quantidade, unidade: i.unidade,
            valor_unitario_estimado: i.valor_unitario_estimado, valor_total_estimado: i.valor_total_estimado, origem: i.origem,
            cotacao: i.cotacao_escolhida_id ? {
                id: String(i.cotacao_escolhida_id), fornecedor_id: i.fornecedor_id, fornecedor_nome: i.fornecedor_nome,
                fornecedor_cnpj: i.fornecedor_cnpj, preco_unitario: i.preco_unitario, frete_aquisicao: i.frete_aquisicao,
                validade: dataDoBanco(i.cotacao_validade), cotada_em: dataDoBanco(i.cotada_em), prazo_entrega_dias: i.prazo_entrega_dias,
                garantia: i.garantia, condicoes_pagamento: i.condicoes_pagamento, emite_nota_fiscal: i.emite_nota_fiscal
            } : null
        })),
        resultado
    };
}

// Finaliza: recalcula, congela snapshot + hash e trava a análise (o banco passa a recusar alterações).
async function finalizar(empresaId, operadorId, analiseId, { versao_registro: versaoRegistro, justificativa }, agora = new Date()) {
    return emTransacao(async (client) => {
        const { analise, itens } = await carregar(client, empresaId, analiseId, { travar: true });
        conferirVersao(analise, versaoRegistro);
        if (!justificativa || !String(justificativa).trim()) throw new AppError('Informe a justificativa da decisão.', 400);
        const dataReferencia = hojeSP(agora);
        const analiseComJustificativa = { ...analise, justificativa: String(justificativa).trim() };
        const resultado = calcular(analiseComJustificativa, itens, dataReferencia);
        const snapshot = montarSnapshot(analiseComJustificativa, itens, resultado, dataReferencia);
        const hash = sha256(snapshot);
        await client.query(
            `UPDATE licitacao_analises
                SET status = 'finalizada', justificativa = $3, resultado = $4, classificacao = $5, snapshot_final = $6, snapshot_hash = $7,
                    finalizada_por = $8, finalizada_em = NOW(), versao_registro = versao_registro + 1, atualizado_em = NOW()
              WHERE id = $1 AND empresa_id = $2`,
            [analiseId, empresaId, analiseComJustificativa.justificativa, JSON.stringify(resultado), resultado.classificacao,
                JSON.stringify(snapshot), hash, operadorId]
        );
        return { classificacao: resultado.classificacao, snapshot_hash: hash, resultado };
    });
}

// Confere se o snapshot gravado ainda corresponde ao hash (integridade).
async function verificarSnapshot(empresaId, analiseId) {
    const { rows } = await db.query(
        'SELECT snapshot_final, snapshot_hash FROM licitacao_analises WHERE id = $1 AND empresa_id = $2 AND status = $3',
        [analiseId, empresaId, 'finalizada']
    );
    if (!rows.length) throw new AppError('Análise finalizada não encontrada.', 404);
    return sha256(rows[0].snapshot_final) === rows[0].snapshot_hash;
}

// Simula lances sem alterar a análise; grava cada simulação (só inserção).
async function simular(empresaId, operadorId, analiseId, lances, agora = new Date()) {
    return emTransacao(async (client) => {
        const { analise, itens } = await carregar(client, empresaId, analiseId);
        let simulacoes;
        try {
            simulacoes = simularLances(entradaDoMotor(analise, itens, hojeSP(agora)), lances);
        } catch (erro) {
            if (erro instanceof EntradaViabilidadeInvalida) throw new AppError(`Simulação inválida (${erro.campo}).`, 400);
            throw erro;
        }
        for (const s of simulacoes) {
            await client.query(
                `INSERT INTO licitacao_simulacoes (empresa_id, analise_id, faturamento, resultado, criado_por) VALUES ($1, $2, $3, $4, $5)`,
                [empresaId, analiseId, s.lance, JSON.stringify(s), operadorId]
            );
        }
        return simulacoes;
    });
}

// Cotação nova para um item da análise (nunca altera uma existente). Item e fornecedor precisam ser da empresa:
// a FK composta garante no banco; a consulta prévia dá a mensagem certa.
async function registrarCotacao(empresaId, operadorId, itemId, c) {
    const item = await db.query('SELECT id FROM licitacao_analise_itens WHERE id = $1 AND empresa_id = $2', [itemId, empresaId]);
    if (!item.rows.length) throw new AppError('Item não encontrado.', 404);
    const forn = await db.query('SELECT id FROM fornecedores WHERE id = $1 AND empresa_id = $2', [c.fornecedor_id, empresaId]);
    if (!forn.rows.length) throw new AppError('Fornecedor não encontrado.', 404);
    const { rows } = await db.query(
        `INSERT INTO licitacao_cotacoes
             (empresa_id, analise_item_id, fornecedor_id, descricao_produto, codigo_catalogo, marca, preco_unitario, frete_aquisicao,
              prazo_entrega_dias, validade, garantia, condicoes_pagamento, emite_nota_fiscal, observacoes, cotada_em, cotacao_origem_id, criado_por)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
        [empresaId, itemId, c.fornecedor_id, c.descricao_produto, c.codigo_catalogo ?? null, c.marca ?? null, c.preco_unitario,
            c.frete_aquisicao ?? 0, c.prazo_entrega_dias ?? null, c.validade ?? null, c.garantia ?? null, c.condicoes_pagamento ?? null,
            c.emite_nota_fiscal ?? null, c.observacoes ?? null, c.cotada_em, c.cotacao_origem_id ?? null, operadorId]
    );
    return rows[0];
}

async function escolherCotacao(empresaId, analiseId, itemId, cotacaoId, versaoRegistro) {
    return emTransacao(async (client) => {
        const { analise } = await carregar(client, empresaId, analiseId, { travar: true });
        conferirVersao(analise, versaoRegistro);
        const r = await client.query(
            `UPDATE licitacao_analise_itens SET cotacao_escolhida_id = $4, atualizado_em = NOW()
              WHERE id = $1 AND analise_id = $2 AND empresa_id = $3 RETURNING id`,
            [itemId, analiseId, empresaId, cotacaoId]
        ).catch((erro) => {
            if (erro.code === '23503') throw new AppError('A cotação não pertence a este item.', 400);
            throw erro;
        });
        if (!r.rows.length) throw new AppError('Item não encontrado.', 404);
        const v = await client.query(
            'UPDATE licitacao_analises SET versao_registro = versao_registro + 1, atualizado_em = NOW() WHERE id = $1 AND empresa_id = $2 RETURNING versao_registro',
            [analiseId, empresaId]
        );
        return { versao_registro: v.rows[0].versao_registro };
    });
}

module.exports = {
    empresaDoOperador, importarOportunidade, criarAnalise, recalcular, finalizar, verificarSnapshot, simular,
    registrarCotacao, escolherCotacao,
    _internos: { jsonCanonico, sha256, entradaDoMotor }
};
