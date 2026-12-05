const db = require('../config/db');
const AppError = require('../errors/AppError');
const { executarComLock, executarComLockPorteira } = require('./shared/transacoes');
const idempotencia = require('./shared/idempotencia');
const transferencias = require('./transferenciasEstoqueRepository');
const estoqueRepository = require('./estoqueRepository');

// Remessa de consignação (migration 141): peças da consignante para a consignatária.
//
// Na consignante a remessa É uma transferência comum (origem → local consignado do vínculo), pendente até a
// consignatária responder; por isso o estoque da consignante usa o mesmo motor, com trava, trânsito e trilha.
// A transferência só é resolvida por aqui (viaConsignacao), na mesma transação da remessa.
//
// Fronteira de tenant: dono da remessa = consignante (empresa_id). A consignatária só a alcança pelo vínculo ativo
// em que ela é a outra ponta. A única escrita na consignatária é o aceite: produto "de terceiro" (custo = repasse,
// nunca o custo de aquisição), preço inicial por canal e a entrada de estoque.

const ORIGENS_PERMITIDAS = ['central', 'maleta'];

const SELECT_REMESSA = `
    SELECT r.id, r.empresa_id, r.vinculo_id, r.transferencia_id, r.status, r.observacao, r.criado_por, r.criado_em,
           r.resolvido_por_empresa_id, r.resolvido_em, r.motivo_resolucao,
           v.empresa_consignataria_id, ec.nome AS consignante_nome, eg.nome AS consignataria_nome,
           t.origem_local_id, lo.nome AS origem_nome
    FROM remessas_consignacao r
    JOIN vinculos_consignacao v ON v.id = r.vinculo_id AND v.empresa_id = r.empresa_id
    JOIN empresas ec ON ec.id = r.empresa_id
    LEFT JOIN empresas eg ON eg.id = v.empresa_consignataria_id
    JOIN transferencias_estoque t ON t.id = r.transferencia_id AND t.empresa_id = r.empresa_id
    JOIN locais_estoque lo ON lo.id = t.origem_local_id AND lo.empresa_id = t.empresa_id`;

const PARTE = '(r.empresa_id = $1 OR v.empresa_consignataria_id = $1)';

async function itensDe(client, empresa_consignante_id, remessa_id) {
    const { rows } = await client.query(
        `SELECT i.id, i.produto_id, i.quantidade, i.preco_referencia::float8 AS preco_referencia,
                i.comissao_pct::float8 AS comissao_pct, i.valor_repasse::float8 AS valor_repasse,
                i.produto_consignatario_id, p.nome, p.sku, p.categoria
         FROM remessa_consignacao_itens i
         JOIN produtos p ON p.id = i.produto_id AND p.empresa_id = i.empresa_id
         WHERE i.empresa_id = $1 AND i.remessa_id = $2
         ORDER BY i.produto_id`,
        [empresa_consignante_id, remessa_id]
    );
    return rows;
}

async function obter(empresa_id, id) {
    const { rows } = await db.query(`${SELECT_REMESSA} WHERE ${PARTE} AND r.id = $2`, [empresa_id, id]);
    if (!rows[0]) return null;
    return { ...rows[0], itens: await itensDe(db, rows[0].empresa_id, id) };
}

async function listar({ empresa_id, vinculo_id, status, limit, offset }) {
    const where = `${PARTE} AND ($2::int IS NULL OR r.vinculo_id = $2) AND ($3::text IS NULL OR r.status = $3)`;
    const params = [empresa_id, vinculo_id ?? null, status ?? null];

    const { rows: [{ total }] } = await db.query(
        `SELECT COUNT(*)::int AS total
         FROM remessas_consignacao r JOIN vinculos_consignacao v ON v.id = r.vinculo_id AND v.empresa_id = r.empresa_id
         WHERE ${where}`,
        params
    );
    const { rows } = await db.query(
        `${SELECT_REMESSA}
         WHERE ${where}
         ORDER BY CASE r.status WHEN 'pendente' THEN 0 ELSE 1 END, r.criado_em DESC, r.id DESC
         LIMIT $4 OFFSET $5`,
        [...params, limit, offset]
    );

    // Totais por remessa numa consulta só (a lista não traz os itens).
    const totais = new Map();
    if (rows.length) {
        const { rows: somas } = await db.query(
            `SELECT i.remessa_id, SUM(i.quantidade)::int AS pecas,
                    SUM(i.quantidade * i.preco_referencia)::float8 AS total_referencia,
                    SUM(i.quantidade * i.valor_repasse)::float8 AS total_repasse
             FROM remessa_consignacao_itens i
             WHERE i.remessa_id = ANY($1::int[])
             GROUP BY i.remessa_id`,
            [rows.map((r) => r.id)]
        );
        for (const s of somas) totais.set(s.remessa_id, s);
    }

    return { items: rows.map((r) => ({ ...r, totais: totais.get(r.id) })), total: Number(total) };
}

// Preço vigente mais recente da consignante, em qualquer canal, para os itens sem preço de referência informado.
async function precosVigentes(client, empresa_id, produtoIds) {
    if (!produtoIds.length) return new Map();
    const { rows } = await client.query(
        `SELECT DISTINCT ON (produto_id) produto_id, preco_venda::float8 AS preco_venda
         FROM precos_produto
         WHERE empresa_id = $1 AND produto_id = ANY($2::int[]) AND preco_venda > 0
         ORDER BY produto_id, criado_em DESC, id DESC`,
        [empresa_id, produtoIds]
    );
    return new Map(rows.map((r) => [r.produto_id, r.preco_venda]));
}

async function criar({ empresa_id, usuario_id, vinculo_id, origem_local_id, itens, observacao, idempotencia: idem }) {
    return executarComLockPorteira('vinculos_consignacao', { coluna: 'id', valor: vinculo_id }, empresa_id, async (v, client) => {
        if (!v) throw new AppError('Vínculo não encontrado', 404);
        const reserva = await idempotencia.reservar(client, { empresa_id, usuario_id, ...idem, endpoint: `POST /consignacao/vinculos/${vinculo_id}/remessas` });
        if (reserva?.repetida) return reserva.recurso_id;
        if (v.status !== 'ativo') throw new AppError('Só um vínculo ativo recebe remessas', 409);

        const ids = itens.map((i) => i.produto_id);
        const { rows: produtos } = await client.query(
            `SELECT id, nome, rastreia_unidade FROM produtos
             WHERE empresa_id = $1 AND id = ANY($2::int[]) AND tipo = 'acabado' AND origem = 'proprio'`,
            [empresa_id, ids]
        );
        if (produtos.length !== ids.length) throw new AppError('Produto não encontrado', 404);
        if (produtos.some((p) => p.rastreia_unidade)) {
            throw new AppError('Produto com rastreio por unidade (IMEI/série) ainda não entra em consignação', 409);
        }

        const vigentes = await precosVigentes(client, empresa_id, itens.filter((i) => i.preco_referencia == null).map((i) => i.produto_id));
        const semPreco = itens.filter((i) => i.preco_referencia == null && !vigentes.has(i.produto_id));
        if (semPreco.length) {
            const nomes = produtos.filter((p) => semPreco.some((i) => i.produto_id === p.id)).map((p) => p.nome);
            throw new AppError(`Informe o preço de referência (o produto ainda não tem preço): ${nomes.join(', ')}`, 409);
        }

        const transferencia_id = await transferencias.criar({
            empresa_id,
            usuario_id,
            origem_local_id,
            destino_local_id: v.local_id,
            itens: itens.map(({ produto_id, quantidade }) => ({ produto_id, quantidade })),
            observacao: observacao ? `Remessa de consignação: ${observacao}` : 'Remessa de consignação',
            viaConsignacao: true,
            autorizar: (origem) => {
                if (!ORIGENS_PERMITIDAS.includes(origem.tipo)) {
                    throw new AppError('A remessa sai do Central ou de uma maleta', 409);
                }
            }
        }, client);

        const { rows: [remessa] } = await client.query(
            `INSERT INTO remessas_consignacao (empresa_id, vinculo_id, transferencia_id, observacao, criado_por)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [empresa_id, vinculo_id, transferencia_id, observacao || null, usuario_id]
        );

        // O repasse é calculado em NUMERIC no próprio banco (sem ponto flutuante); o CHECK confere a conta.
        for (const item of itens) {
            const preco = item.preco_referencia ?? vigentes.get(item.produto_id);
            await client.query(
                `INSERT INTO remessa_consignacao_itens (empresa_id, remessa_id, produto_id, quantidade, preco_referencia, comissao_pct, valor_repasse)
                 VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, round($5::numeric * (100 - $6::numeric) / 100, 2))`,
                [empresa_id, remessa.id, item.produto_id, item.quantidade, preco, v.comissao_pct]
            );
        }

        await idempotencia.registrar(client, reserva, remessa.id);
        return remessa.id;
    });
}

// Remessa da consignante que a consignatária do JWT pode responder (vínculo dela). null se não for.
async function donaParaConsignataria(empresa_id, id) {
    const { rows } = await db.query(
        `SELECT r.empresa_id FROM remessas_consignacao r
         JOIN vinculos_consignacao v ON v.id = r.vinculo_id AND v.empresa_id = r.empresa_id
         WHERE r.id = $1 AND v.empresa_consignataria_id = $2`,
        [id, empresa_id]
    );
    return rows[0] ? rows[0].empresa_id : null;
}

async function marcarResolvida(client, r, { status, usuario_id, empresa_id, motivo }) {
    await client.query(
        `UPDATE remessas_consignacao
         SET status = $3, resolvido_por = $4, resolvido_por_empresa_id = $5, resolvido_em = NOW(), motivo_resolucao = $6
         WHERE id = $1 AND empresa_id = $2`,
        [r.id, r.empresa_id, status, usuario_id, empresa_id, motivo ?? null]
    );
}

function exigirPendente(r) {
    if (!r) throw new AppError('Remessa não encontrada', 404);
    if (r.status !== 'pendente') throw new AppError(`Remessa já está ${r.status}`, 409);
}

// A consignante desiste antes da resposta: a mercadoria volta à origem.
async function cancelar({ empresa_id, id, usuario_id, motivo }) {
    return executarComLock('remessas_consignacao', { coluna: 'id', valor: id }, empresa_id, null, async (r, client) => {
        exigirPendente(r);
        await transferencias.resolver({
            empresa_id, id: r.transferencia_id, acao: 'cancelar', usuario_id, motivo, viaConsignacao: true, autorizar: () => {}
        }, client);
        await marcarResolvida(client, r, { status: 'cancelada', usuario_id, empresa_id, motivo });
    });
}

// Na consignante, a perna da transferência resolvida pela consignatária fica em nome de quem criou a remessa
// (a FK exige um usuário da consignante); quem respondeu de verdade fica na remessa (resolvido_por + empresa).
async function recusar({ empresa_id, id, usuario_id, motivo }) {
    const dona = await donaParaConsignataria(empresa_id, id);
    if (!dona) throw new AppError('Remessa não encontrada', 404);

    return executarComLock('remessas_consignacao', { coluna: 'id', valor: id }, dona, null, async (r, client) => {
        exigirPendente(r);
        await transferencias.resolver({
            empresa_id: dona, id: r.transferencia_id, acao: 'recusar', usuario_id: r.criado_por,
            motivo: `Recusada pela consignatária: ${motivo}`, viaConsignacao: true, autorizar: () => {}
        }, client);
        await marcarResolvida(client, r, { status: 'recusada', usuario_id, empresa_id, motivo });
    });
}

const PREFIXO_SKU = 'CONS';

async function produtoDaConsignataria(client, { empresa_id, vinculo_id, item, usuario_id, dona, canais, avisos }) {
    const { rows: existentes } = await client.query(
        `SELECT id FROM produtos
         WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_vinculo_id = $2 AND consignacao_produto_origem_id = $3
         FOR UPDATE`,
        [empresa_id, vinculo_id, item.produto_id]
    );

    if (existentes[0]) {
        // Reposição: o custo passa a ser o repasse desta remessa; o preço de venda é decisão da consignatária e não muda.
        await client.query('UPDATE produtos SET custo = $3, ativo = true WHERE id = $1 AND empresa_id = $2', [existentes[0].id, empresa_id, item.valor_repasse]);
        return existentes[0].id;
    }

    // SKU próprio da consignatária: não expõe o SKU da consignante (que carrega fornecedor e ano).
    let sku = `${PREFIXO_SKU}${vinculo_id}-${item.produto_id}`;
    const { rows: skuOcupado } = await client.query('SELECT 1 FROM produtos WHERE empresa_id = $1 AND sku = $2', [empresa_id, sku]);
    if (skuOcupado.length) {
        avisos.push(`${item.nome}: o SKU ${sku} já existe na sua empresa; o produto ficou sem SKU`);
        sku = null;
    }

    const { rows: [novo] } = await client.query(
        `INSERT INTO produtos (empresa_id, sku, nome, categoria, preco_venda, custo, estoque_atual, unidade, tipo,
                               origem, consignacao_vinculo_id, consignacao_produto_origem_id)
         VALUES ($1, $2, $3, $4, $5, $6, 0, 'UN', 'acabado', 'consignado', $7, $8)
         RETURNING id`,
        [empresa_id, sku, item.nome, item.categoria, item.preco_referencia, item.valor_repasse, vinculo_id, item.produto_id]
    );

    // Preço inicial = preço de referência, em todo canal ativo. Depois a consignatária reprecifica como quiser.
    for (const canal_id of canais) {
        await client.query(
            `INSERT INTO precos_produto (empresa_id, produto_id, canal_id, preco_venda, markup_percentual, margem_percentual, usuario_id)
             VALUES ($1, $2, $3, $4::numeric, round(($4::numeric / $5::numeric - 1) * 100, 2), round(($4::numeric - $5::numeric) / $4::numeric * 100, 2), $6)`,
            [empresa_id, novo.id, canal_id, item.preco_referencia, item.valor_repasse, usuario_id]
        );
    }

    // A etiqueta da consignante continua valendo no PDV da consignatária, se o código não colidir com um dela.
    const { rows: [codigo] } = await client.query(
        `SELECT codigo, tipo FROM produtos_codigos
         WHERE empresa_id = $1 AND produto_id = $2 AND ativo = true
         ORDER BY principal DESC, id LIMIT 1`,
        [dona, item.produto_id]
    );
    if (codigo) {
        const { rows: copiado } = await client.query(
            `INSERT INTO produtos_codigos (empresa_id, produto_id, codigo, tipo, principal, descricao, criado_por)
             VALUES ($1, $2, $3, $4, true, 'Etiqueta da consignante', $5)
             ON CONFLICT (empresa_id, codigo) DO NOTHING
             RETURNING id`,
            [empresa_id, novo.id, codigo.codigo, codigo.tipo, usuario_id]
        );
        if (!copiado.length) avisos.push(`${item.nome}: o código de barras da etiqueta já é usado por outro produto seu; cadastre outro código`);
    }

    return novo.id;
}

async function aceitar({ empresa_id, id, usuario_id }) {
    const dona = await donaParaConsignataria(empresa_id, id);
    if (!dona) throw new AppError('Remessa não encontrada', 404);

    return executarComLock('remessas_consignacao', { coluna: 'id', valor: id }, dona, null, async (r, client) => {
        exigirPendente(r);

        const { rows: [v] } = await client.query(
            'SELECT id, status, empresa_consignataria_id FROM vinculos_consignacao WHERE id = $1 AND empresa_id = $2',
            [r.vinculo_id, dona]
        );
        if (!v || v.empresa_consignataria_id !== empresa_id) throw new AppError('Remessa não encontrada', 404);
        if (v.status !== 'ativo') throw new AppError('O vínculo desta remessa não está ativo', 409);

        const { rows: canaisRows } = await client.query('SELECT id FROM canais_venda WHERE empresa_id = $1 AND ativo = true ORDER BY id', [empresa_id]);
        const canais = canaisRows.map((c) => c.id);
        const avisos = [];
        if (!canais.length) avisos.push('Sua empresa não tem canal de venda ativo: defina o preço das peças em "Precificar por canal"');

        for (const item of await itensDe(client, dona, r.id)) {
            const produtoId = await produtoDaConsignataria(client, { empresa_id, vinculo_id: v.id, item, usuario_id, dona, canais, avisos });

            const mov = await estoqueRepository.criarMovimentacao({
                produto_id: produtoId, tipo: 'entrada', quantidade: item.quantidade, usuario_id, empresa_id,
                motivo: `Consignação: remessa #${r.id}`, origem: 'consignacao', consignacao: 'remessa'
            }, client);
            if (mov.erro) throw new AppError('Não foi possível dar entrada nas peças da remessa', 409);

            await client.query(
                `UPDATE remessa_consignacao_itens SET empresa_consignataria_id = $3, produto_consignatario_id = $4
                 WHERE id = $1 AND empresa_id = $2`,
                [item.id, dona, empresa_id, produtoId]
            );
        }

        await transferencias.resolver({
            empresa_id: dona, id: r.transferencia_id, acao: 'aceitar', usuario_id: r.criado_por,
            motivo: `Aceita pela consignatária (remessa #${r.id})`, viaConsignacao: true, autorizar: () => {}
        }, client);
        await marcarResolvida(client, r, { status: 'aceita', usuario_id, empresa_id });

        return { avisos };
    });
}

module.exports = { criar, obter, listar, cancelar, recusar, aceitar };
