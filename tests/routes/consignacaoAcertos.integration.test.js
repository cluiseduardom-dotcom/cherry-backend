// Integração de verdade (Postgres da CI/dev): acerto de consignação (migration 143). C = Cherry (consignante),
// S = salão (consignatária), X = empresa alheia. Fluxo: vendas/perda → fechar → contestar/cancelar → fechar → confirmar
// (conta a pagar no salão) → receber → encerrar o vínculo.
jest.unmock('../../src/repositories/sessaoRepository');

const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const request = require('supertest');
const db = require('../../src/config/db');
const app = require('../../src/app');
const { makeToken } = require('../helpers/token');
const { criarRegistroDeEmpresas } = require('../helpers/limpezaEmpresasTeste');
const { hojeSP, somarDias } = require('../../src/utils/dataSaoPaulo');

const registro = criarRegistroDeEmpresas(db);
const sufixo = crypto.randomBytes(4).toString('hex');
const SENHA_HASH = bcrypt.hashSync(crypto.randomBytes(10).toString('hex'), 4);

const C = { u: {} };
const S = { u: {} };
const X = { u: {} };

const um = async (sql, params) => (await db.query(sql, params)).rows[0];

async function criarEmpresa(alvo, rotulo) {
    alvo.nome = `Teste Acerto Consig ${rotulo} ${sufixo}`;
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

const abertos = async () =>
    (await um('SELECT COUNT(*)::int AS n FROM consignacao_eventos WHERE empresa_id = $1 AND acerto_id IS NULL', [C.empresaId])).n;

beforeAll(async () => {
    await criarEmpresa(S, 'Salao');
    await criarEmpresa(C, 'Cherry');
    await criarEmpresa(X, 'Alheia');

    C.brinco = await produtoCherry('Brinco', 40, 120, 10);
    C.colar = await produtoCherry('Colar', 66.67, 200, 5);

    const convite = await post(C, '/consignacao/vinculos', { comissao_pct: 15 });
    await post(S, '/consignacao/convites/aceitar', { codigo: convite.body.data.codigo });
    C.vinculoId = convite.body.data.vinculo.id;

    const r = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, {
        origem_local_id: C.centralId, itens: [{ produto_id: C.brinco, quantidade: 3 }, { produto_id: C.colar, quantidade: 1 }]
    });
    const aceita = await post(S, `/consignacao/remessas/${r.body.data.id}/aceitar`);
    S.brinco = aceita.body.data.itens.find((i) => i.nome.startsWith('Brinco')).produto_id;
    S.colar = aceita.body.data.itens.find((i) => i.nome.startsWith('Colar')).produto_id;

    // Período: 2 brincos vendidos (2 × 102) e 1 colar perdido (referência cheia, 200) = 404.
    expect((await vender(S.brinco, 2, 240)).status).toBe(201);
    expect((await post(S, `/produtos/${S.colar}/movimentacoes`, { tipo: 'saida', quantidade: 1, motivo_codigo: 'perda' })).status).toBe(201);
});

afterAll(async () => {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL vertumno.limpeza_teste = 'on'`);
        await client.query('DELETE FROM consignacao_eventos WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM acertos_consignacao WHERE empresa_id = $1', [C.empresaId]);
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

describe('fechar o acerto', () => {
    test('só a consignante fecha, e não com data futura', async () => {
        expect((await post(S, `/consignacao/vinculos/${C.vinculoId}/acertos`)).status).toBe(404);
        expect((await post(X, `/consignacao/vinculos/${C.vinculoId}/acertos`)).status).toBe(404);

        const futuro = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`, { data_corte: somarDias(hojeSP(), 1) });
        expect(futuro.status).toBe(400);
        const invertido = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`, { data_corte: hojeSP(), data_vencimento: somarDias(hojeSP(), -1) });
        expect(invertido.status).toBe(400);
        expect((await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`, { data_corte: '2026-02-30' })).status).toBe(400);
    });

    test('fecha o período com vendas e perda: total = repasses + referência cheia da perda', async () => {
        const res = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`, { observacao: 'novembro' });
        expect(res.status).toBe(201);
        C.acerto1 = res.body.data.id;
        expect(res.body.data).toMatchObject({
            papel: 'consignante', status: 'pendente', total: 404, quantidade_eventos: 2,
            data_corte: hojeSP(), data_vencimento: somarDias(hojeSP(), 5), empresa_parceira: { nome: S.nome }, conta_pagar_id: null
        });
        expect(res.body.data.eventos.map((e) => [e.tipo, e.quantidade, e.valor_devido, e.venda_id])).toEqual([
            ['venda', 2, 204, null],
            ['perda', 1, 200, null]
        ]);
        expect(JSON.stringify(res.body.data)).not.toContain('custo');
        // Fechar não marca nada: os eventos seguem em aberto até o salão confirmar.
        expect(await abertos()).toBe(2);
    });

    test('um acerto pendente por vínculo', async () => {
        const res = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain('aguardando');
    });

    test('o salão vê o acerto com o número da venda dele; empresa alheia não vê', async () => {
        const res = await get(S, `/consignacao/acertos/${C.acerto1}`);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ papel: 'consignataria', total: 404, empresa_parceira: { nome: C.nome } });
        expect(res.body.data.eventos[0].venda_id).toEqual(expect.any(Number));

        expect((await get(X, `/consignacao/acertos/${C.acerto1}`)).status).toBe(404);
        expect((await get(X, '/consignacao/acertos')).body.data.items).toEqual([]);
        expect((await get(S, '/consignacao/acertos?status=pendente')).body.data.items.map((a) => a.id)).toEqual([C.acerto1]);
    });
});

describe('resposta do parceiro', () => {
    test('venda depois do fechamento fica fora do acerto; com valores em aberto o vínculo não se encerra', async () => {
        expect((await vender(S.brinco, 1, 120)).status).toBe(201);
        expect((await get(C, `/consignacao/acertos/${C.acerto1}`)).body.data).toMatchObject({ total: 404, quantidade_eventos: 2 });

        // Todas as peças já saíram do consignado; o que segura o encerramento é o dinheiro em aberto.
        const enc = await post(C, `/consignacao/vinculos/${C.vinculoId}/encerrar`, { motivo: 'fim' });
        expect(enc.status).toBe(409);
        expect(enc.body.message).toContain('não acertadas');
    });

    test('a consignante não confirma nem contesta; o salão não cancela nem recebe', async () => {
        expect((await post(C, `/consignacao/acertos/${C.acerto1}/confirmar`)).status).toBe(404);
        expect((await post(C, `/consignacao/acertos/${C.acerto1}/contestar`, { motivo: 'nada' })).status).toBe(404);
        expect((await post(S, `/consignacao/acertos/${C.acerto1}/cancelar`, { motivo: 'nada' })).status).toBe(404);
        expect((await post(S, `/consignacao/acertos/${C.acerto1}/receber`)).status).toBe(404);
    });

    test('salão contesta, Cherry cancela e fecha de novo (agora com a venda nova)', async () => {
        expect((await post(S, `/consignacao/acertos/${C.acerto1}/contestar`, {})).status).toBe(400);
        const cont = await post(S, `/consignacao/acertos/${C.acerto1}/contestar`, { motivo: 'faltou uma venda' });
        expect(cont.status).toBe(200);
        expect(cont.body.data).toMatchObject({ status: 'contestado', motivo: 'faltou uma venda' });

        expect((await post(S, `/consignacao/acertos/${C.acerto1}/confirmar`)).status).toBe(409);

        const canc = await post(C, `/consignacao/acertos/${C.acerto1}/cancelar`, { motivo: 'refazer' });
        expect(canc.status).toBe(200);
        expect(canc.body.data.status).toBe('cancelado');

        const novo = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`);
        expect(novo.status).toBe(201);
        C.acerto2 = novo.body.data.id;
        expect(novo.body.data).toMatchObject({ total: 506, quantidade_eventos: 3 });
    });
});

// O trigger da migration 145 barra qualquer mudança de total; o teste simula a adulteração pelo desvio de teste.
async function alterarTotalDoAcerto(id, delta) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL vertumno.limpeza_teste = 'on'`);
        await client.query('UPDATE acertos_consignacao SET total = total + $2 WHERE id = $1', [id, delta]);
        await client.query('COMMIT');
    } catch (erro) {
        await client.query('ROLLBACK');
        throw erro;
    } finally {
        client.release();
    }
}

describe('confirmação e recebimento', () => {
    test('se o acerto não bate mais com os eventos, a confirmação é recusada e nada muda', async () => {
        await alterarTotalDoAcerto(C.acerto2, 1);
        const res = await post(S, `/consignacao/acertos/${C.acerto2}/confirmar`);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain('mudaram');
        expect(await abertos()).toBe(3);
        await alterarTotalDoAcerto(C.acerto2, -1);
    });

    test('salão confirma: eventos marcados e conta a pagar criada no salão', async () => {
        const res = await post(S, `/consignacao/acertos/${C.acerto2}/confirmar`);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'confirmado', conta_pagar_id: expect.any(Number) });
        expect(await abertos()).toBe(0);

        const conta = await um(
            `SELECT empresa_id, valor::float8 AS valor, fornecedor, categoria, status, data_vencimento::text AS venc FROM contas_pagar WHERE id = $1`,
            [res.body.data.conta_pagar_id]
        );
        expect(conta).toEqual({ empresa_id: S.empresaId, valor: 506, fornecedor: C.nome, categoria: 'Consignação', status: 'pendente', venc: somarDias(hojeSP(), 5) });

        // A Cherry vê o andamento do pagamento, não o id da conta do parceiro.
        const daCherry = await get(C, `/consignacao/acertos/${C.acerto2}`);
        expect(daCherry.body.data).toMatchObject({ conta_pagar_id: null, pagamento_parceiro: { status: 'pendente', data_pagamento: null } });
        expect(daCherry.body.data.eventos).toHaveLength(3);
        expect((await get(C, `/consignacao/vinculos/${C.vinculoId}/resumo`)).body.data.devido_em_aberto).toBe(0);
        expect((await get(C, `/consignacao/eventos?vinculo_id=${C.vinculoId}`)).body.data.items.every((e) => e.acertado)).toBe(true);

        expect((await post(S, `/consignacao/acertos/${C.acerto2}/confirmar`)).status).toBe(409);
    });

    test('evento acertado não troca de acerto', async () => {
        const { id } = await um('SELECT id FROM consignacao_eventos WHERE acerto_id = $1 LIMIT 1', [C.acerto2]);
        await expect(db.query('UPDATE consignacao_eventos SET acerto_id = $2 WHERE id = $1', [id, C.acerto1])).rejects.toThrow(/imutável/);
    });

    test('Cherry registra o recebimento', async () => {
        expect((await post(C, `/consignacao/acertos/${C.acerto2}/receber`, { data_recebimento: somarDias(hojeSP(), 1) })).status).toBe(400);
        const res = await post(C, `/consignacao/acertos/${C.acerto2}/receber`, { data_recebimento: hojeSP() });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'recebido', data_recebimento: hojeSP() });
        expect((await post(C, `/consignacao/acertos/${C.acerto2}/receber`)).status).toBe(409);
        expect((await post(C, `/consignacao/acertos/${C.acerto2}/cancelar`, { motivo: 'tarde demais' })).status).toBe(409);
    });

    test('sem peças e sem valores em aberto, o vínculo se encerra', async () => {
        const res = await post(C, `/consignacao/vinculos/${C.vinculoId}/encerrar`, { motivo: 'fim do teste' });
        expect(res.status).toBe(200);
    });
});
