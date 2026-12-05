const db = require('../config/db');
const AppError = require('../errors/AppError');
const { executarComLock, executarComLockPorteira } = require('./shared/transacoes');
const idempotencia = require('./shared/idempotencia');
const contasPagarRepository = require('./contasPagarRepository');
const { sqlDiaSP, dataDoBanco } = require('../utils/dataSaoPaulo');

// Acerto de consignação (migration 143). Dono = consignante. A consignatária só alcança o acerto do vínculo em que é a
// outra ponta. Escritas cruzadas, só na confirmação da consignatária: marcar os eventos (acerto_id) e criar a conta a
// pagar DELA. Tudo numa transação, com a linha do acerto travada.

const VIOLACAO_UNICA = '23505';
const DIA_EVENTO = sqlDiaSP('e.criado_em');

// Eventos em aberto de um vínculo até o fim do dia de corte (São Paulo). `ultimoEventoId` limita ao que o fechamento viu.
const ABERTOS = `e.empresa_id = $1 AND e.vinculo_id = $2 AND e.acerto_id IS NULL AND ${DIA_EVENTO} <= $3::date`;

const SELECT_ACERTO = `
    SELECT a.*, a.total::float8 AS total, ec.nome AS consignante_nome, eg.nome AS consignataria_nome,
           cp.status AS conta_pagar_status, cp.data_pagamento AS conta_pagar_data_pagamento
    FROM acertos_consignacao a
    JOIN empresas ec ON ec.id = a.empresa_id
    JOIN empresas eg ON eg.id = a.empresa_consignataria_id
    LEFT JOIN contas_pagar cp ON cp.id = a.conta_pagar_id AND cp.empresa_id = a.empresa_consignataria_id`;

const PARTE = '(a.empresa_id = $1 OR a.empresa_consignataria_id = $1)';

async function somaAbertos(client, { empresa_id, vinculo_id, data_corte, ultimo_evento_id = null, travar = false }) {
    const { rows } = await client.query(
        `SELECT e.id, e.valor_devido FROM consignacao_eventos e
         WHERE ${ABERTOS} AND ($4::int IS NULL OR e.id <= $4)
         ORDER BY e.id ${travar ? 'FOR UPDATE' : ''}`,
        [empresa_id, vinculo_id, data_corte, ultimo_evento_id]
    );
    // Soma em centavos inteiros: NUMERIC chega como texto e nada de ponto flutuante na conta do dinheiro.
    const centavos = rows.reduce((s, r) => s + Math.round(Number(r.valor_devido) * 100), 0);
    return { ids: rows.map((r) => r.id), quantidade: rows.length, total: centavos / 100, ultimo: rows.length ? rows[rows.length - 1].id : null };
}

async function fechar({ empresa_id, usuario_id, vinculo_id, data_corte, data_vencimento, observacao, idempotencia: idem }) {
    try {
        return await executarComLockPorteira('vinculos_consignacao', { coluna: 'id', valor: vinculo_id }, empresa_id, async (v, client) => {
            if (!v) throw new AppError('Vínculo não encontrado', 404);
            const reserva = await idempotencia.reservar(client, { empresa_id, usuario_id, ...idem, endpoint: `POST /consignacao/vinculos/${vinculo_id}/acertos` });
            if (reserva?.repetida) return reserva.recurso_id;
            if (!['ativo', 'encerrado'].includes(v.status)) throw new AppError('Este vínculo não tem acerto a fazer', 409);

            const abertos = await somaAbertos(client, { empresa_id, vinculo_id, data_corte });
            if (!abertos.quantidade) throw new AppError('Nenhuma venda, cancelamento ou perda em aberto até essa data', 409);
            if (abertos.total <= 0) {
                throw new AppError('O saldo do período é zero ou negativo (créditos de vendas canceladas): nada a acertar agora; fica para o próximo acerto', 409);
            }

            const { rows: [a] } = await client.query(
                `INSERT INTO acertos_consignacao
                    (empresa_id, vinculo_id, empresa_consignataria_id, data_corte, data_vencimento, ultimo_evento_id,
                     quantidade_eventos, total, observacao, criado_por)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
                [empresa_id, vinculo_id, v.empresa_consignataria_id, data_corte, data_vencimento, abertos.ultimo,
                    abertos.quantidade, abertos.total, observacao || null, usuario_id]
            );
            await idempotencia.registrar(client, reserva, a.id);
            return a.id;
        });
    } catch (erro) {
        if (erro.code === VIOLACAO_UNICA) throw new AppError('Já existe um acerto aguardando o parceiro neste vínculo', 409);
        throw erro;
    }
}

async function obter(empresa_id, id) {
    const { rows } = await db.query(`${SELECT_ACERTO} WHERE ${PARTE} AND a.id = $2`, [empresa_id, id]);
    return rows[0] || null;
}

// Eventos do acerto: os marcados com ele (confirmado/recebido) ou, antes disso, os que o fechamento considerou.
async function eventos(a) {
    const marcados = ['confirmado', 'recebido'].includes(a.status);
    const { rows } = await db.query(
        `SELECT e.id, e.tipo, e.quantidade, e.preco_referencia::float8 AS preco_referencia, e.valor_repasse::float8 AS valor_repasse,
                e.preco_praticado::float8 AS preco_praticado, e.valor_devido::float8 AS valor_devido, e.venda_id, e.criado_em, p.nome
         FROM consignacao_eventos e
         JOIN produtos p ON p.id = e.produto_consignatario_id AND p.empresa_id = e.empresa_consignataria_id
         WHERE ${marcados
        ? 'e.empresa_id = $1 AND e.acerto_id = $2'
        : `${ABERTOS} AND e.id <= $4`}
         ORDER BY e.criado_em, e.id`,
        marcados ? [a.empresa_id, a.id] : [a.empresa_id, a.vinculo_id, dataDoBanco(a.data_corte), a.ultimo_evento_id]
    );
    return rows;
}

async function listar({ empresa_id, vinculo_id, status, limit, offset }) {
    const where = `${PARTE} AND ($2::int IS NULL OR a.vinculo_id = $2) AND ($3::text IS NULL OR a.status = $3)`;
    const params = [empresa_id, vinculo_id ?? null, status ?? null];
    const { rows: [{ total }] } = await db.query(`SELECT COUNT(*)::int AS total FROM acertos_consignacao a WHERE ${where}`, params);
    const { rows } = await db.query(
        `${SELECT_ACERTO} WHERE ${where}
         ORDER BY CASE a.status WHEN 'pendente' THEN 0 WHEN 'contestado' THEN 1 WHEN 'confirmado' THEN 2 ELSE 3 END, a.id DESC
         LIMIT $4 OFFSET $5`,
        [...params, limit, offset]
    );
    return { items: rows, total: Number(total) };
}

async function donaParaConsignataria(empresa_id, id) {
    const { rows } = await db.query('SELECT empresa_id FROM acertos_consignacao WHERE id = $1 AND empresa_consignataria_id = $2', [id, empresa_id]);
    return rows[0] ? rows[0].empresa_id : null;
}

function exigirStatus(a, permitidos, verbo) {
    if (!a) throw new AppError('Acerto não encontrado', 404);
    if (!permitidos.includes(a.status)) throw new AppError(`Acerto ${a.status} não pode ser ${verbo}`, 409);
}

async function resolver(client, a, { status, usuario_id, empresa_id, motivo, conta_pagar_id }) {
    await client.query(
        `UPDATE acertos_consignacao
         SET status = $3, resolvido_por = $4, resolvido_por_empresa_id = $5, resolvido_em = NOW(), motivo = COALESCE($6, motivo),
             conta_pagar_id = COALESCE($7, conta_pagar_id)
         WHERE id = $1 AND empresa_id = $2`,
        [a.id, a.empresa_id, status, usuario_id, empresa_id, motivo ?? null, conta_pagar_id ?? null]
    );
}

// Consignatária confirma: confere que o período não mudou desde o fechamento, marca os eventos e cria a conta a pagar dela.
async function confirmar({ empresa_id, id, usuario_id }) {
    const dona = await donaParaConsignataria(empresa_id, id);
    if (!dona) throw new AppError('Acerto não encontrado', 404);

    return executarComLock('acertos_consignacao', { coluna: 'id', valor: id }, dona, null, async (a, client) => {
        exigirStatus(a, ['pendente'], 'confirmado');

        const agora = await somaAbertos(client, {
            empresa_id: dona, vinculo_id: a.vinculo_id, data_corte: dataDoBanco(a.data_corte), ultimo_evento_id: a.ultimo_evento_id, travar: true
        });
        if (agora.quantidade !== a.quantidade_eventos || Math.round(agora.total * 100) !== Math.round(Number(a.total) * 100)) {
            throw new AppError('Os valores deste acerto mudaram desde o fechamento. Peça ao parceiro para fechar o acerto de novo.', 409);
        }

        await client.query('UPDATE consignacao_eventos SET acerto_id = $1 WHERE empresa_id = $2 AND id = ANY($3::int[])', [a.id, dona, agora.ids]);

        const { rows: [consignante] } = await client.query('SELECT nome FROM empresas WHERE id = $1', [dona]);
        const conta = await contasPagarRepository.criar({
            descricao: `Acerto de consignação #${a.id} (${consignante.nome})`.slice(0, 255),
            fornecedor: consignante.nome.slice(0, 255),
            valor: Number(a.total),
            data_vencimento: dataDoBanco(a.data_vencimento),
            categoria: 'Consignação',
            observacao: a.observacao,
            usuario_id,
            empresa_id
        }, client);

        await resolver(client, a, { status: 'confirmado', usuario_id, empresa_id, conta_pagar_id: conta.id });
    });
}

async function contestar({ empresa_id, id, usuario_id, motivo }) {
    const dona = await donaParaConsignataria(empresa_id, id);
    if (!dona) throw new AppError('Acerto não encontrado', 404);

    return executarComLock('acertos_consignacao', { coluna: 'id', valor: id }, dona, null, async (a, client) => {
        exigirStatus(a, ['pendente'], 'contestado');
        await resolver(client, a, { status: 'contestado', usuario_id, empresa_id, motivo });
    });
}

async function cancelar({ empresa_id, id, usuario_id, motivo }) {
    return executarComLock('acertos_consignacao', { coluna: 'id', valor: id }, empresa_id, null, async (a, client) => {
        exigirStatus(a, ['pendente', 'contestado'], 'cancelado');
        await resolver(client, a, { status: 'cancelado', usuario_id, empresa_id, motivo });
    });
}

async function receber({ empresa_id, id, usuario_id, data_recebimento }) {
    return executarComLock('acertos_consignacao', { coluna: 'id', valor: id }, empresa_id, null, async (a, client) => {
        exigirStatus(a, ['confirmado'], 'marcado como recebido');
        await client.query(
            `UPDATE acertos_consignacao SET status = 'recebido', data_recebimento = $3, recebido_por = $4, recebido_em = NOW()
             WHERE id = $1 AND empresa_id = $2`,
            [a.id, empresa_id, data_recebimento, usuario_id]
        );
    });
}

async function compartilhaPreco(empresa_id, vinculo_id) {
    const { rows } = await db.query('SELECT compartilha_preco_venda FROM vinculos_consignacao WHERE id = $1 AND empresa_id = $2', [vinculo_id, empresa_id]);
    return { compartilha: Boolean(rows[0]?.compartilha_preco_venda) };
}

module.exports = { fechar, obter, eventos, listar, confirmar, contestar, cancelar, receber, compartilhaPreco };
