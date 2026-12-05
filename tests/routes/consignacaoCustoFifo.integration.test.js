// Integração de verdade (Postgres da CI/dev): custo do item vendido de peça consignada = repasse FIFO (PR C). C = Cherry
// (consignante), S = salão (consignatária), X = empresa alheia. Remessa 1: 2 a 120 (repasse 102); remessa 2: 2 a 130 (repasse 110,50).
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

const C = { u: {} };
const S = { u: {} };
const X = { u: {} };

const um = async (sql, params) => (await db.query(sql, params)).rows[0];

async function criarEmpresa(alvo, rotulo) {
    alvo.nome = `Teste Audit Consig ${rotulo} ${sufixo}`;
    alvo.empresaId = registro.registrar((await um(`INSERT INTO empresas (nome, status) VALUES ($1, 'ativa') RETURNING id`, [alvo.nome])).id);
    alvo.centralId = (await um(`INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'central', 'Central') RETURNING id`, [alvo.empresaId])).id;
    await db.query(`INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'transito', 'Em trânsito')`, [alvo.empresaId]);
    await db.query(
        `INSERT INTO empresa_planos (empresa_id, plano_id, vigencia_inicio, justificativa, responsavel)
         SELECT $1, id, (NOW() AT TIME ZONE 'America/Sao_Paulo')::date, 'teste', 'teste' FROM planos_comerciais WHERE codigo = 'basico'`,
        [alvo.empresaId]
    );
    await db.query(
        `INSERT INTO empresa_funcionalidades (empresa_id, funcionalidade, ligada, justificativa, responsavel) VALUES ($1, 'consignacao', true, 'teste', 'teste')`,
        [alvo.empresaId]
    );
    alvo.canalId = (await um(`INSERT INTO canais_venda (empresa_id, nome) VALUES ($1, 'loja_fisica') RETURNING id`, [alvo.empresaId])).id;
    alvo.u.admin = (await um(
        `INSERT INTO usuarios (empresa_id, nome, email, senha, papel, ativo) VALUES ($1, $2, $3, $4, 'admin', true) RETURNING id`,
        [alvo.empresaId, `admin ${sufixo}`, `admin-${alvo.empresaId}-${sufixo}@teste.invalid`, SENHA_HASH]
    )).id;
}

const auth = (alvo) => ({ Authorization: `Bearer ${makeToken({ id: alvo.u.admin, role: 'admin', empresa_id: alvo.empresaId, tv: 0 })}` });
const post = (alvo, caminho, corpo) => request(app).post(caminho).set(auth(alvo)).send(corpo ?? {});
const get = (alvo, caminho) => request(app).get(caminho).set(auth(alvo));

async function produtoCherry(nome, custo, preco, saldo) {
    const { id } = await um(
        `INSERT INTO produtos (empresa_id, nome, sku, custo, estoque_atual) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [C.empresaId, `${nome} ${sufixo}`, `CHR-${nome}`, custo, saldo]
    );
    await db.query('INSERT INTO estoque_locais (produto_id, local_id, empresa_id, saldo) VALUES ($1, $2, $3, $4)', [id, C.centralId, C.empresaId, saldo]);
    await db.query(
        `INSERT INTO precos_produto (empresa_id, produto_id, canal_id, preco_venda, markup_percentual, margem_percentual) VALUES ($1, $2, $3, $4, 200, 66.67)`,
        [C.empresaId, id, C.canalId, preco]
    );
    return id;
}

const vender = (produtoId, quantidade, total) =>
    post(S, '/vendas', { itens: [{ produto_id: produtoId, quantidade }], pagamentos: [{ forma_pagamento: 'dinheiro', valor: total }] });

async function remessa(itens) {
    const r = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.centralId, itens });
    expect(r.status).toBe(201);
    const a = await post(S, `/consignacao/remessas/${r.body.data.id}/aceitar`);
    expect(a.status).toBe(200);
    return a.body.data;
}

const saldo = async (alvo, produtoId, localId) =>
    (await db.query('SELECT saldo FROM estoque_locais WHERE empresa_id = $1 AND produto_id = $2 AND local_id = $3', [alvo.empresaId, produtoId, localId])).rows[0]?.saldo ?? 0;

const baixadas = async () =>
    (await um('SELECT SUM(quantidade_baixada)::int AS b FROM remessa_consignacao_itens WHERE empresa_id = $1 AND produto_id = $2', [C.empresaId, C.brinco])).b;

const devolver = (itens, extra = {}) => post(S, `/consignacao/vinculos/${C.vinculoId}/devolucoes`, { itens, ...extra });

beforeAll(async () => {
    await criarEmpresa(S, 'Salao');
    await criarEmpresa(C, 'Cherry');
    await criarEmpresa(X, 'Alheia');

    C.brinco = await produtoCherry('Brinco', 40, 120, 10);
    C.colar = await produtoCherry('Colar', 66.67, 200, 100);

    const convite = await post(C, '/consignacao/vinculos', { comissao_pct: 15 });
    await post(S, '/consignacao/convites/aceitar', { codigo: convite.body.data.codigo });
    C.vinculoId = convite.body.data.vinculo.id;

    C.consignadoId = (await um('SELECT local_id FROM vinculos_consignacao WHERE id = $1', [C.vinculoId])).local_id;

    // Duas remessas do brinco (2 a 120 e 2 a 130) e um colar; o salão vende 1 brinco (sai da 1ª remessa).
    S.brinco = (await remessa([{ produto_id: C.brinco, quantidade: 2 }, { produto_id: C.colar, quantidade: 1 }])).itens.find((i) => i.nome.startsWith('Brinco')).produto_id;
    await remessa([{ produto_id: C.brinco, quantidade: 2, preco_referencia: 130 }]);
    expect((await vender(S.brinco, 1, 120)).status).toBe(201);
});

afterAll(async () => {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL vertumno.limpeza_teste = 'on'`);
        await client.query('DELETE FROM consignacao_eventos WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM devolucao_consignacao_itens WHERE empresa_id = $1', [C.empresaId]);
        await client.query('UPDATE consignacao_eventos SET acerto_id = acerto_id WHERE false');
        await client.query('DELETE FROM consignacao_eventos WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM acertos_consignacao WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM devolucoes_consignacao WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM remessa_consignacao_itens WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM remessas_consignacao WHERE empresa_id = $1', [C.empresaId]);
        const consignados = `SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado'`;
        for (const tabela of ['produtos_codigos', 'precos_produto', 'movimentacoes_estoque', 'estoque_locais', 'itens_venda']) {
            await client.query(`DELETE FROM ${tabela} WHERE empresa_id = $1 AND produto_id IN (${consignados})`, [S.empresaId]);
        }
        await client.query(`DELETE FROM produtos WHERE empresa_id = $1 AND origem = 'consignado'`, [S.empresaId]);
        await client.query('DELETE FROM vinculos_consignacao_eventos WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM vinculos_consignacao WHERE empresa_id = $1', [C.empresaId]);
        await client.query('COMMIT');
    } catch (erro) {
        await client.query('ROLLBACK');
        throw erro;
    } finally {
        client.release();
    }

    try {
        await registro.limpar();
    } finally {
        await db.end();
    }
});





const custoDoItem = async (vendaId) => Number((await um('SELECT custo_unitario FROM itens_venda WHERE venda_id = $1', [vendaId])).custo_unitario);

describe('Consignação: custo do item vendido = repasse FIFO (PR C)', () => {
    test('a venda da 1ª peça custa o repasse da remessa 1 (102), não o da última reposição (110,50)', async () => {
        const produto = (await um(`SELECT id, custo FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`, [S.empresaId, C.brinco]));
        // Produto do salão já aponta para o repasse da reposição (110,50): era isso que ia para o item da venda.
        expect(Number(produto.custo)).toBe(110.5);
        const vendaInicial = (await um('SELECT venda_id FROM itens_venda WHERE empresa_id = $1 AND produto_id = $2 ORDER BY id LIMIT 1', [S.empresaId, produto.id])).venda_id;
        expect(await custoDoItem(vendaInicial)).toBe(102);
    });

    test('venda que atravessa duas remessas custa a média ponderada e bate com os eventos de repasse', async () => {
        const id = (await um(`SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`, [S.empresaId, C.brinco])).id;
        // Restam 1 peça da remessa 1 (102) e 2 da remessa 2 (110,50): vender 2 = 1 × 102 + 1 × 110,50.
        const venda = await vender(id, 2, 240);
        expect(venda.status).toBe(201);
        const custo = await custoDoItem(venda.body.data.id);
        expect(custo).toBe(106.25);

        const { total } = await um(
            `SELECT SUM(quantidade * valor_repasse)::numeric AS total FROM consignacao_eventos WHERE empresa_id = $1 AND venda_id = $2 AND tipo = 'venda'`,
            [C.empresaId, venda.body.data.id]
        );
        expect(Number(total)).toBe(212.5);
        expect(custo * 2).toBe(Number(total));
    });

    test('cancelar a venda estorna o repasse e não mexe no custo congelado do item', async () => {
        const id = (await um(`SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`, [S.empresaId, C.brinco])).id;
        const venda = await vender(id, 1, 120);
        expect(venda.status).toBe(201);
        const custo = await custoDoItem(venda.body.data.id);
        expect(custo).toBe(110.5);
        const cancelada = await request(app).patch(`/vendas/${venda.body.data.id}/cancelar`).set(auth(S)).send({ motivo: 'teste' });
        expect(cancelada.status).toBe(200);
        expect(await custoDoItem(venda.body.data.id)).toBe(110.5);
    });

    test('vendedor continua sem ver custo na venda', async () => {
        const vend = (await um(
            `INSERT INTO usuarios (empresa_id, nome, email, senha, papel, ativo) VALUES ($1, 'vend', $2, $3, 'vendedor', true) RETURNING id`,
            [S.empresaId, `vend-${sufixo}@teste.invalid`, SENHA_HASH]
        )).id;
        const lista = await request(app).get('/vendas').set({ Authorization: `Bearer ${makeToken({ id: vend, role: 'vendedor', empresa_id: S.empresaId, tv: 0 })}` });
        expect(lista.status).toBe(200);
        expect(JSON.stringify(lista.body)).not.toContain('custo');
    });
});
