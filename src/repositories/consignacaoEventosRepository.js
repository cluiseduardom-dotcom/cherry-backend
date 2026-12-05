const db = require('../config/db');
const AppError = require('../errors/AppError');

// Eventos de consignação (migration 142): venda, estorno e perda de peças consignadas, gravados NA MESMA TRANSAÇÃO da
// saída de estoque da consignatária. Cada evento baixa (ou devolve) o local consignado da consignante, também na mesma
// transação: as duas visões do estoque andam juntas ou nada é gravado.
//
// FIFO: o evento consome o item de remessa mais antigo ainda com peças e congela a referência e o repasse dele.
// Quem chama já travou o produto da consignatária (criarMovimentacao); aqui travam-se os itens de remessa e, por
// criarMovimentacao, o produto da consignante: sempre nessa ordem (consignatária → consignante), sem ciclo.
//
// estoqueRepository é carregado sob demanda: ele também chama este módulo (registro de perda).
const estoque = () => require('./estoqueRepository');

const TIPOS_FLUXO = Object.freeze(['venda', 'estorno_venda', 'remessa', 'interno', 'evento', 'devolucao']);

function divergencia() {
    return new AppError('O estoque desta peça consignada não confere com o da empresa dona das peças. Fale com ela antes de continuar.', 409);
}

async function vinculoDoProduto(client, empresa_id, produto_id) {
    const { rows } = await client.query(
        `SELECT v.id, v.empresa_id, v.local_id, v.prazo_devolucao_dias, ec.nome AS consignante_nome
         FROM produtos p
         JOIN vinculos_consignacao v ON v.id = p.consignacao_vinculo_id
         JOIN empresas ec ON ec.id = v.empresa_id
         WHERE p.id = $1 AND p.empresa_id = $2 AND p.origem = 'consignado' AND v.empresa_consignataria_id = $2`,
        [produto_id, empresa_id]
    );
    if (!rows[0]) throw divergencia();
    return rows[0];
}

// Itens de remessa aceitos deste produto da consignatária, do mais antigo ao mais novo, com peças ainda não baixadas.
// Peça sem venda neste prazo, depois de aceita, conta como parada no resumo do vínculo.
const DIAS_PECA_PARADA = 30;

async function alocarFifo(client, { empresa_consignataria_id, produto_consignatario_id, quantidade }) {
    const { rows } = await client.query(
        `SELECT id, empresa_id, produto_id, quantidade, quantidade_baixada,
                preco_referencia::numeric AS preco_referencia, valor_repasse::numeric AS valor_repasse
         FROM remessa_consignacao_itens
         WHERE empresa_consignataria_id = $1 AND produto_consignatario_id = $2 AND quantidade_baixada < quantidade
         ORDER BY remessa_id, id
         FOR UPDATE`,
        [empresa_consignataria_id, produto_consignatario_id]
    );

    let falta = quantidade;
    const alocacoes = [];
    for (const item of rows) {
        if (falta === 0) break;
        const q = Math.min(falta, item.quantidade - item.quantidade_baixada);
        alocacoes.push({ item, quantidade: q });
        falta -= q;
    }
    if (falta > 0) throw divergencia();

    for (const { item, quantidade: q } of alocacoes) {
        await client.query(
            'UPDATE remessa_consignacao_itens SET quantidade_baixada = quantidade_baixada + $3 WHERE id = $1 AND empresa_id = $2',
            [item.id, item.empresa_id, q]
        );
    }
    return alocacoes;
}

async function moverNaConsignante(client, { empresa_id, produto_id, local_id, tipo, quantidade, motivo }) {
    const r = await estoque().criarMovimentacao({
        produto_id, tipo, quantidade, motivo, usuario_id: null, empresa_id, local_id, origem: 'consignacao', consignacao: 'evento'
    }, client);
    if (r.erro) throw divergencia();
}

async function inserirEvento(client, e) {
    const { rows } = await client.query(
        `INSERT INTO consignacao_eventos
            (empresa_id, vinculo_id, remessa_item_id, tipo, quantidade, preco_referencia, valor_repasse, preco_praticado, valor_devido,
             empresa_consignataria_id, produto_consignatario_id, venda_id, item_venda_id, movimentacao_id, evento_estornado_id)
         VALUES ($1, $2, $3, $4::varchar, $5::int, $6::numeric, $7::numeric, $8,
                 CASE $4::varchar WHEN 'venda' THEN $7::numeric * $5::int WHEN 'estorno' THEN -($7::numeric * $5::int) ELSE $6::numeric * $5::int END,
                 $9, $10, $11, $12, $13, $14)
         RETURNING id`,
        [e.empresa_id, e.vinculo_id, e.remessa_item_id, e.tipo, e.quantidade, e.preco_referencia, e.valor_repasse, e.preco_praticado ?? null,
            e.empresa_consignataria_id, e.produto_consignatario_id, e.venda_id ?? null, e.item_venda_id ?? null, e.movimentacao_id ?? null,
            e.evento_estornado_id ?? null]
    );
    return rows[0].id;
}

// Custo econômico da peça consignada vendida = o repasse devido por ela, ponderado pelos itens de remessa que o FIFO
// consumiu (cada remessa pode ter um repasse). Em centavos inteiros; o item de venda guarda 6 casas.
function custoPonderadoDoRepasse(alocacoes) {
    const quantidade = alocacoes.reduce((soma, { quantidade: q }) => soma + q, 0);
    const centavos = alocacoes.reduce((soma, { item, quantidade: q }) => soma + Math.round(Number(item.valor_repasse) * 100) * q, 0);
    return (centavos / 100 / quantidade).toFixed(6);
}

// Venda na consignatária: `itens` são as linhas de itens_venda recém-gravadas (id, produto_id, quantidade, preco_unitario).
// Itens de produtos próprios são ignorados. O preço praticado é o unitário do item (antes do desconto geral da venda).
async function registrarVendas(client, { empresa_id, venda_id, itens }) {
    const ids = [...new Set(itens.map((i) => i.produto_id))];
    const { rows } = await client.query(
        `SELECT id FROM produtos WHERE empresa_id = $1 AND id = ANY($2::int[]) AND origem = 'consignado'`,
        [empresa_id, ids]
    );
    const consignados = new Set(rows.map((r) => r.id));

    for (const item of itens.filter((i) => consignados.has(i.produto_id))) {
        const v = await vinculoDoProduto(client, empresa_id, item.produto_id);
        const alocacoes = await alocarFifo(client, { empresa_consignataria_id: empresa_id, produto_consignatario_id: item.produto_id, quantidade: item.quantidade });

        // O custo congelado no item da venda era o produtos.custo (repasse da última reposição). O repasse de verdade é o das
        // remessas de onde as peças saíram: sem isto a margem do salão e o repasse devido deixam de bater.
        await client.query(
            'UPDATE itens_venda SET custo_unitario = $3 WHERE id = $1 AND empresa_id = $2',
            [item.id, empresa_id, custoPonderadoDoRepasse(alocacoes)]
        );

        for (const { item: ri, quantidade } of alocacoes) {
            await inserirEvento(client, {
                empresa_id: v.empresa_id, vinculo_id: v.id, remessa_item_id: ri.id, tipo: 'venda', quantidade,
                preco_referencia: ri.preco_referencia, valor_repasse: ri.valor_repasse, preco_praticado: item.preco_unitario,
                empresa_consignataria_id: empresa_id, produto_consignatario_id: item.produto_id, venda_id, item_venda_id: item.id
            });
            await moverNaConsignante(client, {
                empresa_id: v.empresa_id, produto_id: ri.produto_id, local_id: v.local_id, tipo: 'saida', quantidade,
                motivo: `Consignação: vendida pelo parceiro (venda #${venda_id} do parceiro)`
            });
        }
    }
}

// Cancelamento de venda na consignatária. Dentro do prazo de devolução do vínculo: estorna cada evento (a peça volta ao
// consignado nas duas pontas). Fora do prazo: recusa o cancelamento, porque o repasse dessas peças continua devido.
// `dias` = idade da venda calculada pelo cancelamento (mesma régua das faixas de autorização).
async function estornarVenda(client, { empresa_id, venda_id, dias }) {
    const { rows: eventos } = await client.query(
        `SELECT e.*, v.local_id, v.prazo_devolucao_dias, ec.nome AS consignante_nome, ri.produto_id AS produto_consignante_id
         FROM consignacao_eventos e
         JOIN vinculos_consignacao v ON v.id = e.vinculo_id AND v.empresa_id = e.empresa_id
         JOIN empresas ec ON ec.id = e.empresa_id
         JOIN remessa_consignacao_itens ri ON ri.id = e.remessa_item_id AND ri.empresa_id = e.empresa_id
         WHERE e.empresa_consignataria_id = $1 AND e.venda_id = $2 AND e.tipo = 'venda'
           AND NOT EXISTS (SELECT 1 FROM consignacao_eventos x WHERE x.evento_estornado_id = e.id)
         ORDER BY e.id`,
        [empresa_id, venda_id]
    );
    if (!eventos.length) return;

    const prazo = Math.min(...eventos.map((e) => e.prazo_devolucao_dias));
    if (dias > prazo) {
        throw new AppError(
            `Esta venda tem peças consignadas de ${eventos[0].consignante_nome} e passou do prazo de devolução da consignação (${prazo} dias): `
            + 'o repasse dessas peças continua devido e a venda não pode ser cancelada.',
            409
        );
    }

    // Mesma ordem de trava da venda (produto da consignatária → item de remessa → produto da consignante): sem isso, um
    // cancelamento e uma venda simultâneos do mesmo produto se esperariam em ordens opostas (deadlock).
    await client.query(
        'SELECT id FROM produtos WHERE empresa_id = $1 AND id = ANY($2::int[]) ORDER BY id FOR UPDATE',
        [empresa_id, [...new Set(eventos.map((e) => e.produto_consignatario_id))]]
    );

    for (const e of eventos) {
        await client.query(
            `SELECT 1 FROM remessa_consignacao_itens WHERE id = $1 AND empresa_id = $2 FOR UPDATE`,
            [e.remessa_item_id, e.empresa_id]
        );
        await client.query(
            'UPDATE remessa_consignacao_itens SET quantidade_baixada = quantidade_baixada - $3 WHERE id = $1 AND empresa_id = $2',
            [e.remessa_item_id, e.empresa_id, e.quantidade]
        );
        await inserirEvento(client, {
            empresa_id: e.empresa_id, vinculo_id: e.vinculo_id, remessa_item_id: e.remessa_item_id, tipo: 'estorno', quantidade: e.quantidade,
            preco_referencia: e.preco_referencia, valor_repasse: e.valor_repasse, preco_praticado: e.preco_praticado,
            empresa_consignataria_id: empresa_id, produto_consignatario_id: e.produto_consignatario_id,
            venda_id, item_venda_id: e.item_venda_id, evento_estornado_id: e.id
        });
        await moverNaConsignante(client, {
            empresa_id: e.empresa_id, produto_id: e.produto_consignante_id, local_id: e.local_id, tipo: 'entrada', quantidade: e.quantidade,
            motivo: `Consignação: venda #${venda_id} do parceiro cancelada no prazo`
        });
    }
}

// Saída de peça consignada que não é venda (perda, avaria, brinde, ajuste ou conferência para menos): o parceiro deve a
// referência cheia. Chamado por criarMovimentacao, depois de gravar a movimentação da consignatária.
async function registrarPerda(client, { empresa_id, produto_id, quantidade, movimentacao_id }) {
    const v = await vinculoDoProduto(client, empresa_id, produto_id);
    const alocacoes = await alocarFifo(client, { empresa_consignataria_id: empresa_id, produto_consignatario_id: produto_id, quantidade });

    for (const { item: ri, quantidade: q } of alocacoes) {
        await inserirEvento(client, {
            empresa_id: v.empresa_id, vinculo_id: v.id, remessa_item_id: ri.id, tipo: 'perda', quantidade: q,
            preco_referencia: ri.preco_referencia, valor_repasse: ri.valor_repasse,
            empresa_consignataria_id: empresa_id, produto_consignatario_id: produto_id, movimentacao_id
        });
        await moverNaConsignante(client, {
            empresa_id: v.empresa_id, produto_id: ri.produto_id, local_id: v.local_id, tipo: 'saida', quantidade: q,
            motivo: `Consignação: perda no parceiro (movimentação #${movimentacao_id} do parceiro)`
        });
    }
}

// Local consignado de um vínculo ATIVO da própria empresa (consignante): só se movimenta pelos fluxos da consignação.
async function localDeVinculoAtivo(client, empresa_id, local_id) {
    const { rows } = await client.query(
        `SELECT 1 FROM vinculos_consignacao WHERE empresa_id = $1 AND local_id = $2 AND status = 'ativo' LIMIT 1`,
        [empresa_id, local_id]
    );
    return rows.length > 0;
}

// ---------- Leitura: visão em tempo real (as duas pontas) ----------

const PARTE = '(e.empresa_id = $1 OR e.empresa_consignataria_id = $1)';

async function listar({ empresa_id, vinculo_id, tipo, limit, offset }) {
    const where = `${PARTE} AND ($2::int IS NULL OR e.vinculo_id = $2) AND ($3::text IS NULL OR e.tipo = $3)`;
    const params = [empresa_id, vinculo_id ?? null, tipo ?? null];

    const { rows: [{ total }] } = await db.query(`SELECT COUNT(*)::int AS total FROM consignacao_eventos e WHERE ${where}`, params);
    const { rows } = await db.query(
        `SELECT e.id, e.empresa_id, e.vinculo_id, e.tipo, e.quantidade, e.preco_referencia::float8 AS preco_referencia,
                e.valor_repasse::float8 AS valor_repasse, e.preco_praticado::float8 AS preco_praticado, e.valor_devido::float8 AS valor_devido,
                e.venda_id, e.criado_em, e.acerto_id, e.empresa_consignataria_id,
                pc.nome AS nome, ec.nome AS consignante_nome, eg.nome AS consignataria_nome, v.compartilha_preco_venda
         FROM consignacao_eventos e
         JOIN vinculos_consignacao v ON v.id = e.vinculo_id AND v.empresa_id = e.empresa_id
         JOIN produtos pc ON pc.id = e.produto_consignatario_id AND pc.empresa_id = e.empresa_consignataria_id
         JOIN empresas ec ON ec.id = e.empresa_id
         JOIN empresas eg ON eg.id = e.empresa_consignataria_id
         WHERE ${where}
         ORDER BY e.criado_em DESC, e.id DESC
         LIMIT $4 OFFSET $5`,
        [...params, limit, offset]
    );
    return { items: rows, total: Number(total) };
}

// Resumo do vínculo: peças com o parceiro, vendidas, perdidas e o devido ainda não acertado.
async function resumo(empresa_id, vinculo_id) {
    const { rows: [v] } = await db.query(
        `SELECT id, empresa_id FROM vinculos_consignacao WHERE id = $1 AND (empresa_id = $2 OR empresa_consignataria_id = $2)`,
        [vinculo_id, empresa_id]
    );
    if (!v) return null;

    const { rows: [pecas] } = await db.query(
        `SELECT COALESCE(SUM(i.quantidade - i.quantidade_baixada), 0)::int AS com_parceiro,
                COALESCE(SUM((i.quantidade - i.quantidade_baixada) * i.valor_repasse), 0)::float8 AS valor_repasse_com_parceiro
         FROM remessa_consignacao_itens i
         JOIN remessas_consignacao r ON r.id = i.remessa_id AND r.empresa_id = i.empresa_id
         WHERE r.empresa_id = $1 AND r.vinculo_id = $2 AND r.status = 'aceita'`,
        [v.empresa_id, v.id]
    );
    const { rows: [mov] } = await db.query(
        `SELECT COALESCE(SUM(CASE tipo WHEN 'venda' THEN quantidade WHEN 'estorno' THEN -quantidade ELSE 0 END), 0)::int AS vendidas,
                COALESCE(SUM(CASE WHEN tipo = 'perda' THEN quantidade ELSE 0 END), 0)::int AS perdidas,
                COALESCE(SUM(valor_devido) FILTER (WHERE acerto_id IS NULL), 0)::float8 AS devido_em_aberto
         FROM consignacao_eventos WHERE empresa_id = $1 AND vinculo_id = $2`,
        [v.empresa_id, v.id]
    );
    // Repasse devido = o que ainda não foi pago: eventos em aberto (ainda sem acerto confirmado) + acertos confirmados e não
    // recebidos. Acerto pendente/contestado não soma: os eventos dele seguem em aberto (só ganham acerto_id na confirmação).
    const { rows: [ace] } = await db.query(
        `SELECT COALESCE(SUM(total) FILTER (WHERE status = 'confirmado'), 0)::float8 AS devido_em_acerto
         FROM acertos_consignacao WHERE empresa_id = $1 AND vinculo_id = $2`,
        [v.empresa_id, v.id]
    );
    // Sinais para a Central: acertos esperando alguém (pendente/contestado) ou dinheiro a receber (confirmado), e peças
    // paradas = saldo com o parceiro de itens de remessa aceita há mais de DIAS_PECA_PARADA dias sem nenhuma venda no período.
    const { rows: [sinais] } = await db.query(
        `SELECT (SELECT COUNT(*)::int FROM acertos_consignacao
                  WHERE empresa_id = $1 AND vinculo_id = $2 AND status IN ('pendente', 'contestado')) AS acertos_pendentes,
                (SELECT COUNT(*)::int FROM acertos_consignacao
                  WHERE empresa_id = $1 AND vinculo_id = $2 AND status = 'confirmado') AS acertos_a_receber,
                (SELECT COALESCE(SUM(i.quantidade - i.quantidade_baixada), 0)::int
                   FROM remessa_consignacao_itens i
                   JOIN remessas_consignacao r ON r.id = i.remessa_id AND r.empresa_id = i.empresa_id
                  WHERE r.empresa_id = $1 AND r.vinculo_id = $2 AND r.status = 'aceita'
                    AND r.resolvido_em < NOW() - make_interval(days => $3)
                    AND NOT EXISTS (SELECT 1 FROM consignacao_eventos e
                                     WHERE e.empresa_id = i.empresa_id AND e.remessa_item_id = i.id AND e.tipo = 'venda'
                                       AND e.criado_em >= NOW() - make_interval(days => $3))) AS pecas_paradas`,
        [v.empresa_id, v.id, DIAS_PECA_PARADA]
    );
    // Peças já saídas do parceiro, a caminho da consignante (devolução pendente); recebidas não contam mais.
    const { rows: [dev] } = await db.query(
        `SELECT COALESCE(SUM(i.quantidade), 0)::int AS em_devolucao
         FROM devolucao_consignacao_itens i
         JOIN devolucoes_consignacao d ON d.id = i.devolucao_id AND d.empresa_id = i.empresa_id
         WHERE d.empresa_id = $1 AND d.vinculo_id = $2 AND d.status = 'pendente'`,
        [v.empresa_id, v.id]
    );
    const devido_total = Math.round((mov.devido_em_aberto + ace.devido_em_acerto) * 100) / 100;
    return { vinculo_id: v.id, empresa_id: v.empresa_id, ...pecas, ...mov, ...ace, ...sinais, ...dev, devido_total };
}

module.exports = {
    TIPOS_FLUXO, alocarFifo, registrarVendas, estornarVenda, registrarPerda, localDeVinculoAtivo, listar, resumo
};
