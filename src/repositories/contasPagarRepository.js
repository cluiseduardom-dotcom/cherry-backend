const db = require('../config/db');
const AppError = require('../errors/AppError');
const { executarComLock, transicionarStatus } = require('./shared/transacoes');
const { SQL_HOJE_SP } = require('../utils/dataSaoPaulo');

async function listarPaginado({ limit, offset, status, vencimentoDe, vencimentoAte, empresa_id }) {
    const condicoes = ['empresa_id = $1'];
    const valores = [empresa_id];

    if (status !== undefined) {
        valores.push(status);
        condicoes.push(`status = $${valores.length}`);
    }

    if (vencimentoDe !== undefined) {
        valores.push(vencimentoDe);
        condicoes.push(`data_vencimento >= $${valores.length}`);
    }

    if (vencimentoAte !== undefined) {
        valores.push(vencimentoAte);
        condicoes.push(`data_vencimento <= $${valores.length}`);
    }

    const where = `WHERE ${condicoes.join(' AND ')}`;

    const valoresListagem = [...valores, limit, offset];
    const { rows } = await db.query(
        `SELECT * FROM contas_pagar
         ${where}
         ORDER BY data_vencimento ASC, id ASC
         LIMIT $${valoresListagem.length - 1} OFFSET $${valoresListagem.length}`,
        valoresListagem
    );

    const { rows: countRows } = await db.query(
        `SELECT COUNT(*) FROM contas_pagar ${where}`,
        valores
    );

    return { items: rows, total: Number(countRows[0].count) };
}

async function buscarPorRecebimentoId(recebimento_id, empresa_id, clienteExterno) {
    const client = clienteExterno || db;
    const { rows } = await client.query(
        'SELECT * FROM contas_pagar WHERE recebimento_id = $1 AND empresa_id = $2',
        [recebimento_id, empresa_id]
    );
    return rows[0] || null;
}

async function buscarPorId(id, empresa_id) {
    const { rows } = await db.query(
        'SELECT * FROM contas_pagar WHERE id = $1 AND empresa_id = $2',
        [id, empresa_id]
    );
    return rows.length ? rows[0] : null;
}

// clienteExterno permite participar da transação de comprasRepository.criar
// (compra + itens + movimentação de estoque + conta a pagar viram uma única
// transação), no mesmo espírito de contasReceberRepository.criar. Sem
// clienteExterno, roda como statement avulso (comportamento original).
async function criar({ descricao, fornecedor, valor, data_vencimento, categoria, observacao, usuario_id, empresa_id, compra_id, recebimento_id, parcela_numero, parcela_total }, clienteExterno) {
    const client = clienteExterno || db;

    const { rows } = await client.query(
        `INSERT INTO contas_pagar (descricao, fornecedor, valor, data_vencimento, categoria, observacao, usuario_id, empresa_id, compra_id, recebimento_id, parcela_numero, parcela_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
            descricao,
            fornecedor ?? null,
            valor,
            data_vencimento,
            categoria ?? null,
            observacao ?? null,
            usuario_id,
            empresa_id,
            compra_id ?? null,
            recebimento_id ?? null,
            parcela_numero ?? 1,
            parcela_total ?? 1
        ]
    );

    return rows[0];
}

// Lock de linha (FOR UPDATE) via executarComLock, mesmo motivo do lock em
// marcarComoPaga/cancelar: impede que um PUT concorrente com um PATCH
// /:id/pagar (ou /cancelar) passem ambos pela checagem de status antes de
// qualquer um gravar. Não usa transicionarStatus porque o SET é dinâmico
// (monta a partir dos campos informados), não uma string fixa.
// Conta a pagar nascida de um acerto de consignação (consignatária). O valor é o do acerto confirmado: não se edita
// nem se cancela por aqui; só se paga.
async function ehDeAcertoConsignacao(id, empresa_id) {
    const { rows } = await db.query(
        'SELECT 1 FROM acertos_consignacao WHERE conta_pagar_id = $1 AND empresa_consignataria_id = $2 LIMIT 1',
        [id, empresa_id]
    );
    return rows.length > 0;
}

async function atualizar(id, dados, empresa_id) {
    const campos = ['descricao', 'fornecedor', 'valor', 'data_vencimento', 'categoria', 'observacao'];

    return executarComLock('contas_pagar', { coluna: 'id', valor: id }, empresa_id, undefined, async (conta, client) => {
        if (!conta) {
            throw new AppError('Conta a pagar não encontrada', 404);
        }

        if (conta.status !== 'pendente') {
            throw new AppError('Contas pagas ou canceladas não podem ser editadas', 409);
        }

        const sets = ['atualizado_em = NOW()'];
        const valores = [];
        let i = 1;

        for (const campo of campos) {
            if (dados[campo] !== undefined) {
                sets.push(`${campo} = $${i}`);
                valores.push(dados[campo]);
                i++;
            }
        }

        valores.push(id, empresa_id);

        const { rows } = await client.query(
            `UPDATE contas_pagar SET ${sets.join(', ')} WHERE id = $${i} AND empresa_id = $${i + 1} RETURNING *`,
            valores
        );

        return rows[0];
    });
}

async function marcarComoPaga(id, empresa_id) {
    return transicionarStatus('contas_pagar', id, empresa_id, {
        statusEsperado: 'pendente',
        mensagemNaoEncontrado: 'Conta a pagar não encontrada',
        mensagemStatusInvalido: 'Somente contas pendentes podem ser marcadas como pagas',
        sets: `status = 'pago', data_pagamento = ${SQL_HOJE_SP}`
    });
}

async function cancelar(id, empresa_id) {
    return transicionarStatus('contas_pagar', id, empresa_id, {
        statusEsperado: 'pendente',
        mensagemNaoEncontrado: 'Conta a pagar não encontrada',
        mensagemStatusInvalido: 'Somente contas pendentes podem ser canceladas',
        sets: `status = 'cancelado'`
    });
}

// Cancela as contas a pagar vinculadas a uma compra (1 conta, ou entrada +
// parcelas), só as que ainda estiverem pendentes. Se QUALQUER uma já foi paga,
// o dinheiro já saiu: bloqueia o cancelamento da COMPRA inteira (409) sem
// cancelar nenhuma, mesmo padrão de contasReceberRepository.
// cancelarPorVendaId bloqueando o cancelamento da venda quando a conta a
// receber já foi recebida. Se a compra foi à vista e nunca gerou conta, é um
// no-op silencioso. clienteExterno participa da transação de
// comprasRepository.cancelar, mesmo padrão de criar().
async function cancelarPorCompraId(compra_id, empresa_id, clienteExterno) {
    const client = clienteExterno || await db.connect();
    const gerenciaTransacao = !clienteExterno;

    try {
        if (gerenciaTransacao) await client.query('BEGIN');

        const { rows } = await client.query(
            'SELECT * FROM contas_pagar WHERE compra_id = $1 AND empresa_id = $2 FOR UPDATE',
            [compra_id, empresa_id]
        );

        if (rows.some((conta) => conta.status === 'pago')) {
            throw new AppError('Compra com conta a pagar já paga não pode ser cancelada', 409);
        }

        // Devolve todas as contas da compra, já com o status final (vazio: compra à vista, nunca gerou conta).
        const resultado = [];

        for (const conta of rows) {
            if (conta.status === 'pendente') {
                const { rows: atualizadaRows } = await client.query(
                    `UPDATE contas_pagar SET status = 'cancelado', atualizado_em = NOW() WHERE id = $1 AND empresa_id = $2 RETURNING *`,
                    [conta.id, empresa_id]
                );
                resultado.push(atualizadaRows[0]);
            } else {
                resultado.push(conta);
            }
        }

        if (gerenciaTransacao) await client.query('COMMIT');

        return resultado;

    } catch (error) {
        if (gerenciaTransacao) await client.query('ROLLBACK');
        throw error;
    } finally {
        if (gerenciaTransacao) client.release();
    }
}

module.exports = {
    ehDeAcertoConsignacao,
    listarPaginado,
    buscarPorId,
    buscarPorRecebimentoId,
    criar,
    atualizar,
    marcarComoPaga,
    cancelar,
    cancelarPorCompraId
};
