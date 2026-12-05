// Integração de verdade (Postgres da CI/dev): concorrência entre venda do salão e devolução à consignante. C = Cherry
// (consignante), S = salão (consignatária), X = empresa alheia. Regressão do deadlock do lock FOR UPDATE do vínculo.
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



jest.setTimeout(180000);

describe('Consignação: concorrência venda x devolução (PR A)', () => {
    test('venda e devolução simultâneas da mesma peça não geram deadlock (sem 500) e preservam o saldo', async () => {
        const col = (await um(`SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`, [S.empresaId, C.colar])).id;
        const rodadas = 15;
        const erros500 = [];
        for (let i = 0; i < rodadas; i++) {
            if ((await saldo(S, col, S.centralId)) < 2) await remessa([{ produto_id: C.colar, quantidade: 2 }]);
            const [venda, devolucao] = await Promise.all([vender(col, 1, 200), devolver([{ produto_id: col, quantidade: 1 }])]);
            if (venda.status >= 500 || devolucao.status >= 500) erros500.push([venda.status, devolucao.status]);
            expect([201, 409]).toContain(venda.status);
            expect([201, 409]).toContain(devolucao.status);
            expect(await saldo(S, col, S.centralId)).toBeGreaterThanOrEqual(0);
            const pendentes = (await db.query(`SELECT id FROM devolucoes_consignacao WHERE empresa_id = $1 AND status = 'pendente'`, [C.empresaId])).rows;
            for (const d of pendentes) expect((await post(C, `/consignacao/devolucoes/${d.id}/receber`)).status).toBe(200);
        }
        expect(erros500).toEqual([]);

        // Invariante: o que a Cherry tem no local consignado = o que os itens de remessa ainda têm com o salão.
        const consignadoCherry = await saldo(C, C.colar, C.consignadoId);
        const comSalao = (await um(
            `SELECT COALESCE(SUM(quantidade - quantidade_baixada), 0)::int AS q FROM remessa_consignacao_itens WHERE empresa_id = $1 AND produto_id = $2`,
            [C.empresaId, C.colar]
        )).q;
        expect(consignadoCherry).toBe(comSalao);
    });
});
