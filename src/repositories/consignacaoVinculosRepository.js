const db = require('../config/db');
const AppError = require('../errors/AppError');
const { LIMITES } = require('../constants/consignacao');
const { executarComLock } = require('./shared/transacoes');

// Vínculo de consignação entre duas empresas (migration 139).
//
// Fronteira de tenant: este repositório é a ÚNICA porta entre consignante e consignatária. Toda leitura
// por id exige que a empresa do JWT seja uma das duas pontas (empresa_id OU empresa_consignataria_id);
// a única busca sem empresa é pelo hash do convite pendente, que só a pessoa que recebeu o código conhece.
// Nenhuma consulta daqui toca produtos, custos, vendas ou qualquer outro dado das empresas.

const VIOLACAO_UNICA = '23505';
const TABELA = 'vinculos_consignacao';

// Só para a criação SEM local escolhido: INSERT puro (vínculo + evento) sem linha a travar. Mesmo caso ad hoc
// que o src/repositories/CLAUDE.md admite para INSERTs sem lock; tudo o que trava linha usa executarComLock.
async function inserirEmTransacao(fn) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const resultado = await fn(client);
        await client.query('COMMIT');
        return resultado;
    } catch (erro) {
        await client.query('ROLLBACK');
        throw erro;
    } finally {
        client.release();
    }
}

async function evento(client, { empresa_id, vinculo_id, acao, executado_por, executado_empresa_id, motivo }) {
    await client.query(
        `INSERT INTO vinculos_consignacao_eventos (empresa_id, vinculo_id, acao, executado_por, executado_empresa_id, motivo)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [empresa_id, vinculo_id, acao, executado_por, executado_empresa_id, motivo ?? null]
    );
}

async function inserirVinculo(client, { empresa_id, usuario_id, codigo_hash, dados }) {
    const { rows } = await client.query(
        `INSERT INTO vinculos_consignacao
            (empresa_id, local_id, comissao_pct, prazo_devolucao_dias, periodicidade_acerto, compartilha_preco_venda,
             codigo_convite_hash, convite_expira_em, observacao, criado_por)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + make_interval(days => $8), $9, $10)
         RETURNING id`,
        [empresa_id, dados.local_id ?? null, dados.comissao_pct, dados.prazo_devolucao_dias, dados.periodicidade_acerto,
            dados.compartilha_preco_venda, codigo_hash, LIMITES.CONVITE_VALIDADE_DIAS, dados.observacao || null, usuario_id]
    );

    await evento(client, {
        empresa_id, vinculo_id: rows[0].id, acao: 'criar', executado_por: usuario_id, executado_empresa_id: empresa_id
    });

    return rows[0].id;
}

async function criar(params) {
    const { empresa_id, dados } = params;

    if (!dados.local_id) return inserirEmTransacao((client) => inserirVinculo(client, params));

    // Local escolhido: trava o local (serializa dois convites para o mesmo consignado) e valida dentro da transação.
    try {
        return await executarComLock('locais_estoque', { coluna: 'id', valor: dados.local_id }, empresa_id, null, async (local, client) => {
            if (!local) throw new AppError('Local não encontrado', 404);
            if (local.tipo !== 'consignado') throw new AppError('O local do vínculo precisa ser do tipo consignado', 409);
            if (!local.ativo) throw new AppError('Local inativo', 409);
            return inserirVinculo(client, params);
        });
    } catch (erro) {
        if (erro.code === VIOLACAO_UNICA) throw new AppError('Este local já está ligado a outro vínculo de consignação', 409);
        throw erro;
    }
}

// Leitura com os nomes das duas pontas. Quem chama decide o que mostrar (papel), nunca o repositório.
const SELECT_VINCULO = `
    SELECT v.id, v.empresa_id, v.empresa_consignataria_id, v.local_id, v.status, v.comissao_pct::float8 AS comissao_pct,
           v.base_comissao, v.prazo_devolucao_dias, v.periodicidade_acerto, v.compartilha_preco_venda,
           v.convite_expira_em, (v.status = 'pendente' AND v.convite_expira_em <= NOW()) AS convite_expirado,
           v.observacao, v.criado_em, v.aceito_em, v.encerrado_em, v.motivo_encerramento, v.encerrado_por_empresa_id,
           ec.nome AS consignante_nome, eg.nome AS consignataria_nome, l.nome AS local_nome
    FROM vinculos_consignacao v
    JOIN empresas ec ON ec.id = v.empresa_id
    LEFT JOIN empresas eg ON eg.id = v.empresa_consignataria_id
    LEFT JOIN locais_estoque l ON l.id = v.local_id AND l.empresa_id = v.empresa_id`;

async function obter(empresa_id, id) {
    const { rows } = await db.query(
        `${SELECT_VINCULO}
         WHERE v.id = $1 AND (v.empresa_id = $2 OR v.empresa_consignataria_id = $2)`,
        [id, empresa_id]
    );
    return rows[0] || null;
}

async function listar({ empresa_id, status, limit, offset }) {
    const where = `(v.empresa_id = $1 OR v.empresa_consignataria_id = $1) AND ($2::text IS NULL OR v.status = $2)`;

    const { rows: [{ total }] } = await db.query(
        `SELECT COUNT(*)::int AS total FROM vinculos_consignacao v WHERE ${where}`,
        [empresa_id, status ?? null]
    );

    const { rows } = await db.query(
        `${SELECT_VINCULO}
         WHERE ${where}
         ORDER BY CASE v.status WHEN 'ativo' THEN 0 WHEN 'pendente' THEN 1 ELSE 2 END, v.criado_em DESC, v.id DESC
         LIMIT $3 OFFSET $4`,
        [empresa_id, status ?? null, limit, offset]
    );

    return { items: rows, total: Number(total) };
}

// Trava o vínculo pela ponta consignante (dona da linha). 404 se não for dela.
function comVinculoDaConsignante(empresa_id, id, callback) {
    return executarComLock(TABELA, { coluna: 'id', valor: id }, empresa_id, null, async (v, client) => {
        if (!v) throw new AppError('Vínculo não encontrado', 404);
        return callback(v, client);
    });
}

async function renovarConvite({ empresa_id, id, usuario_id, codigo_hash }) {
    return comVinculoDaConsignante(empresa_id, id, async (v, client) => {
        if (v.status !== 'pendente') throw new AppError('Só um vínculo pendente tem convite para renovar', 409);

        await client.query(
            `UPDATE vinculos_consignacao
             SET codigo_convite_hash = $3, convite_expira_em = NOW() + make_interval(days => $4), atualizado_em = NOW()
             WHERE id = $1 AND empresa_id = $2`,
            [id, empresa_id, codigo_hash, LIMITES.CONVITE_VALIDADE_DIAS]
        );

        await evento(client, {
            empresa_id, vinculo_id: id, acao: 'renovar_convite', executado_por: usuario_id, executado_empresa_id: empresa_id
        });
    });
}

async function cancelar({ empresa_id, id, usuario_id, motivo }) {
    return comVinculoDaConsignante(empresa_id, id, async (v, client) => {
        if (v.status !== 'pendente') throw new AppError('Só um vínculo pendente pode ser cancelado; um ativo é encerrado', 409);

        await client.query(
            `UPDATE vinculos_consignacao
             SET status = 'cancelado', codigo_convite_hash = NULL, encerrado_por = $3, encerrado_por_empresa_id = $2,
                 encerrado_em = NOW(), motivo_encerramento = $4, atualizado_em = NOW()
             WHERE id = $1 AND empresa_id = $2`,
            [id, empresa_id, usuario_id, motivo]
        );

        await evento(client, {
            empresa_id, vinculo_id: id, acao: 'cancelar', executado_por: usuario_id, executado_empresa_id: empresa_id, motivo
        });
    });
}

// Convite pendente e dentro do prazo. Única busca sem empresa: o código é o segredo compartilhado.
async function buscarConvite(codigo_hash) {
    const { rows } = await db.query(
        `SELECT v.id, v.empresa_id, v.comissao_pct::float8 AS comissao_pct, v.base_comissao, v.prazo_devolucao_dias,
                v.periodicidade_acerto, v.compartilha_preco_venda, v.convite_expira_em, v.observacao,
                ec.nome AS consignante_nome
         FROM vinculos_consignacao v
         JOIN empresas ec ON ec.id = v.empresa_id
         WHERE v.codigo_convite_hash = $1 AND v.status = 'pendente' AND v.convite_expira_em > NOW()`,
        [codigo_hash]
    );
    return rows[0] || null;
}

const NOME_LOCAL_MAX = 100;

async function aceitar({ codigo_hash, empresa_consignataria_id, usuario_id, prazo_devolucao_dias }) {
    // 1) Descobre o vínculo pelo código (sem trava); 2) trava a linha pela consignante e confere de novo lá dentro:
    //    outro aceite, cancelamento ou renovação pode ter acontecido entre as duas leituras.
    const convite = await buscarConvite(codigo_hash);
    if (!convite) throw new AppError('Convite inválido ou expirado', 404);
    if (convite.empresa_id === empresa_consignataria_id) {
        throw new AppError('Uma empresa não pode aceitar o próprio convite de consignação', 409);
    }

    try {
        return await executarComLock(TABELA, { coluna: 'id', valor: convite.id }, convite.empresa_id, null, async (v, client) => {
            if (!v || v.status !== 'pendente' || v.codigo_convite_hash !== codigo_hash) {
                throw new AppError('Convite inválido ou expirado', 404);
            }
            // O prazo é comparado no próprio banco (TIMESTAMP sem fuso: nada de conversão no Node).
            const { rows: [{ valido }] } = await client.query(
                'SELECT convite_expira_em > NOW() AS valido FROM vinculos_consignacao WHERE id = $1',
                [v.id]
            );
            if (!valido) throw new AppError('Convite inválido ou expirado', 404);

            const { rows: ativos } = await client.query(
                `SELECT 1 FROM vinculos_consignacao
                 WHERE empresa_id = $1 AND empresa_consignataria_id = $2 AND status = 'ativo' LIMIT 1`,
                [v.empresa_id, empresa_consignataria_id]
            );
            if (ativos.length) throw new AppError('Já existe um vínculo de consignação ativo entre as duas empresas', 409);

            // O local consignado vive na consignante. Escrita cruzada deliberada e restrita: só um local novo,
            // com o nome da consignatária, para a mercadoria que for remetida a ela.
            let localId = v.local_id;
            if (localId) {
                await validarLocalAindaUtil(client, v.empresa_id, localId);
            } else {
                const { rows: [consignataria] } = await client.query('SELECT nome FROM empresas WHERE id = $1', [empresa_consignataria_id]);
                const nome = `Consignado - ${consignataria.nome}`.slice(0, NOME_LOCAL_MAX);
                const { rows: [local] } = await client.query(
                    `INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'consignado', $2) RETURNING id`,
                    [v.empresa_id, nome]
                );
                localId = local.id;
            }

            await client.query(
                `UPDATE vinculos_consignacao
                 SET status = 'ativo', empresa_consignataria_id = $3, local_id = $4, aceito_por = $5, aceito_em = NOW(),
                     prazo_devolucao_dias = COALESCE($6, prazo_devolucao_dias), codigo_convite_hash = NULL, atualizado_em = NOW()
                 WHERE id = $1 AND empresa_id = $2`,
                [v.id, v.empresa_id, empresa_consignataria_id, localId, usuario_id, prazo_devolucao_dias ?? null]
            );

            await evento(client, {
                empresa_id: v.empresa_id, vinculo_id: v.id, acao: 'aceitar',
                executado_por: usuario_id, executado_empresa_id: empresa_consignataria_id
            });

            return v.id;
        });
    } catch (erro) {
        // Corrida: dois aceites simultâneos do mesmo par (o índice único decide).
        if (erro.code === VIOLACAO_UNICA) throw new AppError('Já existe um vínculo de consignação ativo entre as duas empresas', 409);
        throw erro;
    }
}

// No aceite o local escolhido na criação ainda precisa servir (pode ter sido desativado nesse meio-tempo).
async function validarLocalAindaUtil(client, empresa_id, local_id) {
    const { rows } = await client.query(
        'SELECT tipo, ativo FROM locais_estoque WHERE id = $1 AND empresa_id = $2 FOR UPDATE',
        [local_id, empresa_id]
    );
    if (!rows[0] || rows[0].tipo !== 'consignado' || !rows[0].ativo) {
        throw new AppError('O local consignado deste convite não está mais disponível; peça um novo convite', 409);
    }
}

// Qualquer ponta encerra um vínculo ativo, desde que não reste mercadoria no consignado (nem a caminho dele).
async function encerrar({ empresa_id, id, usuario_id, motivo }) {
    // A trava é feita pela consignante (dona da linha); a ponta que pede é conferida de novo sob a trava.
    const visivel = await obter(empresa_id, id);
    if (!visivel) throw new AppError('Vínculo não encontrado', 404);

    return executarComLock(TABELA, { coluna: 'id', valor: id }, visivel.empresa_id, null, async (v, client) => {
        if (!v || (v.empresa_id !== empresa_id && v.empresa_consignataria_id !== empresa_id)) {
            throw new AppError('Vínculo não encontrado', 404);
        }
        if (v.status !== 'ativo') throw new AppError('Só um vínculo ativo pode ser encerrado', 409);

        const { rows: [{ saldo }] } = await client.query(
            'SELECT COALESCE(SUM(saldo), 0)::int AS saldo FROM estoque_locais WHERE empresa_id = $1 AND local_id = $2',
            [v.empresa_id, v.local_id]
        );
        const { rows: [{ pendentes }] } = await client.query(
            `SELECT COUNT(*)::int AS pendentes FROM transferencias_estoque
             WHERE empresa_id = $1 AND status = 'pendente' AND (origem_local_id = $2 OR destino_local_id = $2)`,
            [v.empresa_id, v.local_id]
        );
        if (saldo > 0 || pendentes > 0) {
            throw new AppError('Ainda há peças no consignado ou a caminho dele; recolha as peças e faça o acerto antes de encerrar', 409);
        }

        // Valores em aberto (vendas/perdas ainda não acertadas) ou acerto aguardando resposta também impedem o encerramento.
        const { rows: [{ abertos }] } = await client.query(
            `SELECT (SELECT COUNT(*) FROM consignacao_eventos WHERE empresa_id = $1 AND vinculo_id = $2 AND acerto_id IS NULL)
                  + (SELECT COUNT(*) FROM acertos_consignacao WHERE empresa_id = $1 AND vinculo_id = $2 AND status IN ('pendente', 'contestado'))
                    AS abertos`,
            [v.empresa_id, id]
        );
        if (Number(abertos) > 0) {
            throw new AppError('Há vendas ou perdas ainda não acertadas neste vínculo; faça o acerto antes de encerrar', 409);
        }

        await client.query(
            `UPDATE vinculos_consignacao
             SET status = 'encerrado', encerrado_por = $3, encerrado_por_empresa_id = $4, encerrado_em = NOW(),
                 motivo_encerramento = $5, atualizado_em = NOW()
             WHERE id = $1 AND empresa_id = $2`,
            [id, v.empresa_id, usuario_id, empresa_id, motivo]
        );

        await evento(client, {
            empresa_id: v.empresa_id, vinculo_id: id, acao: 'encerrar', executado_por: usuario_id, executado_empresa_id: empresa_id, motivo
        });
    });
}

async function eventos(empresa_consignante_id, vinculo_id) {
    const { rows } = await db.query(
        `SELECT e.acao, e.motivo, e.criado_em, e.executado_empresa_id, u.nome AS executado_por_nome
         FROM vinculos_consignacao_eventos e
         JOIN usuarios u ON u.id = e.executado_por AND u.empresa_id = e.executado_empresa_id
         WHERE e.empresa_id = $1 AND e.vinculo_id = $2
         ORDER BY e.id`,
        [empresa_consignante_id, vinculo_id]
    );
    return rows;
}

module.exports = { criar, obter, listar, renovarConvite, cancelar, buscarConvite, aceitar, encerrar, eventos };
