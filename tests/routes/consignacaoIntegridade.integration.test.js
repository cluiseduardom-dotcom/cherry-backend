// Integração de verdade (Postgres da CI/dev): integridade da consignação (migration 145 + travas de edição). C = Cherry
// (consignante), S = salão (consignatária), X = empresa alheia.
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




const authPapel = (empresa, id, role) => ({ Authorization: `Bearer ${makeToken({ id, role, empresa_id: empresa.empresaId, tv: 0 })}` });
const erroSql = async (sql, params = []) => db.query(sql, params).then(() => null, (e) => e);

const produtoSalao = async () => (await um(
    `SELECT id, nome, custo, ativo FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`,
    [S.empresaId, C.brinco]
)).id;

describe('Consignação: integridade (PR B)', () => {
    test('salão não edita nome, custo nem situação do produto consignado, mas ajusta o preço', async () => {
        const id = await produtoSalao();
        const antes = await um('SELECT nome, custo, ativo FROM produtos WHERE id = $1', [id]);
        const put = (corpo) => request(app).put(`/produtos/${id}`).set(auth(S)).send(corpo);

        expect((await put({ nome: 'Outro nome' })).status).toBe(409);
        expect((await put({ custo: 1 })).status).toBe(409);
        expect((await put({ ativo: false })).status).toBe(409);
        expect((await request(app).delete(`/produtos/${id}`).set(auth(S))).status).toBe(409);

        // Reenviar o mesmo custo (a tela manda o formulário inteiro) não é mudança.
        expect((await put({ custo: Number(antes.custo), preco_venda: 150 })).status).toBe(200);
        expect(Number((await um('SELECT preco_venda FROM produtos WHERE id = $1', [id])).preco_venda)).toBe(150);
        expect(await um('SELECT nome, custo, ativo FROM produtos WHERE id = $1', [id])).toEqual(antes);
    });

    test('estoquista não dá saída em peça consignada (vira perda); admin dá; peça própria segue liberada', async () => {
        const id = await produtoSalao();
        const est = (await um(
            `INSERT INTO usuarios (empresa_id, nome, email, senha, papel, ativo) VALUES ($1, 'est', $2, $3, 'estoquista', true) RETURNING id`,
            [S.empresaId, `est-${sufixo}@teste.invalid`, SENHA_HASH]
        )).id;
        const mov = (cabecalho, produto) => request(app).post(`/produtos/${produto}/movimentacoes`).set(cabecalho).send({ tipo: 'saida', quantidade: 1, motivo_codigo: 'perda' });

        expect((await mov(authPapel(S, est, 'estoquista'), id)).status).toBe(403);
        expect((await mov(auth(S), id)).status).toBe(201);

        const proprio = (await um(
            `INSERT INTO produtos (empresa_id, nome, sku, custo, estoque_atual) VALUES ($1, $2, $3, 10, 2) RETURNING id`,
            [S.empresaId, `Proprio ${sufixo}`, `PRP-${sufixo}`]
        )).id;
        await db.query('INSERT INTO estoque_locais (produto_id, local_id, empresa_id, saldo) VALUES ($1, $2, $3, 2)', [proprio, S.centralId, S.empresaId]);
        expect((await mov(authPapel(S, est, 'estoquista'), proprio)).status).toBe(201);
    });

    test('conta a pagar do acerto não é editada nem cancelada pelo salão; o acerto confirmado é imutável no banco', async () => {
        const fechado = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`);
        expect(fechado.status).toBe(201);
        const acertoId = fechado.body.data.id;
        const confirmado = await post(S, `/consignacao/acertos/${acertoId}/confirmar`);
        expect(confirmado.status).toBe(200);
        const { conta_pagar_id: contaId, total } = await um('SELECT conta_pagar_id, total FROM acertos_consignacao WHERE id = $1', [acertoId]);
        expect(contaId).toBeTruthy();

        const put = await request(app).put(`/contas-pagar/${contaId}`).set(auth(S)).send({ valor: 1 });
        expect(put.status).toBe(409);
        expect((await request(app).delete(`/contas-pagar/${contaId}`).set(auth(S))).status).toBe(409);
        const conta = await um('SELECT valor, status FROM contas_pagar WHERE id = $1', [contaId]);
        expect(Number(conta.valor)).toBe(Number(total));
        expect(conta.status).toBe('pendente');

        // Conta comum do salão continua editável.
        const comum = await request(app).post('/contas-pagar').set(auth(S)).send({ descricao: 'Luz', valor: 50, data_vencimento: '2030-01-10' });
        expect(comum.status).toBe(201);
        expect((await request(app).put(`/contas-pagar/${comum.body.data.id}`).set(auth(S)).send({ valor: 60 })).status).toBe(200);

        // Banco: valor, partes, conta, transições e DELETE.
        const viola = (e) => e && e.code === '23001';
        expect(viola(await erroSql('UPDATE acertos_consignacao SET total = total + 1 WHERE id = $1', [acertoId]))).toBe(true);
        expect(viola(await erroSql('UPDATE acertos_consignacao SET quantidade_eventos = 99 WHERE id = $1', [acertoId]))).toBe(true);
        expect(viola(await erroSql('UPDATE acertos_consignacao SET data_corte = data_corte - 1 WHERE id = $1', [acertoId]))).toBe(true);
        expect(viola(await erroSql('UPDATE acertos_consignacao SET conta_pagar_id = NULL WHERE id = $1', [acertoId]))).toBe(true);
        expect(viola(await erroSql(`UPDATE acertos_consignacao SET status = 'pendente' WHERE id = $1`, [acertoId]))).toBe(true);
        expect(viola(await erroSql('DELETE FROM acertos_consignacao WHERE id = $1', [acertoId]))).toBe(true);

        // Fluxo legítimo continua: receber, e depois nada volta.
        expect((await post(C, `/consignacao/acertos/${acertoId}/receber`)).status).toBe(200);
        expect(viola(await erroSql(`UPDATE acertos_consignacao SET status = 'confirmado' WHERE id = $1`, [acertoId]))).toBe(true);
        expect(viola(await erroSql('UPDATE acertos_consignacao SET data_recebimento = data_recebimento + 1 WHERE id = $1', [acertoId]))).toBe(true);
        expect((await um('SELECT status FROM acertos_consignacao WHERE id = $1', [acertoId])).status).toBe('recebido');
    });

    test('acerto contestado só vai para cancelado; cancelado e contestado não confirmam', async () => {
        // Nova venda gera evento em aberto para um segundo acerto.
        const id = await produtoSalao();
        expect((await vender(id, 1, 120)).status).toBe(201);
        const fechado = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`);
        expect(fechado.status).toBe(201);
        const acertoId = fechado.body.data.id;
        expect((await post(S, `/consignacao/acertos/${acertoId}/contestar`, { motivo: 'valor diferente' })).status).toBe(200);
        const viola = (e) => e && e.code === '23001';
        expect(viola(await erroSql(`UPDATE acertos_consignacao SET status = 'confirmado' WHERE id = $1`, [acertoId]))).toBe(true);
        expect((await post(C, `/consignacao/acertos/${acertoId}/cancelar`, { motivo: 'refazer' })).status).toBe(200);
        expect(viola(await erroSql(`UPDATE acertos_consignacao SET status = 'pendente' WHERE id = $1`, [acertoId]))).toBe(true);
    });
});
