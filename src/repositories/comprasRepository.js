const db = require('../config/db');
const estoqueRepository = require('./estoqueRepository');
const contasPagarRepository = require('./contasPagarRepository');
const AppError = require('../errors/AppError');
const { MAX_DIAS_PRAZO, MAX_MESES_PRAZO_COMPRA, MAX_PARCELAS_COMPRA } = require('../constants/limites');
const { inteiroNoIntervalo } = require('../utils/numeros');
const { planejarContasPagar } = require('../utils/parcelasCompra');

// Uma única transação cobre a compra inteira: fornecedor_id e cada
// produto_id são validados contra a empresa do usuário autenticado, a
// entrada de estoque de cada item reaproveita estoqueRepository.
// criarMovimentacao (mesma função usada em vendas/cancelamento) e, se
// forma_pagamento = 'prazo', a conta a pagar nasce na mesma transação via
// contasPagarRepository.criar(clienteExterno) — mesmo padrão de
// vendasRepository.criar gerando contas_receber. Qualquer falha em qualquer
// parte reverte a compra inteira.
async function criar({ fornecedor_id, data_compra, nota_fiscal, forma_pagamento, dias_prazo, meses_prazo, entrada, parcelas, usuario_id, empresa_id, itens }) {
    if (dias_prazo != null) {
        inteiroNoIntervalo(dias_prazo, { min: 1, max: MAX_DIAS_PRAZO }, `Prazo em dias deve estar entre 1 e ${MAX_DIAS_PRAZO}`);
    }

    if (meses_prazo != null) {
        inteiroNoIntervalo(meses_prazo, { min: 1, max: MAX_MESES_PRAZO_COMPRA }, `Prazo em meses deve estar entre 1 e ${MAX_MESES_PRAZO_COMPRA}`);
    }

    if (dias_prazo != null && meses_prazo != null) {
        throw new AppError('Informe o prazo em dias ou em meses, não nos dois', 400);
    }

    if (parcelas != null) {
        inteiroNoIntervalo(parcelas, { min: 1, max: MAX_PARCELAS_COMPRA }, `Número de parcelas deve estar entre 1 e ${MAX_PARCELAS_COMPRA}`);
    }

    if ((parcelas != null || entrada != null) && forma_pagamento !== 'prazo') {
        throw new AppError('Parcelas e entrada só se aplicam a compras a prazo', 400);
    }

    const client = await db.connect();

    try {
        await client.query('BEGIN');

        const { rows: fornecedorRows } = await client.query(
            'SELECT id, nome FROM fornecedores WHERE id = $1 AND empresa_id = $2',
            [fornecedor_id, empresa_id]
        );

        if (!fornecedorRows.length) {
            throw new AppError('Fornecedor não encontrado', 404);
        }

        const fornecedor = fornecedorRows[0];

        const compraResult = await client.query(
            `INSERT INTO compras (empresa_id, fornecedor_id, data_compra, nota_fiscal, forma_pagamento, dias_prazo, meses_prazo, status, valor_total)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'recebido', 0)
             RETURNING *`,
            [empresa_id, fornecedor_id, data_compra, nota_fiscal ?? null, forma_pagamento ?? 'a_vista', dias_prazo ?? null, meses_prazo ?? null]
        );

        const compra = compraResult.rows[0];

        let valorTotal = 0;
        const itensProcessados = [];

        for (const item of itens) {
            const { rows: produtoRows } = await client.query(
                'SELECT id, ativo FROM produtos WHERE id = $1 AND empresa_id = $2',
                [item.produto_id, empresa_id]
            );

            if (!produtoRows.length) {
                throw new AppError('Produto não encontrado', 404);
            }

            if (!produtoRows[0].ativo) {
                throw new AppError('Produto inativo não pode receber movimentações de estoque', 400);
            }

            const resultado = await estoqueRepository.criarMovimentacao(
                {
                    produto_id: item.produto_id,
                    tipo: 'entrada',
                    quantidade: item.quantidade,
                    motivo: `Compra #${compra.id}`,
                    origem: 'compra',
                    usuario_id,
                    empresa_id,
                    rastreio: { identificadores: item.identificadores, compra_id: compra.id, referencia: `compra:${compra.id}` }
                },
                client
            );

            if (resultado.erro === 'PRODUTO_NAO_ENCONTRADO') {
                throw new AppError('Produto não encontrado', 404);
            }

            // Liga a movimentação de entrada à compra (compra_id, migration
            // 042) pra cancelar() conseguir localizar depois a movimentação
            // de origem e distingui-la de qualquer movimentação posterior.
            await client.query(
                'UPDATE movimentacoes_estoque SET compra_id = $1 WHERE id = $2 AND empresa_id = $3',
                [compra.id, resultado.movimentacao.id, empresa_id]
            );

            itensProcessados.push({
                produto_id: item.produto_id,
                quantidade: item.quantidade,
                custo_unitario: item.custo_unitario
            });
            valorTotal += item.quantidade * item.custo_unitario;
        }

        valorTotal = Number(valorTotal.toFixed(2));

        await client.query('UPDATE compras SET valor_total = $1 WHERE id = $2 AND empresa_id = $3', [valorTotal, compra.id, empresa_id]);

        const valores = itensProcessados.map((item) => [compra.id, item.produto_id, item.quantidade, item.custo_unitario, empresa_id]);
        const placeholders = valores
            .map((_, i) => {
                const base = i * 5;
                return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
            })
            .join(', ');

        const { rows: itensRows } = await client.query(
            `INSERT INTO itens_compra (compra_id, produto_id, quantidade, custo_unitario, empresa_id)
             VALUES ${placeholders}
             RETURNING *`,
            valores.flat()
        );

        const contasPagar = [];

        if (forma_pagamento === 'prazo') {
            // Uma conta por parcela (e uma para a entrada, se houver): a soma é sempre o valor total da compra.
            const plano = planejarContasPagar({
                compraId: compra.id,
                valorTotal,
                dataCompra: data_compra,
                diasPrazo: dias_prazo,
                mesesPrazo: meses_prazo,
                entrada,
                parcelas
            });

            for (const conta of plano) {
                contasPagar.push(await contasPagarRepository.criar(
                    {
                        descricao: conta.descricao,
                        fornecedor: fornecedor.nome,
                        valor: conta.valor,
                        data_vencimento: conta.vencimento,
                        usuario_id,
                        empresa_id,
                        compra_id: compra.id,
                        parcela_numero: conta.numero,
                        parcela_total: conta.total
                    },
                    client
                ));
            }
        }

        await client.query('COMMIT');

        // conta_pagar (singular) fica por compatibilidade: é a primeira conta gerada (a única, em compra sem parcelamento).
        return { ...compra, valor_total: valorTotal, itens: itensRows, conta_pagar: contasPagar[0] ?? null, contas_pagar: contasPagar };

    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function listarPaginado({ limit, offset, fornecedor_id, dataDe, dataAte, empresa_id }) {
    const condicoes = ['c.empresa_id = $1'];
    const valores = [empresa_id];

    if (fornecedor_id !== undefined) {
        valores.push(fornecedor_id);
        condicoes.push(`c.fornecedor_id = $${valores.length}`);
    }

    if (dataDe !== undefined) {
        valores.push(dataDe);
        condicoes.push(`c.data_compra >= $${valores.length}`);
    }

    if (dataAte !== undefined) {
        valores.push(dataAte);
        condicoes.push(`c.data_compra <= $${valores.length}`);
    }

    const where = `WHERE ${condicoes.join(' AND ')}`;

    const valoresListagem = [...valores, limit, offset];
    const { rows } = await db.query(
        `SELECT c.*, f.nome AS fornecedor_nome
         FROM compras c
         JOIN fornecedores f ON f.id = c.fornecedor_id
         ${where}
         ORDER BY c.data_compra DESC, c.id DESC
         LIMIT $${valoresListagem.length - 1} OFFSET $${valoresListagem.length}`,
        valoresListagem
    );

    const { rows: countRows } = await db.query(
        `SELECT COUNT(*) FROM compras c ${where}`,
        valores
    );

    return { items: rows, total: Number(countRows[0].count) };
}

async function buscarPorId(id, empresa_id) {
    const { rows } = await db.query(
        `SELECT c.*, f.nome AS fornecedor_nome
         FROM compras c
         JOIN fornecedores f ON f.id = c.fornecedor_id
         WHERE c.id = $1 AND c.empresa_id = $2`,
        [id, empresa_id]
    );

    if (!rows.length) return null;

    const compra = rows[0];

    const { rows: itensRows } = await db.query(
        'SELECT id, produto_id, quantidade, custo_unitario FROM itens_compra WHERE compra_id = $1 AND empresa_id = $2 ORDER BY id',
        [id, empresa_id]
    );

    const { rows: contasRows } = await db.query(
        `SELECT id, descricao, valor, data_vencimento, status, parcela_numero, parcela_total
         FROM contas_pagar
         WHERE compra_id = $1 AND empresa_id = $2
         ORDER BY parcela_numero, id`,
        [id, empresa_id]
    );

    return { ...compra, itens: itensRows, contas_pagar: contasRows };
}

// Estorna o estoque de cada item (saída compensatória, motivo
// 'cancelamento_compra') e cancela a conta a pagar vinculada, na mesma
// transação — mesmo padrão de vendasRepository.cancelar. A checagem de
// contasPagarRepository.cancelarPorCompraId roda antes de tocar em estoque:
// se a conta já foi paga, bloqueia com 409 e nada é alterado. Diferente do
// cancelamento de venda (que sempre pode dar entrada de volta), o estorno
// aqui é uma SAÍDA de estoque — se o produto já foi revendido e não há
// unidades suficientes pra estornar, estoqueRepository.criarMovimentacao
// bloqueia com o mesmo 409 de qualquer saída que zeraria negativo.
async function cancelar(id, usuario_id, empresa_id) {
    const client = await db.connect();

    try {
        await client.query('BEGIN');

        const { rows: compraRows } = await client.query(
            'SELECT * FROM compras WHERE id = $1 AND empresa_id = $2 FOR UPDATE',
            [id, empresa_id]
        );

        if (!compraRows.length) {
            throw new AppError('Compra não encontrada', 404);
        }

        if (compraRows[0].status !== 'recebido') {
            throw new AppError('Somente compras recebidas podem ser canceladas', 409);
        }

        await contasPagarRepository.cancelarPorCompraId(id, empresa_id, client);

        // Bloqueia o cancelamento se, pra qualquer produto desta compra,
        // existir uma movimentação de estoque POSTERIOR à movimentação de
        // entrada gerada pela própria compra (venda, nova entrada, ajuste,
        // perda, transferência etc. — qualquer tipo, não só saída). Usa
        // MAX(id) por produto (não a movimentação individual) pra não se
        // auto-bloquear quando a própria compra tem mais de um item do
        // mesmo produto; `id` (não `criado_em`) evita empate de timestamp.
        // Roda antes de tocar em estoque, dentro da mesma transação —
        // issue #79.
        const { rows: movimentacoesPosterioresRows } = await client.query(
            `SELECT 1
             FROM (
                 SELECT produto_id, MAX(id) AS ultima_id
                 FROM movimentacoes_estoque
                 WHERE compra_id = $1 AND empresa_id = $2
                 GROUP BY produto_id
             ) origem
             JOIN movimentacoes_estoque posterior
               ON posterior.produto_id = origem.produto_id
              AND posterior.empresa_id = $2
              AND posterior.id > origem.ultima_id
             LIMIT 1`,
            [id, empresa_id]
        );

        if (movimentacoesPosterioresRows.length) {
            throw new AppError(
                'Não é possível cancelar esta compra porque o estoque dos produtos já sofreu movimentações posteriores ao recebimento. Para preservar a rastreabilidade, utilize a operação de devolução ou ajuste apropriada.',
                409
            );
        }

        const { rows: itensRows } = await client.query(
            'SELECT produto_id, quantidade FROM itens_compra WHERE compra_id = $1 AND empresa_id = $2',
            [id, empresa_id]
        );

        for (const item of itensRows) {
            const resultado = await estoqueRepository.criarMovimentacao(
                {
                    produto_id: item.produto_id,
                    tipo: 'saida',
                    quantidade: item.quantidade,
                    motivo: 'cancelamento_compra',
                    origem: 'cancelamento_compra',
                    usuario_id,
                    empresa_id,
                    rastreio: { baixarDaCompraId: id }
                },
                client
            );

            if (resultado.erro === 'ESTOQUE_INSUFICIENTE') {
                throw new AppError('Estoque insuficiente para estornar esta compra', 409);
            }
        }

        const { rows: atualizadaRows } = await client.query(
            `UPDATE compras SET status = 'cancelado', atualizado_em = NOW() WHERE id = $1 AND empresa_id = $2 RETURNING *`,
            [id, empresa_id]
        );

        await client.query('COMMIT');

        return atualizadaRows[0];

    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

module.exports = {
    criar,
    listarPaginado,
    buscarPorId,
    cancelar
};
