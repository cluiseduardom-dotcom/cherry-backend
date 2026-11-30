// Integração de verdade (Postgres): GET /estoque/entradas diz quais produtos deram entrada (período, origem, fornecedor),
// ignora compra cancelada e transferência, respeita empresa e permissão. Empresas e usuários temporários, removidos no fim.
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
const SENHA_HASH = bcrypt.hashSync(crypto.randomBytes(10).toString('hex'), 4);

const A = {};
const B = {};

async function criarEmpresa(alvo, rotulo) {
    const { rows } = await db.query(`INSERT INTO empresas (nome, status) VALUES ($1, 'ativa') RETURNING id`, [`Teste EstoqueEntradas ${rotulo} ${sufixo}`]);
    alvo.empresaId = registro.registrar(rows[0].id);
}

async function criarUsuario(alvo, papel) {
    const { rows } = await db.query(
        `INSERT INTO usuarios (empresa_id, nome, email, senha, papel) VALUES ($1, $2, $3, $4, $5) RETURNING id, token_version`,
        [alvo.empresaId, `${papel} ${sufixo}`, `${papel}-${alvo.empresaId}-${sufixo}@teste.invalid`, SENHA_HASH, papel]
    );
    return { id: rows[0].id, tv: rows[0].token_version, papel };
}

const chamar = (alvo, usuario, metodo, url, corpo) =>
    request(app)[metodo](url)
        .set('Authorization', `Bearer ${makeToken({ id: usuario.id, role: usuario.papel, empresa_id: alvo.empresaId, tv: usuario.tv })}`)
        .send(corpo);

const novoProduto = async (alvo) => {
    const res = await chamar(alvo, alvo.admin, 'post', '/produtos', { nome: `Prod ${crypto.randomBytes(3).toString('hex')}`, preco_venda: 100, custo: 10 });
    expect(res.status).toBe(201);
    return res.body.data.id;
};

const comprar = async (alvo, fornecedorId, produtoId) => {
    const res = await chamar(alvo, alvo.admin, 'post', '/compras', {
        fornecedor_id: fornecedorId, data_compra: '2026-11-27', forma_pagamento: 'a_vista',
        itens: [{ produto_id: produtoId, quantidade: 3, custo_unitario: 10 }]
    });
    expect(res.status).toBe(201);
    return res.body.data;
};

const entradas = async (alvo, usuario, query = '') => chamar(alvo, usuario, 'get', `/estoque/entradas${query}`);
const ids = (res) => res.body.data.items.map((i) => i.produto_id).sort((a, b) => a - b);

beforeAll(async () => {
    await criarEmpresa(A, 'A');
    await criarEmpresa(B, 'B');
    A.admin = await criarUsuario(A, 'admin');
    A.estoquista = await criarUsuario(A, 'estoquista');
    A.vendedor = await criarUsuario(A, 'vendedor');
    B.admin = await criarUsuario(B, 'admin');

    A.f1 = (await db.query(`INSERT INTO fornecedores (empresa_id, nome) VALUES ($1, 'Brazzan') RETURNING id`, [A.empresaId])).rows[0].id;
    A.f2 = (await db.query(`INSERT INTO fornecedores (empresa_id, nome) VALUES ($1, 'Outro') RETURNING id`, [A.empresaId])).rows[0].id;

    A.p1 = await novoProduto(A); // compra do fornecedor 1
    A.p2 = await novoProduto(A); // compra do fornecedor 2
    A.p3 = await novoProduto(A); // estoque inicial
    A.p4 = await novoProduto(A); // nunca teve entrada
    A.p5 = await novoProduto(A); // compra cancelada
    A.p6 = await novoProduto(A); // só recebe transferência/saída: nunca "entrada de mercadoria"

    await comprar(A, A.f1, A.p1);
    await comprar(A, A.f2, A.p2);
    const ini = await chamar(A, A.admin, 'post', `/produtos/${A.p3}/movimentacoes`, { tipo: 'entrada', quantidade: 7, motivo_codigo: 'estoque_inicial', observacao: 'Saldo de abertura' });
    expect(ini.status).toBe(201);

    const compraCancelada = await comprar(A, A.f1, A.p5);
    const cancelar = await chamar(A, A.admin, 'patch', `/compras/${compraCancelada.id}/cancelar`);
    expect(cancelar.status).toBe(200);

    // movimentação "entrada" sem origem classificada (legado/transferência): não conta
    const { rows: [{ local_id: localId }] } = await db.query(
        'SELECT local_id FROM movimentacoes_estoque WHERE produto_id = $1 AND empresa_id = $2 LIMIT 1', [A.p1, A.empresaId]
    );
    await db.query(
        `INSERT INTO movimentacoes_estoque (produto_id, tipo, quantidade, estoque_resultante, saldo_local_resultante, motivo, usuario_id, empresa_id, local_id, origem)
         VALUES ($1, 'entrada', 1, 1, 1, 'Transferência', $2, $3, $4, NULL)`,
        [A.p6, A.admin.id, A.empresaId, localId]
    );
});

afterAll(async () => {
    try {
        await registro.limpar();
    } finally {
        await db.end();
    }
});

describe('GET /estoque/entradas', () => {
    test('sem filtro: só produtos que receberam mercadoria; sem compra cancelada nem movimentação sem origem', async () => {
        const res = await entradas(A, A.admin);

        expect(res.status).toBe(200);
        expect(ids(res)).toEqual([A.p1, A.p2, A.p3].sort((a, b) => a - b));
        expect(res.body.data.total).toBe(3);
    });

    test('traz última entrada, quantidade, origens e fornecedores de cada produto', async () => {
        const res = await entradas(A, A.admin);
        const p1 = res.body.data.items.find((i) => i.produto_id === A.p1);
        const p3 = res.body.data.items.find((i) => i.produto_id === A.p3);

        expect(p1).toEqual(expect.objectContaining({ quantidade_entrada: 3, origens: ['compra'], fornecedor_ids: [A.f1] }));
        expect(p1.ultima_entrada).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(p3).toEqual(expect.objectContaining({ quantidade_entrada: 7, origens: ['estoque_inicial'], fornecedor_ids: [] }));
    });

    test('filtra por origem', async () => {
        expect(ids(await entradas(A, A.admin, '?origem=compra'))).toEqual([A.p1, A.p2].sort((a, b) => a - b));
        expect(ids(await entradas(A, A.admin, '?origem=estoque_inicial'))).toEqual([A.p3]);
        expect(ids(await entradas(A, A.admin, '?origem=recebimento'))).toEqual([]);
    });

    test('filtra por fornecedor (só alcança entradas por compra)', async () => {
        expect(ids(await entradas(A, A.admin, `?fornecedor_id=${A.f1}`))).toEqual([A.p1]);
        expect(ids(await entradas(A, A.admin, `?fornecedor_id=${A.f2}`))).toEqual([A.p2]);
    });

    test('filtra por período (dia de São Paulo, inclusivo)', async () => {
        expect(ids(await entradas(A, A.admin, '?data_de=2000-01-01&data_ate=2999-12-31'))).toHaveLength(3);
        expect(ids(await entradas(A, A.admin, '?data_de=2999-01-01'))).toEqual([]);
        expect(ids(await entradas(A, A.admin, '?data_ate=2000-01-01'))).toEqual([]);
    });

    test('combina filtros (origem + fornecedor + período)', async () => {
        expect(ids(await entradas(A, A.admin, `?origem=compra&fornecedor_id=${A.f2}&data_de=2000-01-01`))).toEqual([A.p2]);
        expect(ids(await entradas(A, A.admin, `?origem=estoque_inicial&fornecedor_id=${A.f2}`))).toEqual([]);
    });

    test('isola por empresa: outra empresa não vê produtos da primeira e fornecedor alheio não casa', async () => {
        expect(ids(await entradas(B, B.admin))).toEqual([]);
        expect(ids(await entradas(B, B.admin, `?fornecedor_id=${A.f1}`))).toEqual([]);
    });

    test('estoquista acessa; vendedor recebe 403', async () => {
        expect((await entradas(A, A.estoquista)).status).toBe(200);
        expect((await entradas(A, A.vendedor)).status).toBe(403);
    });

    test.each([
        ['?origem=venda'],
        ['?data_de=2026-12-01&data_ate=2026-11-01'],
        ['?fornecedor_id=abc'],
        ['?data_de=30/11/2026']
    ])('parâmetro inválido %s devolve 400', async (query) => {
        expect((await entradas(A, A.admin, query)).status).toBe(400);
    });
});
