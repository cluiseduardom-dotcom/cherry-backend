// Integração de verdade (Postgres da CI/dev): relatórios separam patrimônio próprio, capital no parceiro, estoque de terceiros e
// repasse devido (PR E). C = Cherry (consignante), S = salão (consignatária), X = empresa alheia.
jest.unmock('../../src/repositories/sessaoRepository');

const { hojeSP } = require('../../src/utils/dataSaoPaulo');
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






const inventario = (alvo) => request(app).get('/relatorios/inventario?pageSize=100').set(auth(alvo));
const dinheiro = (v) => Math.round(Number(v) * 100) / 100;

describe('Consignação: relatórios com os conceitos separados (PR E)', () => {
    test('consignante: patrimônio próprio inclui as peças no parceiro, que aparecem à parte como capital imobilizado', async () => {
        const r = await inventario(C);
        expect(r.status).toBe(200);
        const { valor_custo: proprio, valor_no_parceiro: noParceiro, valor_terceiros: terceiros } = r.body.data.totais;
        // Brinco: 9 un. (6 na Central + 3 no parceiro) a 40; colar: 100 un. (99 + 1 no parceiro) a 66,67.
        expect(dinheiro(proprio)).toBe(dinheiro(9 * 40 + 100 * 66.67));
        expect(dinheiro(noParceiro)).toBe(dinheiro(3 * 40 + 1 * 66.67));
        expect(dinheiro(terceiros)).toBe(0);
        const local = r.body.data.por_local.find((l) => l.tipo === 'consignado');
        expect(dinheiro(local.valor_no_parceiro)).toBe(dinheiro(noParceiro));
        const central = r.body.data.por_local.find((l) => l.local_id === C.centralId);
        expect(dinheiro(central.valor_no_parceiro)).toBe(0);
    });

    test('consignatária: peça consignada não entra no patrimônio, aparece como estoque de terceiros pelo repasse', async () => {
        const r = await inventario(S);
        expect(r.status).toBe(200);
        const { valor_custo: proprio, valor_no_parceiro: noParceiro, valor_terceiros: terceiros } = r.body.data.totais;
        expect(dinheiro(proprio)).toBe(0);
        expect(dinheiro(noParceiro)).toBe(0);
        // Brinco: 3 un. a 110,50 (último repasse); colar: 1 un. a 170 (200 × 85%).
        expect(dinheiro(terceiros)).toBe(dinheiro(3 * 110.5 + 1 * 170));
        const brinco = r.body.data.items.find((i) => i.nome.startsWith('Brinco'));
        expect(brinco).toMatchObject({ consignado: true, valor_custo: 0 });
        expect(dinheiro(brinco.valor_terceiros)).toBe(dinheiro(3 * 110.5));
    });

    test('filtrando pelo local consignado da consignante, tudo é capital no parceiro', async () => {
        const r = await request(app).get(`/relatorios/inventario?local_id=${C.consignadoId}`).set(auth(C));
        expect(r.status).toBe(200);
        expect(dinheiro(r.body.data.totais.valor_no_parceiro)).toBe(dinheiro(r.body.data.totais.valor_custo));
        expect(dinheiro(r.body.data.totais.valor_no_parceiro)).toBeGreaterThan(0);
    });

    test('sem permissão de custo (vendedor) nenhum dos valores aparece', async () => {
        const vend = (await um(
            `INSERT INTO usuarios (empresa_id, nome, email, senha, papel, ativo) VALUES ($1, 'vend', $2, $3, 'vendedor', true) RETURNING id`,
            [S.empresaId, `vend-${sufixo}@teste.invalid`, SENHA_HASH]
        )).id;
        const r = await request(app).get('/relatorios/inventario').set({ Authorization: `Bearer ${makeToken({ id: vend, role: 'vendedor', empresa_id: S.empresaId, tv: 0 })}` });
        const texto = JSON.stringify(r.body);
        expect(texto).not.toContain('valor_terceiros');
        expect(texto).not.toContain('valor_no_parceiro');
        expect(texto).not.toContain('valor_custo');
    });

    test('relatório de produtos: venda de peça consignada sai marcada e com margem sobre o repasse; parados mostram terceiros', async () => {
        const hoje = hojeSP();
        const r = await request(app).get(`/relatorios/produtos?data_de=${hoje}&data_ate=${hoje}`).set(auth(S));
        expect(r.status).toBe(200);
        const brinco = r.body.data.produtos.find((p) => p.nome.startsWith('Brinco'));
        expect(brinco).toMatchObject({ consignado: true, quantidade: 1, receita: 120, custo: 102, lucro_bruto: 18 });
    });

    test('resumo do vínculo: repasse devido = eventos em aberto + acerto confirmado não recebido', async () => {
        const url = `/consignacao/vinculos/${C.vinculoId}/resumo`;
        const antes = (await get(C, url)).body.data;
        expect(antes.devido_total).toBe(dinheiro(antes.devido_em_aberto + antes.devido_em_acerto));
        expect(antes.devido_em_aberto).toBe(102);
        expect(antes.devido_em_acerto).toBe(0);

        const acerto = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`);
        expect(acerto.status).toBe(201);
        // Acerto pendente ainda não tira nada do aberto: não pode somar em dobro.
        const pendente = (await get(C, url)).body.data;
        expect(pendente).toMatchObject({ devido_em_aberto: 102, devido_em_acerto: 0, devido_total: 102 });

        expect((await post(S, `/consignacao/acertos/${acerto.body.data.id}/confirmar`)).status).toBe(200);
        const confirmado = (await get(S, url)).body.data;
        expect(confirmado).toMatchObject({ devido_em_aberto: 0, devido_em_acerto: 102, devido_total: 102 });

        expect((await post(C, `/consignacao/acertos/${acerto.body.data.id}/receber`)).status).toBe(200);
        expect((await get(C, url)).body.data).toMatchObject({ devido_em_aberto: 0, devido_em_acerto: 0, devido_total: 0 });
    });

    test('resumo do vínculo: peças paradas (aceitas há mais de 30 dias sem venda) e acertos esperando', async () => {
        const url = `/consignacao/vinculos/${C.vinculoId}/resumo`;
        expect((await get(C, url)).body.data).toMatchObject({ pecas_paradas: 0, acertos_pendentes: 0, acertos_a_receber: 0 });

        await db.query(`UPDATE remessas_consignacao SET resolvido_em = NOW() - interval '40 days' WHERE empresa_id = $1`, [C.empresaId]);
        // Restam 1 colar e 2 brincos (remessa 2) sem venda; o brinco da remessa 1 vendeu agora e sai da conta.
        expect((await get(S, url)).body.data.pecas_paradas).toBe(3);

        const produto = (await um(`SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado' AND consignacao_produto_origem_id = $2`, [S.empresaId, C.colar])).id;
        expect((await vender(produto, 1, 200)).status).toBe(201);
        const acerto = await post(C, `/consignacao/vinculos/${C.vinculoId}/acertos`);
        expect(acerto.status).toBe(201);
        expect((await get(C, url)).body.data).toMatchObject({ acertos_pendentes: 1, acertos_a_receber: 0 });
        expect((await post(S, `/consignacao/acertos/${acerto.body.data.id}/confirmar`)).status).toBe(200);
        expect((await get(C, url)).body.data).toMatchObject({ acertos_pendentes: 0, acertos_a_receber: 1 });
        expect((await post(C, `/consignacao/acertos/${acerto.body.data.id}/receber`)).status).toBe(200);
        expect((await get(C, url)).body.data).toMatchObject({ acertos_pendentes: 0, acertos_a_receber: 0 });
    });
});
