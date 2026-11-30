// Integração de verdade (Postgres): compra a prazo em entrada + parcelas gera uma conta a pagar por parcela, a soma fecha no
// total, o cancelamento trata todas e uma parcela paga bloqueia o cancelamento da compra. Empresa e usuário temporários.
jest.unmock('../../src/repositories/sessaoRepository');

const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const request = require('supertest');
const db = require('../../src/config/db');
const app = require('../../src/app');
const { makeToken } = require('../helpers/token');
const { criarRegistroDeEmpresas } = require('../helpers/limpezaEmpresasTeste');

const registro = criarRegistroDeEmpresas(db);
const sufixo = crypto.randomBytes(4).toString('hex');
const E = {};

const chamar = (metodo, url, corpo) =>
    request(app)[metodo](url)
        .set('Authorization', `Bearer ${makeToken({ id: E.admin.id, role: 'admin', empresa_id: E.empresaId, tv: E.admin.tv })}`)
        .send(corpo);

const novoProduto = async () => {
    const res = await chamar('post', '/produtos', { nome: `Prod ${crypto.randomBytes(3).toString('hex')}`, preco_venda: 100, custo: 10 });
    expect(res.status).toBe(201);
    return res.body.data.id;
};

const comprar = async (extra) => chamar('post', '/compras', {
    fornecedor_id: E.fornecedorId,
    data_compra: '2026-11-27',
    forma_pagamento: 'prazo',
    itens: [{ produto_id: await novoProduto(), quantidade: 5, custo_unitario: 129.43 }], // total 647,15
    ...extra
});

const contasDaCompra = async (compraId) => (await db.query(
    `SELECT id, descricao, valor::float AS valor, to_char(data_vencimento, 'YYYY-MM-DD') AS vencimento, status, parcela_numero, parcela_total
     FROM contas_pagar WHERE compra_id = $1 AND empresa_id = $2 ORDER BY parcela_numero`,
    [compraId, E.empresaId]
)).rows;

beforeAll(async () => {
    const { rows } = await db.query(`INSERT INTO empresas (nome, status) VALUES ($1, 'ativa') RETURNING id`, [`Teste ComprasParcelas ${sufixo}`]);
    E.empresaId = registro.registrar(rows[0].id);
    const senha = bcrypt.hashSync(crypto.randomBytes(10).toString('hex'), 4);
    const usuario = await db.query(
        `INSERT INTO usuarios (empresa_id, nome, email, senha, papel) VALUES ($1, $2, $3, $4, 'admin') RETURNING id, token_version`,
        [E.empresaId, `admin ${sufixo}`, `admin-${E.empresaId}-${sufixo}@teste.invalid`, senha]
    );
    E.admin = { id: usuario.rows[0].id, tv: usuario.rows[0].token_version };
    E.fornecedorId = (await db.query(`INSERT INTO fornecedores (empresa_id, nome) VALUES ($1, 'Brazzan') RETURNING id`, [E.empresaId])).rows[0].id;
});

afterAll(async () => {
    try {
        await registro.limpar();
    } finally {
        await db.end();
    }
});

describe('compra a prazo sem parcelamento (comportamento de sempre)', () => {
    test('gera 1 conta "parcela 1 de 1" com o valor total e o vencimento = data + prazo', async () => {
        const res = await comprar({ dias_prazo: 30 });
        expect(res.status).toBe(201);

        const contas = await contasDaCompra(res.body.data.id);
        expect(contas).toEqual([expect.objectContaining({
            descricao: `Compra #${res.body.data.id}`, valor: 647.15, vencimento: '2026-12-27', status: 'pendente', parcela_numero: 1, parcela_total: 1
        })]);
        expect(res.body.data.conta_pagar.id).toBe(contas[0].id);
    });
});

describe('compra a prazo em entrada + parcelas', () => {
    test('2 parcelas iguais a cada 30 dias: vencem em 30 e 60 dias e a soma fecha no total', async () => {
        const res = await comprar({ dias_prazo: 30, parcelas: 2 });
        expect(res.status).toBe(201);
        expect(res.body.data.contas_pagar).toHaveLength(2);

        const contas = await contasDaCompra(res.body.data.id);
        expect(contas.map((c) => [c.parcela_numero, c.parcela_total, c.valor, c.vencimento])).toEqual([
            [1, 2, 323.57, '2026-12-27'],
            [2, 2, 323.58, '2027-01-26']
        ]);
        expect(Math.round(contas.reduce((a, c) => a + c.valor * 100, 0))).toBe(64715);
    });

    test('entrada + 2 parcelas: a entrada vence na data da compra e o saldo é dividido', async () => {
        const res = await comprar({ dias_prazo: 30, parcelas: 2, entrada: 200 });
        expect(res.status).toBe(201);

        const contas = await contasDaCompra(res.body.data.id);
        expect(contas.map((c) => [c.parcela_numero, c.parcela_total, c.valor, c.vencimento])).toEqual([
            [0, 2, 200, '2026-11-27'],
            [1, 2, 223.57, '2026-12-27'],
            [2, 2, 223.58, '2027-01-26']
        ]);

        const detalhe = await chamar('get', `/compras/${res.body.data.id}`);
        expect(detalhe.status).toBe(200);
        expect(detalhe.body.data.contas_pagar.map((c) => c.parcela_numero)).toEqual([0, 1, 2]);
    });

    test('prazo em meses: parcelas por calendário', async () => {
        const res = await comprar({ data_compra: '2026-11-30', meses_prazo: 1, parcelas: 3 });
        expect(res.status).toBe(201);

        const contas = await contasDaCompra(res.body.data.id);
        expect(contas.map((c) => c.vencimento)).toEqual(['2026-12-30', '2027-01-30', '2027-02-28']);
    });

    test('entrada >= total é recusada e nada é gravado (rollback da compra inteira)', async () => {
        const antes = (await db.query('SELECT COUNT(*)::int AS n FROM compras WHERE empresa_id = $1', [E.empresaId])).rows[0].n;
        const res = await comprar({ dias_prazo: 30, parcelas: 2, entrada: 647.15 });

        expect(res.status).toBe(400);
        const depois = (await db.query('SELECT COUNT(*)::int AS n FROM compras WHERE empresa_id = $1', [E.empresaId])).rows[0].n;
        expect(depois).toBe(antes);
    });

    test('parcelas em compra à vista é recusada (400)', async () => {
        const res = await comprar({ forma_pagamento: 'a_vista', parcelas: 2 });
        expect(res.status).toBe(400);
    });

    test('o banco não admite a mesma parcela duas vezes na mesma compra', async () => {
        const res = await comprar({ dias_prazo: 30, parcelas: 2 });
        const [primeira] = await contasDaCompra(res.body.data.id);

        await expect(db.query(
            `INSERT INTO contas_pagar (descricao, valor, data_vencimento, usuario_id, empresa_id, compra_id, parcela_numero, parcela_total)
             VALUES ('dup', 1, '2026-12-01', $1, $2, $3, $4, 2)`,
            [E.admin.id, E.empresaId, res.body.data.id, primeira.parcela_numero]
        )).rejects.toMatchObject({ code: '23505' });
    });
});

describe('cancelamento de compra parcelada', () => {
    test('cancela todas as contas pendentes junto com a compra', async () => {
        const res = await comprar({ dias_prazo: 30, parcelas: 2, entrada: 100 });
        const cancelar = await chamar('patch', `/compras/${res.body.data.id}/cancelar`);

        expect(cancelar.status).toBe(200);
        expect((await contasDaCompra(res.body.data.id)).map((c) => c.status)).toEqual(['cancelado', 'cancelado', 'cancelado']);
    });

    test('uma parcela paga bloqueia o cancelamento (409) e nenhuma conta é alterada', async () => {
        const res = await comprar({ dias_prazo: 30, parcelas: 2, entrada: 100 });
        const [entrada] = await contasDaCompra(res.body.data.id);
        await db.query(`UPDATE contas_pagar SET status = 'pago' WHERE id = $1 AND empresa_id = $2`, [entrada.id, E.empresaId]);

        const cancelar = await chamar('patch', `/compras/${res.body.data.id}/cancelar`);

        expect(cancelar.status).toBe(409);
        expect((await contasDaCompra(res.body.data.id)).map((c) => c.status)).toEqual(['pago', 'pendente', 'pendente']);
        expect((await db.query('SELECT status FROM compras WHERE id = $1', [res.body.data.id])).rows[0].status).toBe('recebido');
    });
});
