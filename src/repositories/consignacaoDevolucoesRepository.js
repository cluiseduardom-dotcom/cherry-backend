const db = require('../config/db');
const AppError = require('../errors/AppError');
const { executarComLock, executarComLockPorteira } = require('./shared/transacoes');
const idempotencia = require('./shared/idempotencia');
const estoqueRepository = require('./estoqueRepository');
const { alocarFifo } = require('./consignacaoEventosRepository');

// Devolução de peças não vendidas (migration 144). Como na remessa, quem envia cria e quem recebe aceita:
//   consignatária cria (as peças saem do estoque dela na hora e os itens de remessa são baixados em FIFO);
//   consignante recebe (sai do local consignado do vínculo, entra no local que ela escolher) ou recusa;
//   consignatária pode cancelar enquanto pendente. Recusa/cancelamento devolvem as peças à consignatária.
// Dono = consignante (empresa_id). Ordem de trava igual à da venda: produto da consignatária → item de remessa →
// produto da consignante. Devolução não é dinheiro: não gera evento nem entra no acerto.

const DESTINOS_PERMITIDOS = ['central', 'maleta'];

const COLUNAS = 'd.*, ec.nome AS consignante_nome, eg.nome AS consignataria_nome, lo.nome AS origem_nome, ld.nome AS destino_nome';
const FROM_DEVOLUCAO = `
    FROM devolucoes_consignacao d
    JOIN empresas ec ON ec.id = d.empresa_id
    JOIN empresas eg ON eg.id = d.empresa_consignataria_id
    JOIN locais_estoque lo ON lo.id = d.origem_local_id AND lo.empresa_id = d.empresa_consignataria_id
    LEFT JOIN locais_estoque ld ON ld.id = d.destino_local_id AND ld.empresa_id = d.empresa_id`;
const SELECT_DEVOLUCAO = `SELECT ${COLUNAS} ${FROM_DEVOLUCAO}`;

const PARTE = '(d.empresa_id = $1 OR d.empresa_consignataria_id = $1)';

async function itensDe(client, empresa_id, devolucao_id) {
    const { rows } = await client.query(
        `SELECT i.id, i.remessa_item_id, i.produto_id, i.produto_consignatario_id, i.empresa_consignataria_id, i.quantidade,
                i.quantidade_recebida, i.preco_referencia::float8 AS preco_referencia, i.valor_repasse::float8 AS valor_repasse, p.nome
         FROM devolucao_consignacao_itens i
         JOIN produtos p ON p.id = i.produto_consignatario_id AND p.empresa_id = i.empresa_consignataria_id
         WHERE i.empresa_id = $1 AND i.devolucao_id = $2
         ORDER BY i.produto_consignatario_id, i.remessa_item_id`,
        [empresa_id, devolucao_id]
    );
    return rows;
}

async function obter(empresa_id, id) {
    const { rows } = await db.query(`${SELECT_DEVOLUCAO} WHERE ${PARTE} AND d.id = $2`, [empresa_id, id]);
    if (!rows[0]) return null;
    return { ...rows[0], itens: await itensDe(db, rows[0].empresa_id, id) };
}

async function listar({ empresa_id, vinculo_id, status, limit, offset }) {
    const where = `${PARTE} AND ($2::int IS NULL OR d.vinculo_id = $2) AND ($3::text IS NULL OR d.status = $3)`;
    const params = [empresa_id, vinculo_id ?? null, status ?? null];
    const { rows: [{ total }] } = await db.query(`SELECT COUNT(*)::int AS total FROM devolucoes_consignacao d WHERE ${where}`, params);
    const { rows } = await db.query(
        `SELECT ${COLUNAS}, t.pecas, t.total_referencia, t.total_repasse ${FROM_DEVOLUCAO}
         LEFT JOIN LATERAL (
             SELECT SUM(i.quantidade)::int AS pecas, SUM(i.quantidade * i.preco_referencia)::float8 AS total_referencia,
                    SUM(i.quantidade * i.valor_repasse)::float8 AS total_repasse
             FROM devolucao_consignacao_itens i WHERE i.empresa_id = d.empresa_id AND i.devolucao_id = d.id
         ) t ON true
         WHERE ${where}
         ORDER BY CASE d.status WHEN 'pendente' THEN 0 ELSE 1 END, d.id DESC
         LIMIT $4 OFFSET $5`,
        [...params, limit, offset]
    );
    return { items: rows, total: Number(total) };
}

async function centralDe(client, empresa_id) {
    const { rows } = await client.query(
        `SELECT id FROM locais_estoque WHERE empresa_id = $1 AND tipo = 'central' AND ativo = true ORDER BY id LIMIT 1`,
        [empresa_id]
    );
    if (!rows[0]) throw new AppError('Empresa sem local de estoque central ativo', 409);
    return rows[0].id;
}

function erroDeEstoque(erro, nome) {
    if (erro === 'ESTOQUE_INSUFICIENTE') return new AppError(`Não há peças suficientes de ${nome} nesse local`, 409);
    if (erro === 'LOCAL_NAO_ENCONTRADO') return new AppError('Local de estoque inválido', 400);
    return new AppError('Não foi possível movimentar o estoque da devolução', 409);
}

// Consignatária devolve: `itens` = [{ produto_id (produto consignado dela), quantidade }].
async function criar({ empresa_id, usuario_id, vinculo_id, origem_local_id, itens, observacao, idempotencia: idem }) {
    const { rows: [dono] } = await db.query(
        'SELECT empresa_id FROM vinculos_consignacao WHERE id = $1 AND empresa_consignataria_id = $2',
        [vinculo_id, empresa_id]
    );
    if (!dono) throw new AppError('Vínculo não encontrado', 404);

    return executarComLockPorteira('vinculos_consignacao', { coluna: 'id', valor: vinculo_id }, dono.empresa_id, async (v, client) => {
        if (!v || v.empresa_consignataria_id !== empresa_id) throw new AppError('Vínculo não encontrado', 404);
        const reserva = await idempotencia.reservar(client, { empresa_id, usuario_id, ...idem, endpoint: `POST /consignacao/vinculos/${vinculo_id}/devolucoes` });
        if (reserva?.repetida) return reserva.recurso_id;
        if (v.status !== 'ativo') throw new AppError('Este vínculo não está ativo', 409);

        let origem = origem_local_id;
        if (origem == null) {
            origem = await centralDe(client, empresa_id);
        } else {
            const { rows } = await client.query(
                'SELECT 1 FROM locais_estoque WHERE id = $1 AND empresa_id = $2 AND ativo = true AND tipo = ANY($3::text[])',
                [origem, empresa_id, DESTINOS_PERMITIDOS]
            );
            if (!rows.length) throw new AppError('Escolha um local de origem ativo (Central ou maleta)', 400);
        }
        const { rows: [d] } = await client.query(
            `INSERT INTO devolucoes_consignacao (empresa_id, vinculo_id, empresa_consignataria_id, origem_local_id, observacao, criado_por)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [v.empresa_id, v.id, empresa_id, origem, observacao || null, usuario_id]
        ).catch((erro) => {
            if (erro.code === '23503') throw new AppError('Local de estoque inválido', 400);
            throw erro;
        });

        // Ordem fixa por produto: duas devoluções simultâneas travam os produtos na mesma sequência.
        for (const item of [...itens].sort((a, b) => a.produto_id - b.produto_id)) {
            const { rows: [p] } = await client.query(
                `SELECT id, nome FROM produtos WHERE id = $1 AND empresa_id = $2 AND origem = 'consignado' AND consignacao_vinculo_id = $3`,
                [item.produto_id, empresa_id, v.id]
            );
            if (!p) throw new AppError('Peça não encontrada nesta consignação', 404);

            const mov = await estoqueRepository.criarMovimentacao({
                produto_id: p.id, tipo: 'saida', quantidade: item.quantidade, usuario_id, empresa_id, local_id: origem,
                motivo: `Consignação: devolução #${d.id}`, origem: 'consignacao', consignacao: 'devolucao'
            }, client);
            if (mov.erro) throw erroDeEstoque(mov.erro, p.nome);

            const alocacoes = await alocarFifo(client, { empresa_consignataria_id: empresa_id, produto_consignatario_id: p.id, quantidade: item.quantidade });
            for (const { item: ri, quantidade } of alocacoes) {
                await client.query(
                    `INSERT INTO devolucao_consignacao_itens
                        (empresa_id, devolucao_id, remessa_item_id, produto_id, empresa_consignataria_id, produto_consignatario_id,
                         quantidade, preco_referencia, valor_repasse)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
                    [v.empresa_id, d.id, ri.id, ri.produto_id, empresa_id, p.id, quantidade, ri.preco_referencia, ri.valor_repasse]
                );
            }
        }
        await idempotencia.registrar(client, reserva, d.id);
        return d.id;
    });
}

async function donaParaConsignataria(empresa_id, id) {
    const { rows } = await db.query('SELECT empresa_id FROM devolucoes_consignacao WHERE id = $1 AND empresa_consignataria_id = $2', [id, empresa_id]);
    return rows[0] ? rows[0].empresa_id : null;
}

function exigirPendente(d) {
    if (!d) throw new AppError('Devolução não encontrada', 404);
    if (d.status !== 'pendente') throw new AppError(`Devolução já está ${d.status}`, 409);
}

async function resolver(client, d, { status, usuario_id, empresa_id, motivo, destino_local_id }) {
    await client.query(
        `UPDATE devolucoes_consignacao
         SET status = $3, resolvido_por = $4, resolvido_por_empresa_id = $5, resolvido_em = NOW(), motivo = $6, destino_local_id = $7
         WHERE id = $1 AND empresa_id = $2`,
        [d.id, d.empresa_id, status, usuario_id, empresa_id, motivo ?? null, destino_local_id ?? null]
    );
}

// Recusa, cancelamento ou parte não recebida: as peças voltam ao local de onde saíram na consignatária e aos itens de
// remessa de origem. `quantidades` (item da devolução → peças a devolver) limita o retorno a uma parte; sem ele, tudo volta.
// `usuarioConsignataria` só quando quem desfaz é a própria consignatária: usuário da consignante não vai para a trilha dela.
async function devolverAoParceiro(client, d, usuarioConsignataria, quantidades = null) {
    const itens = (await itensDe(client, d.empresa_id, d.id))
        .map((i) => ({ ...i, aDevolver: quantidades ? (quantidades.get(i.id) ?? 0) : i.quantidade }))
        .filter((i) => i.aDevolver > 0);
    const porProduto = new Map();
    for (const i of itens) porProduto.set(i.produto_consignatario_id, (porProduto.get(i.produto_consignatario_id) ?? 0) + i.aDevolver);

    for (const [produto_id, quantidade] of [...porProduto].sort((a, b) => a[0] - b[0])) {
        const mov = await estoqueRepository.criarMovimentacao({
            produto_id, tipo: 'entrada', quantidade, usuario_id: usuarioConsignataria,
            empresa_id: d.empresa_consignataria_id, local_id: d.origem_local_id,
            motivo: `Consignação: devolução #${d.id} não concluída`, origem: 'consignacao', consignacao: 'devolucao'
        }, client);
        if (mov.erro) throw new AppError('O local de onde as peças saíram não está mais ativo; reative-o antes de desfazer a devolução', 409);
    }
    for (const i of [...itens].sort((a, b) => a.remessa_item_id - b.remessa_item_id)) {
        await client.query('SELECT 1 FROM remessa_consignacao_itens WHERE id = $1 AND empresa_id = $2 FOR UPDATE', [i.remessa_item_id, d.empresa_id]);
        await client.query(
            'UPDATE remessa_consignacao_itens SET quantidade_baixada = quantidade_baixada - $3 WHERE id = $1 AND empresa_id = $2',
            [i.remessa_item_id, d.empresa_id, i.aDevolver]
        );
    }
}

// Quanto cada linha da devolução recebeu, dado quanto da consignante recebeu por produto: as linhas mais antigas (FIFO)
// ficam com o recebido; o que sobra é o que volta ao parceiro. `recebidas`: produto_id da consignante → quantidade.
function distribuirRecebido(itens, recebidas) {
    const restante = new Map(recebidas);
    const porLinha = new Map();
    for (const i of [...itens].sort((a, b) => a.remessa_item_id - b.remessa_item_id)) {
        const disponivel = restante.get(i.produto_id) ?? 0;
        const recebida = Math.min(disponivel, i.quantidade);
        restante.set(i.produto_id, disponivel - recebida);
        porLinha.set(i.id, recebida);
    }
    return porLinha;
}

// Consignante recebe as peças no local escolhido (padrão: Central).
// `itens` (opcional): o que a consignante de fato recebeu, por peça dela (produto_id → quantidade, 0..devolvida). Sem `itens`,
// recebe tudo. Recebimento parcial exige `motivo`; o que não chegou volta ao estoque da consignatária e aos itens de remessa.
async function receber({ empresa_id, id, usuario_id, destino_local_id, itens: recebidosInformados, motivo }) {
    return executarComLock('devolucoes_consignacao', { coluna: 'id', valor: id }, empresa_id, null, async (d, client) => {
        exigirPendente(d);
        const { rows: [v] } = await client.query('SELECT local_id FROM vinculos_consignacao WHERE id = $1 AND empresa_id = $2', [d.vinculo_id, empresa_id]);

        let destino = destino_local_id;
        if (destino == null) {
            destino = await centralDe(client, empresa_id);
        } else {
            const { rows } = await client.query(
                'SELECT 1 FROM locais_estoque WHERE id = $1 AND empresa_id = $2 AND ativo = true AND tipo = ANY($3::text[])',
                [destino, empresa_id, DESTINOS_PERMITIDOS]
            );
            if (!rows.length) throw new AppError('Escolha um local de destino ativo (Central ou maleta)', 400);
        }

        const linhas = await itensDe(client, empresa_id, d.id);
        const devolvido = new Map();
        for (const i of linhas) devolvido.set(i.produto_id, (devolvido.get(i.produto_id) ?? 0) + i.quantidade);

        let recebidas = new Map(devolvido);
        if (recebidosInformados) {
            recebidas = new Map();
            for (const r of recebidosInformados) {
                if (!devolvido.has(r.produto_id)) throw new AppError('Peça não faz parte desta devolução', 400);
                if (recebidas.has(r.produto_id)) throw new AppError('Peça repetida no recebimento', 400);
                if (r.quantidade > devolvido.get(r.produto_id)) throw new AppError('Quantidade recebida maior que a devolvida', 400);
                recebidas.set(r.produto_id, r.quantidade);
            }
            for (const produto_id of devolvido.keys()) {
                if (!recebidas.has(produto_id)) throw new AppError('Informe a quantidade recebida de todas as peças da devolução', 400);
            }
        }
        const totalRecebido = [...recebidas.values()].reduce((t, q) => t + q, 0);
        const parcial = [...devolvido].some(([pid, q]) => recebidas.get(pid) < q);
        if (totalRecebido === 0) throw new AppError('Nenhuma peça recebida: use a recusa da devolução', 400);
        if (parcial && !(motivo && motivo.trim().length >= 3)) throw new AppError('Informe o motivo do recebimento parcial', 400);

        for (const [produto_id, quantidade] of [...recebidas].filter(([, q]) => q > 0).sort((a, b) => a[0] - b[0])) {
            const saida = await estoqueRepository.criarMovimentacao({
                produto_id, tipo: 'saida', quantidade, usuario_id, empresa_id, local_id: v.local_id,
                motivo: `Consignação: devolução #${d.id} recebida do parceiro`, origem: 'consignacao', consignacao: 'evento'
            }, client);
            if (saida.erro) throw new AppError('O estoque consignado não confere com a devolução. Confira as peças antes de receber.', 409);
            const entrada = await estoqueRepository.criarMovimentacao({
                produto_id, tipo: 'entrada', quantidade, usuario_id, empresa_id, local_id: destino,
                motivo: `Consignação: devolução #${d.id} recebida do parceiro`, origem: 'consignacao'
            }, client);
            if (entrada.erro) throw erroDeEstoque(entrada.erro, 'a peça');
        }

        const porLinha = distribuirRecebido(linhas, recebidas);
        for (const i of linhas) {
            await client.query(
                'UPDATE devolucao_consignacao_itens SET quantidade_recebida = $3 WHERE id = $1 AND empresa_id = $2',
                [i.id, empresa_id, porLinha.get(i.id)]
            );
        }
        if (parcial) {
            const naoRecebido = new Map(linhas.map((i) => [i.id, i.quantidade - porLinha.get(i.id)]));
            await devolverAoParceiro(client, d, null, naoRecebido);
        }

        await resolver(client, d, { status: 'recebida', usuario_id, empresa_id, destino_local_id: destino, motivo: parcial ? motivo.trim() : null });
    });
}

async function recusar({ empresa_id, id, usuario_id, motivo }) {
    return executarComLock('devolucoes_consignacao', { coluna: 'id', valor: id }, empresa_id, null, async (d, client) => {
        exigirPendente(d);
        await devolverAoParceiro(client, d, null);
        await resolver(client, d, { status: 'recusada', usuario_id, empresa_id, motivo });
    });
}

async function cancelar({ empresa_id, id, usuario_id, motivo }) {
    const dona = await donaParaConsignataria(empresa_id, id);
    if (!dona) throw new AppError('Devolução não encontrada', 404);

    return executarComLock('devolucoes_consignacao', { coluna: 'id', valor: id }, dona, null, async (d, client) => {
        exigirPendente(d);
        await devolverAoParceiro(client, d, usuario_id);
        await resolver(client, d, { status: 'cancelada', usuario_id, empresa_id, motivo });
    });
}

// Peças deste vínculo no estoque da consignatária, com o saldo na Central e em cada local de origem possível (Central/maleta).
async function pecasDaConsignataria(empresa_id, vinculo_id) {
    const { rows: [v] } = await db.query('SELECT id FROM vinculos_consignacao WHERE id = $1 AND empresa_consignataria_id = $2', [vinculo_id, empresa_id]);
    if (!v) return null;
    const { rows } = await db.query(
        `SELECT p.id AS produto_id, p.nome, p.sku, p.estoque_atual,
                COALESCE((SELECT el.saldo FROM estoque_locais el JOIN locais_estoque l ON l.id = el.local_id AND l.empresa_id = el.empresa_id
                          WHERE el.produto_id = p.id AND el.empresa_id = p.empresa_id AND l.tipo = 'central' AND l.ativo = true
                          ORDER BY l.id LIMIT 1), 0) AS saldo_central,
                COALESCE((SELECT json_agg(json_build_object('local_id', l.id, 'nome', l.nome, 'tipo', l.tipo, 'saldo', el.saldo) ORDER BY l.id)
                          FROM estoque_locais el JOIN locais_estoque l ON l.id = el.local_id AND l.empresa_id = el.empresa_id
                          WHERE el.produto_id = p.id AND el.empresa_id = p.empresa_id AND l.ativo = true
                            AND l.tipo = ANY($3::text[]) AND el.saldo > 0), '[]'::json) AS locais
         FROM produtos p
         WHERE p.empresa_id = $1 AND p.origem = 'consignado' AND p.consignacao_vinculo_id = $2 AND p.estoque_atual > 0
         ORDER BY p.nome, p.id`,
        [empresa_id, vinculo_id, DESTINOS_PERMITIDOS]
    );
    return rows;
}

module.exports = { criar, obter, listar, receber, recusar, cancelar, pecasDaConsignataria };
