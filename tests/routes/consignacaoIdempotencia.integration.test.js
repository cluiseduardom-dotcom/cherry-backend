// Integração de verdade (Postgres da CI/dev): Idempotency-Key nos POSTs de remessa, devolução e fechamento de acerto (PR D).
// C = Cherry (consignante), S = salão (consignatária), X = empresa alheia.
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






const comChave = (alvo, caminho, corpo, chave) => request(app).post(caminho).set({ ...auth(alvo), ...(chave ? { 'Idempotency-Key': chave } : {}) }).send(corpo);
const contar = async (tabela, alvo) => (await um(`SELECT COUNT(*)::int AS n FROM ${tabela} WHERE empresa_id = $1`, [alvo.empresaId])).n;
const chaveNova = (p) => `${p}-${crypto.randomBytes(6).toString('hex')}`;

describe('Consignação: Idempotency-Key (PR D)', () => {
    const remessaUrl = () => `/consignacao/vinculos/${C.vinculoId}/remessas`;
    const corpoRemessa = (q) => ({ origem_local_id: C.centralId, itens: [{ produto_id: C.colar, quantidade: q }] });

    test('remessa: repetir a mesma chave devolve a mesma remessa e não duplica nem baixa estoque duas vezes', async () => {
        const chave = chaveNova('rem');
        const antes = await contar('remessas_consignacao', C);
        const saldoAntes = await saldo(C, C.colar, C.centralId);
        const a = await comChave(C, remessaUrl(), corpoRemessa(2), chave);
        const b = await comChave(C, remessaUrl(), corpoRemessa(2), chave);
        expect([a.status, b.status]).toEqual([201, 201]);
        expect(b.body.data.id).toBe(a.body.data.id);
        expect(await contar('remessas_consignacao', C)).toBe(antes + 1);
        expect(await saldo(C, C.colar, C.centralId)).toBe(saldoAntes - 2);
    });

    test('remessa: duas requisições simultâneas com a mesma chave criam uma só', async () => {
        const chave = chaveNova('par');
        const antes = await contar('remessas_consignacao', C);
        const [a, b] = await Promise.all([comChave(C, remessaUrl(), corpoRemessa(1), chave), comChave(C, remessaUrl(), corpoRemessa(1), chave)]);
        expect([a.status, b.status]).toEqual([201, 201]);
        expect(b.body.data.id).toBe(a.body.data.id);
        expect(await contar('remessas_consignacao', C)).toBe(antes + 1);
    });

    test('mesma chave com conteúdo diferente é 422; chave malformada é 400; sem chave nada muda', async () => {
        const chave = chaveNova('dif');
        expect((await comChave(C, remessaUrl(), corpoRemessa(1), chave)).status).toBe(201);
        const outra = await comChave(C, remessaUrl(), corpoRemessa(3), chave);
        expect(outra.status).toBe(422);
        expect((await comChave(C, remessaUrl(), corpoRemessa(1), 'curta')).status).toBe(400);
        const antes = await contar('remessas_consignacao', C);
        expect((await comChave(C, remessaUrl(), corpoRemessa(1))).status).toBe(201);
        expect((await comChave(C, remessaUrl(), corpoRemessa(1))).status).toBe(201);
        expect(await contar('remessas_consignacao', C)).toBe(antes + 2);
    });

    test('operação que falha não consome a chave: o retry com conteúdo válido funciona', async () => {
        const chave = chaveNova('falha');
        const falha = await comChave(C, remessaUrl(), corpoRemessa(100000), chave);
        expect(falha.status).toBe(409);
        expect((await comChave(C, remessaUrl(), corpoRemessa(1), chave)).status).toBe(201);
    });

    test('a mesma chave em outra empresa ou outro vínculo é outra operação', async () => {
        const chave = chaveNova('iso');
        const naCherry = await comChave(C, remessaUrl(), corpoRemessa(1), chave);
        expect(naCherry.status).toBe(201);
        const doSalao = await comChave(S, `/consignacao/vinculos/${C.vinculoId}/devolucoes`, { itens: [{ produto_id: (await um(`SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`, [S.empresaId, C.brinco])).id, quantidade: 1 }] }, chave);
        expect(doSalao.status).toBe(201);
        expect(doSalao.body.data.id).not.toBe(naCherry.body.data.id);
    });

    test('devolução: duplo envio simultâneo com a mesma chave devolve uma só peça', async () => {
        const produto = (await um(`SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`, [S.empresaId, C.brinco])).id;
        const url = `/consignacao/vinculos/${C.vinculoId}/devolucoes`;
        const chave = chaveNova('dev');
        const antes = await contar('devolucoes_consignacao', C);
        const saldoAntes = await saldo(S, produto, S.centralId);
        const corpo = { itens: [{ produto_id: produto, quantidade: 1 }] };
        const [a, b] = await Promise.all([comChave(S, url, corpo, chave), comChave(S, url, corpo, chave)]);
        expect([a.status, b.status]).toEqual([201, 201]);
        expect(b.body.data.id).toBe(a.body.data.id);
        expect(await contar('devolucoes_consignacao', C)).toBe(antes + 1);
        expect(await saldo(S, produto, S.centralId)).toBe(saldoAntes - 1);
    });

    test('acerto: repetir o fechamento com a mesma chave devolve o mesmo acerto', async () => {
        const url = `/consignacao/vinculos/${C.vinculoId}/acertos`;
        const chave = chaveNova('ace');
        const antes = await contar('acertos_consignacao', C);
        const a = await comChave(C, url, { observacao: 'dezembro' }, chave);
        const b = await comChave(C, url, { observacao: 'dezembro' }, chave);
        expect([a.status, b.status]).toEqual([201, 201]);
        expect(b.body.data.id).toBe(a.body.data.id);
        expect(await contar('acertos_consignacao', C)).toBe(antes + 1);
    });
});
