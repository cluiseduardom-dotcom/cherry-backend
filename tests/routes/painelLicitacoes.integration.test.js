// Integração: rotas /painel/licitacoes/* (Fase 3), app + Postgres reais, sessões de operador do painel.
// Prova: fluxo completo do caso USP pela API (importar → premissas → fornecedor → cotações → cálculo → simulação →
// finalização → disputa), idempotência da importação, isolamento entre empresas, empresa nunca vinda do cliente,
// 409 em versão desatualizada e em análise finalizada, trilha em plataforma_eventos sem valores.
jest.setTimeout(90000);

const crypto = require('node:crypto');
const request = require('supertest');
const db = require('../../src/config/db');
const app = require('../../src/app');
const { criarRegistroDeEmpresas } = require('../helpers/limpezaEmpresasTeste');
const { criarOperadorComSessao, removerOperador } = require('../helpers/painelSessao');

const registro = criarRegistroDeEmpresas(db);
const SUFIXO = crypto.randomBytes(4).toString('hex');
const CONTROLE = '63025530000104-1-004863/2026';
const A = {};
const B = {};
let semVinculo;

async function montar(alvo, rotulo) {
    alvo.id = registro.registrar((await db.query(
        `INSERT INTO empresas (nome, status) VALUES ($1, 'ativa') RETURNING id`, [`Teste LicitRotas ${rotulo} ${SUFIXO}`]
    )).rows[0].id);
    alvo.op = await criarOperadorComSessao(`licrot-${rotulo.toLowerCase()}`);
    await db.query(`INSERT INTO plataforma_operador_empresas (operador_id, empresa_id, criado_por) VALUES ($1, $2, 'teste')`, [alvo.op.id, alvo.id]);
}

const api = (alvo) => ({
    get: (url) => request(app).get(`/painel/licitacoes${url}`).set(alvo.op.cabecalho),
    post: (url, body) => request(app).post(`/painel/licitacoes${url}`).set(alvo.op.cabecalho).send(body),
    patch: (url, body) => request(app).patch(`/painel/licitacoes${url}`).set(alvo.op.cabecalho).send(body),
    put: (url, body) => request(app).put(`/painel/licitacoes${url}`).set(alvo.op.cabecalho).send(body)
});

const importacaoUsp = {
    numero_controle_pncp: CONTROLE,
    origem_dados: 'pncp_navegador',
    dados_importados: { orgao_nome: 'UNIVERSIDADE DE SAO PAULO', valor_total_estimado: 2121.31, uf: 'SP' },
    dados_licitacao: {
        orgao: { valor: 'UNIVERSIDADE DE SAO PAULO', origem: 'importado' },
        objeto: { valor: 'Cilindro de impressão e toner originais Brother', origem: 'importado' },
        prazo_entrega: { valor: null, origem: 'manual' }
    },
    itens: [
        { numero_item: 1, descricao: 'Cilindro DR-2340', quantidade: 1, unidade: 'UN', valor_unitario_estimado: '505.91', origem: 'importado', dados_importados: { numeroItem: 1 } },
        { numero_item: 2, descricao: 'Toner TN-2370', quantidade: 3, unidade: 'UN', valor_unitario_estimado: '538.4667', origem: 'importado', dados_importados: { numeroItem: 2 } }
    ]
};

beforeAll(async () => {
    await montar(A, 'A');
    await montar(B, 'B');
    semVinculo = await criarOperadorComSessao('licrot-sem');
});

afterAll(async () => {
    try {
        // A trilha do painel aponta para a empresa (alvo_empresa_id) e o vínculo para o operador: saem antes.
        const ops = [A.op, B.op, semVinculo].filter(Boolean).map((o) => o.id);
        const c = await db.connect();
        try {
            await c.query('BEGIN');
            await c.query(`SET LOCAL vertumno.limpeza_teste = 'on'`);
            await c.query('DELETE FROM plataforma_eventos WHERE operador_id = ANY($1)', [ops]);
            await c.query('DELETE FROM plataforma_operador_empresas WHERE operador_id = ANY($1)', [ops]);
            await c.query('COMMIT');
        } finally {
            c.release();
        }
        await registro.limpar();
        for (const op of [A.op, B.op, semVinculo].filter(Boolean)) await removerOperador(op);
    } finally {
        await db.end();
    }
});

describe('acesso', () => {
    test('sem sessão: 401; operador sem empresa vinculada: 403', async () => {
        expect((await request(app).get('/painel/licitacoes/analises')).status).toBe(401);
        const r = await request(app).get('/painel/licitacoes/analises').set(semVinculo.cabecalho);
        expect(r.status).toBe(403);
    });

    test('empresa_id enviado pelo cliente é recusado (corpo estrito)', async () => {
        const r = await api(A).post('/importar', { ...importacaoUsp, empresa_id: B.id });
        expect(r.status).toBe(400);
    });
});

describe('fluxo completo do caso USP', () => {
    const ctx = {};

    test('importa e não duplica ao clicar de novo', async () => {
        const r1 = await api(A).post('/importar', importacaoUsp);
        expect(r1.status).toBe(201);
        expect(r1.body.data).toMatchObject({ oportunidade_criada: true, reaproveitada: false, versao: 1 });
        const r2 = await api(A).post('/importar', importacaoUsp);
        expect(r2.body.data).toMatchObject({ analise_id: r1.body.data.analise_id, oportunidade_criada: false, reaproveitada: true });
        ctx.id = r1.body.data.analise_id;
        const d = await api(A).get(`/analises/${ctx.id}`);
        expect(d.status).toBe(200);
        expect(d.body.data.itens).toHaveLength(2);
        expect(d.body.data.dados_licitacao.orgao.origem).toBe('importado');
        ctx.itens = d.body.data.itens;
        ctx.versao = d.body.data.versao_registro;
    });

    test('premissas: recalcula no servidor e grava', async () => {
        const r = await api(A).patch(`/analises/${ctx.id}`, {
            versao_registro: ctx.versao,
            premissas: {
                faturamento: '2121.31', regime_tributario: 'simples_nacional', aliquota_impostos_pct: 6, aliquota_validada: true,
                aliquota_origem: 'Contador', despesas_variaveis_pct: 5, frete_compra_adicional: 20, margem_desejada_pct: 10, capital_disponivel: 600
            },
            requisitos: [{ descricao: 'Produto original', atendido: true }]
        });
        expect(r.status).toBe(200);
        expect(r.body.data.resultado.mercadorias).toBe('0.00'); // ainda sem cotação
        expect(r.body.data.resultado.classificacao).toBe('atencao');
        ctx.versao = r.body.data.versao_registro;
    });

    test('prévia calcula sem gravar', async () => {
        const p = await api(A).post(`/analises/${ctx.id}/previa`, { versao_registro: ctx.versao, premissas: { faturamento: '3000.00' } });
        expect(p.status).toBe(200);
        expect(p.body.data.resultado.faturamento).toBe('3000.00');
        const d = await api(A).get(`/analises/${ctx.id}`);
        expect(d.body.data.premissas.faturamento).toBe('2121.31');
        expect(d.body.data.versao_registro).toBe(ctx.versao);
    });

    test('versão desatualizada: 409', async () => {
        const r = await api(A).patch(`/analises/${ctx.id}`, { versao_registro: ctx.versao - 1, premissas: { seguro: 1 } });
        expect(r.status).toBe(409);
    });

    test('fornecedor e cotações; escolher recalcula com os valores da especificação', async () => {
        const f = await api(A).post('/fornecedores', { nome: 'Distribuidora Teste', cnpj_cpf: '11222333000181', prazo_medio_entrega_dias: 5 });
        expect(f.status).toBe(201);
        ctx.fornecedor = f.body.data.id;
        for (const [item, preco] of [[ctx.itens[0], '505.91'], [ctx.itens[1], '469.00']]) {
            const c = await api(A).post(`/analises/${ctx.id}/itens/${item.id}/cotacoes`, {
                fornecedor_id: ctx.fornecedor, descricao_produto: item.descricao, preco_unitario: preco, cotada_em: '2026-12-09', validade: '2099-12-31'
            });
            expect(c.status).toBe(201);
            const e = await api(A).put(`/analises/${ctx.id}/itens/${item.id}/cotacao`, { cotacao_id: c.body.data.id, versao_registro: ctx.versao });
            expect(e.status).toBe(200);
            ctx.versao = e.body.data.versao_registro;
            ctx.ultimo = e.body.data.resultado;
        }
        expect(ctx.ultimo).toMatchObject({
            mercadorias: '1912.91', custo_direto: '1932.91', impostos: '127.28', despesas_variaveis: '106.07',
            lucro: '-44.95', margem_pct: '-2.12', capital_adicional: '1332.91', teto_compra_mercadorias: '1655.83',
            lance_minimo_aceitavel: '2171.81', classificacao: 'inviavel'
        });
    });

    test('cotação de um item não serve para outro', async () => {
        const d = await api(A).get(`/analises/${ctx.id}`);
        const cotItem1 = d.body.data.itens[0].cotacao_escolhida_id;
        const r = await api(A).put(`/analises/${ctx.id}/itens/${ctx.itens[1].id}/cotacao`, { cotacao_id: cotItem1, versao_registro: ctx.versao });
        expect(r.status).toBe(400);
    });

    test('simulação de lances', async () => {
        const r = await api(A).post(`/analises/${ctx.id}/simulacoes`, { lances: ['2171.81', 2446.73] });
        expect(r.status).toBe(200);
        expect(r.body.data.map((s) => s.lucro)).toEqual(['0.00', '244.68']);
    });

    test('finalizar congela; depois tudo é 409 e o snapshot confere', async () => {
        const f = await api(A).post(`/analises/${ctx.id}/finalizar`, { versao_registro: ctx.versao, justificativa: 'Prejuízo: não participar.' });
        expect(f.status).toBe(200);
        expect(f.body.data.classificacao).toBe('inviavel');
        expect((await api(A).get(`/analises/${ctx.id}/verificar`)).body.data.integro).toBe(true);
        const p = await api(A).patch(`/analises/${ctx.id}`, { versao_registro: ctx.versao + 1, premissas: { seguro: 1 } });
        expect(p.status).toBe(409);
        const c = await api(A).post(`/analises/${ctx.id}/itens/${ctx.itens[0].id}/cotacoes`, {
            fornecedor_id: ctx.fornecedor, descricao_produto: 'x', preco_unitario: 1, cotada_em: '2026-12-10'
        });
        expect(c.status).toBe(409);
    });

    test('disputa só depois de finalizar e com regras coerentes', async () => {
        const ruim = await api(A).put(`/analises/${ctx.id}/disputa`, { participou: true, resultado: 'desclassificada' });
        expect(ruim.status).toBe(400);
        const ok = await api(A).put(`/analises/${ctx.id}/disputa`, { participou: false, resultado: 'cancelada' });
        expect(ok.status).toBe(200);
        const d = await api(A).get(`/analises/${ctx.id}`);
        expect(d.body.data.disputa).toMatchObject({ participou: false, resultado: 'cancelada' });
    });

    test('duplicar abre nova versão em rascunho com as cotações copiadas', async () => {
        const r = await api(A).post(`/analises/${ctx.id}/duplicar`, {});
        expect(r.status).toBe(201);
        expect(r.body.data.versao).toBe(2);
        const d = await api(A).get(`/analises/${r.body.data.id}`);
        expect(d.body.data.status).toBe('rascunho');
        expect(d.body.data.itens.every((i) => i.cotacao_escolhida_id)).toBe(true);
        expect(d.body.data.premissas.aliquota_impostos_pct).toBe('6.0000');
    });

    test('histórico lista só a própria empresa; fornecedor mostra histórico de cotações', async () => {
        const l = await api(A).get('/analises?limit=10');
        expect(l.body.data.total).toBe(2);
        expect((await api(B).get('/analises')).body.data.total).toBe(0);
        const h = await api(A).get(`/fornecedores/${ctx.fornecedor}/cotacoes`);
        expect(h.body.data.length).toBeGreaterThanOrEqual(2);
    });

    test('isolamento: empresa B recebe 404 em tudo da A', async () => {
        const b = api(B);
        expect((await b.get(`/analises/${ctx.id}`)).status).toBe(404);
        expect((await b.patch(`/analises/${ctx.id}`, { versao_registro: 1 })).status).toBe(404);
        expect((await b.post(`/analises/${ctx.id}/simulacoes`, { lances: [1] })).status).toBe(404);
        expect((await b.post(`/analises/${ctx.id}/duplicar`, {})).status).toBe(404);
        expect((await b.get(`/analises/${ctx.id}/verificar`)).status).toBe(404);
        expect((await b.put(`/analises/${ctx.id}/disputa`, { participou: false })).status).toBe(404);
        expect((await b.get(`/fornecedores/${ctx.fornecedor}/cotacoes`)).status).toBe(404);
        expect((await b.get('/fornecedores')).body.data).toEqual([]);
        // B importando o mesmo edital tem a sua oportunidade
        const imp = await b.post('/importar', importacaoUsp);
        expect(imp.status).toBe(201);
        expect(imp.body.data.oportunidade_criada).toBe(true);
        // e não usa fornecedor nem item da A
        const c = await b.post(`/analises/${imp.body.data.analise_id}/itens/${ctx.itens[0].id}/cotacoes`, {
            fornecedor_id: ctx.fornecedor, descricao_produto: 'x', preco_unitario: 1, cotada_em: '2026-12-10'
        });
        expect(c.status).toBe(404);
    });

    test('trilha grava as ações com ids, sem valores', async () => {
        const { rows } = await db.query(
            `SELECT acao, detalhe FROM plataforma_eventos WHERE operador_id = $1 AND acao LIKE 'licitacao_%' ORDER BY id`, [A.op.id]
        );
        const acoes = rows.map((r) => r.acao);
        expect(acoes).toEqual(expect.arrayContaining([
            'licitacao_importada', 'licitacao_analise_alterada', 'licitacao_fornecedor_criado', 'licitacao_cotacao_registrada',
            'licitacao_cotacao_escolhida', 'licitacao_analise_finalizada', 'licitacao_disputa_registrada', 'licitacao_analise_duplicada'
        ]));
        expect(JSON.stringify(rows)).not.toMatch(/505\.91|469|2121/);
    });
});

describe('validação de entrada', () => {
    test('número de controle, itens repetidos, quantidade e percentuais inválidos: 400', async () => {
        const a = api(A);
        expect((await a.post('/importar', { ...importacaoUsp, numero_controle_pncp: 'abc' })).status).toBe(400);
        expect((await a.post('/importar', { ...importacaoUsp, itens: [importacaoUsp.itens[0], importacaoUsp.itens[0]] })).status).toBe(400);
        expect((await a.post('/importar', { ...importacaoUsp, itens: [{ ...importacaoUsp.itens[0], quantidade: 0 }] })).status).toBe(400);
        expect((await a.get('/analises/abc')).status).toBe(400);
        const lista = await a.get('/analises?status=rascunho');
        const rasc = lista.body.data.items[0];
        const r = await a.patch(`/analises/${rasc.id}`, { versao_registro: 1, premissas: { aliquota_impostos_pct: 150 } });
        expect(r.status).toBe(400);
    });
});
