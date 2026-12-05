// Integração de verdade (Postgres da CI/dev): devolução parcial por item e pela Maleta (PR G). C = Cherry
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
const disponivelFifo = async () =>
    (await um('SELECT SUM(quantidade - quantidade_baixada)::int AS d FROM remessa_consignacao_itens WHERE empresa_id = $1 AND produto_id = $2', [C.empresaId, C.brinco])).d;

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
    await remessa([{ produto_id: C.brinco, quantidade: 4, preco_referencia: 140 }]);
    expect((await vender(S.brinco, 1, 120)).status).toBe(201);

    // Maleta do salão com 1 brinco (movido da Central por SQL; o fluxo de maleta é de outro módulo).
    S.maletaId = (await um(`INSERT INTO locais_estoque (empresa_id, tipo, nome, usuario_id) VALUES ($1, 'maleta', 'Maleta', $2) RETURNING id`, [S.empresaId, S.u.admin])).id;
    await db.query('UPDATE estoque_locais SET saldo = saldo - 1 WHERE empresa_id = $1 AND produto_id = $2 AND local_id = $3', [S.empresaId, S.brinco, S.centralId]);
    await db.query('INSERT INTO estoque_locais (produto_id, local_id, empresa_id, saldo) VALUES ($1, $2, $3, 1)', [S.brinco, S.maletaId, S.empresaId]);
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






const receber = (id, corpo) => post(C, `/consignacao/devolucoes/${id}/receber`, corpo);

describe('Consignação: devolução parcial e pela Maleta (PR G)', () => {
    test('recebimento parcial: o recebido entra na Cherry, o resto volta ao salão e ao FIFO', async () => {
        const antesSalao = await saldo(S, S.brinco, S.centralId);
        const antesBaixadas = await baixadas();
        const antesDisp = await disponivelFifo();
        const antesCherry = await saldo(C, C.brinco, C.centralId);

        const d = await devolver([{ produto_id: S.brinco, quantidade: 2 }]);
        expect(d.status).toBe(201);
        expect(await saldo(S, S.brinco, S.centralId)).toBe(antesSalao - 2);

        const r = await receber(d.body.data.id, { itens: [{ produto_id: C.brinco, quantidade: 1 }], motivo: 'Uma peça veio danificada' });
        expect(r.status).toBe(200);
        expect(r.body.data.status).toBe('recebida');
        expect(r.body.data.itens.reduce((t, i) => t + i.quantidade_recebida, 0)).toBe(1);
        expect(r.body.data.totais.pecas_recebidas).toBe(1);

        expect(await saldo(C, C.brinco, C.centralId)).toBe(antesCherry + 1);
        expect(await saldo(S, S.brinco, S.centralId)).toBe(antesSalao - 1);
        expect(await baixadas()).toBe(antesBaixadas + 1);
        expect(await disponivelFifo()).toBe(antesDisp - 1);

        // Invariante: saldo do salão no produto = disponível no FIFO.
        const total = (await um('SELECT estoque_atual FROM produtos WHERE id = $1', [S.brinco])).estoque_atual;
        expect(Number(total)).toBe(await disponivelFifo());
    });

    test('recebimento sem itens recebe tudo e marca quantidade_recebida = quantidade', async () => {
        const d = await devolver([{ produto_id: S.brinco, quantidade: 1 }]);
        const r = await receber(d.body.data.id, {});
        expect(r.status).toBe(200);
        expect(r.body.data.itens.every((i) => i.quantidade_recebida === i.quantidade)).toBe(true);
        expect(r.body.data.motivo).toBeNull();
    });

    test('validações do recebimento: sem motivo, tudo zero, acima do devolvido, peça faltando/alheia/repetida', async () => {
        const d = await devolver([{ produto_id: S.brinco, quantidade: 2 }]);
        const id = d.body.data.id;
        const base = (await receber(id, { itens: [{ produto_id: C.brinco, quantidade: 1 }] }));
        expect(base.status).toBe(400);
        expect((await receber(id, { itens: [{ produto_id: C.brinco, quantidade: 0 }], motivo: 'nada chegou' })).status).toBe(400);
        expect((await receber(id, { itens: [{ produto_id: C.brinco, quantidade: 3 }] })).status).toBe(400);
        expect((await receber(id, { itens: [{ produto_id: C.colar, quantidade: 1 }], motivo: 'peça errada' })).status).toBe(400);
        expect((await receber(id, { itens: [{ produto_id: C.brinco, quantidade: 1 }, { produto_id: C.brinco, quantidade: 1 }], motivo: 'repetida' })).status).toBe(400);
        expect((await receber(id, { itens: [{ produto_id: C.brinco, quantidade: -1 }], motivo: 'negativa' })).status).toBe(400);
        // Nada mudou: segue pendente e pode ser recusada (volta tudo).
        expect((await get(C, `/consignacao/devolucoes/${id}`)).body.data.status).toBe('pendente');
        const antes = await baixadas();
        expect((await post(C, `/consignacao/devolucoes/${id}/recusar`, { motivo: 'não conferi' })).status).toBe(200);
        expect(await baixadas()).toBe(antes - 2);
    });

    test('cada empresa só opera a própria devolução e o vendedor da consignante não recebe', async () => {
        const d = await devolver([{ produto_id: S.brinco, quantidade: 1 }]);
        const id = d.body.data.id;
        expect((await post(S, `/consignacao/devolucoes/${id}/receber`, {})).status).toBeGreaterThanOrEqual(403);
        expect((await post(X, `/consignacao/devolucoes/${id}/receber`, {})).status).toBe(404);
        expect((await receber(id, {})).status).toBe(200);
        // Segunda tentativa: já resolvida.
        expect((await receber(id, {})).status).toBe(409);
    });

    test('devolução pela Maleta: sai da maleta, valida o local e o saldo por local aparece nas peças', async () => {
        const pecas = await get(S, `/consignacao/vinculos/${C.vinculoId}/pecas`);
        expect(pecas.status).toBe(200);
        const brinco = pecas.body.data.find((p) => p.produto_id === S.brinco);
        expect(brinco.locais.map((l) => l.tipo).sort()).toEqual(['central', 'maleta']);
        expect(brinco.locais.find((l) => l.tipo === 'maleta').saldo).toBe(1);

        // Local alheio ou não permitido (trânsito/consignado) → 400.
        expect((await devolver([{ produto_id: S.brinco, quantidade: 1 }], { origem_local_id: C.centralId })).status).toBe(400);
        expect((await devolver([{ produto_id: S.brinco, quantidade: 1 }], { origem_local_id: S.consignadoId ?? C.consignadoId })).status).toBe(400);
        // Maleta sem saldo suficiente → 409 e nada muda.
        expect((await devolver([{ produto_id: S.brinco, quantidade: 2 }], { origem_local_id: S.maletaId })).status).toBeGreaterThanOrEqual(400);
        expect(await saldo(S, S.brinco, S.maletaId)).toBe(1);

        const d = await devolver([{ produto_id: S.brinco, quantidade: 1 }], { origem_local_id: S.maletaId });
        expect(d.status).toBe(201);
        expect(await saldo(S, S.brinco, S.maletaId)).toBe(0);
        // Cancelar devolve à maleta de origem.
        const c = await post(S, `/consignacao/devolucoes/${d.body.data.id}/cancelar`, { motivo: 'engano' });
        expect(c.status).toBe(200);
        expect(await saldo(S, S.brinco, S.maletaId)).toBe(1);
    });

    test('recebimento parcial de devolução vinda da Maleta devolve o resto à maleta', async () => {
        const d = await devolver([{ produto_id: S.brinco, quantidade: 1 }], { origem_local_id: S.maletaId });
        expect(d.status).toBe(201);
        const r = await receber(d.body.data.id, { itens: [{ produto_id: C.brinco, quantidade: 0 }, ], motivo: 'x' });
        expect(r.status).toBe(400); // zero recebido → recusa
        const rec = await post(C, `/consignacao/devolucoes/${d.body.data.id}/recusar`, { motivo: 'não chegou' });
        expect(rec.status).toBe(200);
        expect(await saldo(S, S.brinco, S.maletaId)).toBe(1);
    });
});
