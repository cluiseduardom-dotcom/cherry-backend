// Integração de verdade (Postgres da CI/dev): devolução de peças não vendidas (migration 144). C = Cherry (consignante),
// S = salão (consignatária), X = empresa alheia. Fluxo: venda → devolver → recusar → cancelar → devolver → receber.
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
    alvo.nome = `Teste Devol Consig ${rotulo} ${sufixo}`;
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
    C.colar = await produtoCherry('Colar', 66.67, 200, 5);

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

describe('criar a devolução (consignatária)', () => {
    test('o salão lista as peças desta consignação com saldo; a Cherry e terceiros não', async () => {
        const res = await get(S, `/consignacao/vinculos/${C.vinculoId}/pecas`);
        expect(res.status).toBe(200);
        expect(res.body.data.map((p) => [p.nome.split(' ')[0], p.saldo_central])).toEqual([['Brinco', 3], ['Colar', 1]]);
        expect(JSON.stringify(res.body.data)).not.toContain('custo');
        expect((await get(C, `/consignacao/vinculos/${C.vinculoId}/pecas`)).status).toBe(404);
        expect((await get(X, `/consignacao/vinculos/${C.vinculoId}/pecas`)).status).toBe(404);
    });

    test('só a consignatária do vínculo devolve, só peças dela nesta consignação e com saldo', async () => {
        expect((await post(C, `/consignacao/vinculos/${C.vinculoId}/devolucoes`, { itens: [{ produto_id: C.brinco, quantidade: 1 }] })).status).toBe(404);
        expect((await post(X, `/consignacao/vinculos/${C.vinculoId}/devolucoes`, { itens: [{ produto_id: S.brinco, quantidade: 1 }] })).status).toBe(404);
        expect((await devolver([{ produto_id: C.brinco, quantidade: 1 }])).status).toBe(404);
        expect((await devolver([])).status).toBe(400);

        const demais = await devolver([{ produto_id: S.brinco, quantidade: 4 }]);
        expect(demais.status).toBe(409);
        expect(await saldo(S, S.brinco, S.centralId)).toBe(3);
        expect((await um('SELECT COUNT(*)::int AS n FROM devolucoes_consignacao WHERE empresa_id = $1', [C.empresaId])).n).toBe(0);
    });

    test('peças saem do salão na hora, em FIFO pelas remessas; na Cherry continuam no consignado', async () => {
        const res = await devolver([{ produto_id: S.brinco, quantidade: 2 }], { observacao: 'não giraram' });
        expect(res.status).toBe(201);
        S.dev1 = res.body.data.id;
        // 1 que sobrou da 1ª remessa (referência 120) + 1 da 2ª (130).
        expect(res.body.data).toMatchObject({
            papel: 'consignataria', status: 'pendente', empresa_parceira: { nome: C.nome }, origem: { id: S.centralId },
            totais: { pecas: 2, total_referencia: 250, total_repasse: 212.5 }
        });
        expect(res.body.data.itens.map((i) => [i.quantidade, i.preco_referencia])).toEqual([[1, 120], [1, 130]]);

        expect(await saldo(S, S.brinco, S.centralId)).toBe(1);
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(3);
        expect(await baixadas()).toBe(3);
        // Devolução não é dinheiro: só o evento da venda.
        expect((await um('SELECT COUNT(*)::int AS n FROM consignacao_eventos WHERE empresa_id = $1', [C.empresaId])).n).toBe(1);

        const resumo = (await get(C, `/consignacao/vinculos/${C.vinculoId}/resumo`)).body.data;
        expect(resumo).toMatchObject({ pecas_com_parceiro: 2, pecas_em_devolucao: 2, pecas_vendidas: 1 });
    });

    test('a Cherry vê a devolução sem o local do salão; empresa alheia não vê', async () => {
        const daCherry = await get(C, `/consignacao/devolucoes/${S.dev1}`);
        expect(daCherry.status).toBe(200);
        expect(daCherry.body.data).toMatchObject({ papel: 'consignante', origem: null, empresa_parceira: { nome: S.nome } });
        expect(daCherry.body.data.itens.every((i) => i.produto_id === C.brinco)).toBe(true);
        expect(JSON.stringify(daCherry.body.data)).not.toContain('custo');

        expect((await get(X, `/consignacao/devolucoes/${S.dev1}`)).status).toBe(404);
        expect((await get(X, '/consignacao/devolucoes')).body.data.items).toEqual([]);
        expect((await get(C, '/consignacao/devolucoes?status=pendente')).body.data.items.map((d) => [d.id, d.totais.pecas])).toEqual([[S.dev1, 2]]);
    });

    test('com devolução a caminho o vínculo não se encerra', async () => {
        expect((await post(C, `/consignacao/vinculos/${C.vinculoId}/encerrar`, { motivo: 'fim' })).status).toBe(409);
    });
});

describe('desfazer', () => {
    test('papéis: o salão não recebe nem recusa; a Cherry não cancela', async () => {
        expect((await post(S, `/consignacao/devolucoes/${S.dev1}/receber`)).status).toBe(404);
        expect((await post(S, `/consignacao/devolucoes/${S.dev1}/recusar`, { motivo: 'nada' })).status).toBe(404);
        expect((await post(C, `/consignacao/devolucoes/${S.dev1}/cancelar`, { motivo: 'nada' })).status).toBe(404);
    });

    test('Cherry recusa: as peças voltam ao salão e às remessas de origem', async () => {
        expect((await post(C, `/consignacao/devolucoes/${S.dev1}/recusar`, {})).status).toBe(400);
        const res = await post(C, `/consignacao/devolucoes/${S.dev1}/recusar`, { motivo: 'peças não chegaram' });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'recusada', resolvida_pela: 'consignante', motivo: 'peças não chegaram' });
        expect(await saldo(S, S.brinco, S.centralId)).toBe(3);
        expect(await baixadas()).toBe(1);
        expect((await post(C, `/consignacao/devolucoes/${S.dev1}/receber`)).status).toBe(409);
    });

    test('salão cancela a própria devolução pendente', async () => {
        const nova = await devolver([{ produto_id: S.brinco, quantidade: 1 }]);
        const res = await post(S, `/consignacao/devolucoes/${nova.body.data.id}/cancelar`, { motivo: 'cliente quis' });
        expect(res.status).toBe(200);
        expect(res.body.data.status).toBe('cancelada');
        expect(await saldo(S, S.brinco, S.centralId)).toBe(3);
        expect(await baixadas()).toBe(1);
    });
});

describe('receber', () => {
    test('Cherry recebe na Central: sai do consignado, entra na Central, numa transação', async () => {
        const dev = await devolver([{ produto_id: S.brinco, quantidade: 3 }]);
        expect(dev.status).toBe(201);
        const id = dev.body.data.id;

        // Destino precisa ser Central ou maleta da própria Cherry.
        expect((await post(C, `/consignacao/devolucoes/${id}/receber`, { destino_local_id: C.consignadoId })).status).toBe(400);
        expect((await post(C, `/consignacao/devolucoes/${id}/receber`, { destino_local_id: S.centralId })).status).toBe(400);

        const centralAntes = await saldo(C, C.brinco, C.centralId);
        const res = await post(C, `/consignacao/devolucoes/${id}/receber`);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'recebida', destino: { id: C.centralId } });
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(0);
        expect(await saldo(C, C.brinco, C.centralId)).toBe(centralAntes + 3);
        expect(await saldo(S, S.brinco, S.centralId)).toBe(0);
        expect(await baixadas()).toBe(4);

        const movs = (await db.query(
            `SELECT tipo, quantidade, local_id FROM movimentacoes_estoque WHERE empresa_id = $1 AND produto_id = $2 AND motivo LIKE $3 ORDER BY id`,
            [C.empresaId, C.brinco, `%devolução #${id}%`]
        )).rows;
        expect(movs).toEqual([
            { tipo: 'saida', quantidade: 3, local_id: C.consignadoId },
            { tipo: 'entrada', quantidade: 3, local_id: C.centralId }
        ]);
        expect((await get(C, `/consignacao/vinculos/${C.vinculoId}/resumo`)).body.data).toMatchObject({ pecas_em_devolucao: 0 });
    });

    test('sem peças com o salão, o que ainda segura o encerramento é a venda não acertada', async () => {
        const colar = await devolver([{ produto_id: (await um(`SELECT id FROM produtos WHERE empresa_id = $1 AND consignacao_produto_origem_id = $2`, [S.empresaId, C.colar])).id, quantidade: 1 }]);
        expect((await post(C, `/consignacao/devolucoes/${colar.body.data.id}/receber`)).status).toBe(200);

        const enc = await post(C, `/consignacao/vinculos/${C.vinculoId}/encerrar`, { motivo: 'fim' });
        expect(enc.status).toBe(409);
        expect(enc.body.message).toContain('não acertadas');
    });
});

describe('relatórios de estoque do salão', () => {
    test('peça consignada aparece nas unidades, mas não entra no valor de custo do salão', async () => {
        await db.query(
            `INSERT INTO produtos (empresa_id, nome, sku, custo, estoque_atual) VALUES ($1, $2, $3, 10, 4)`,
            [S.empresaId, `Camiseta ${sufixo}`, `PROPRIO-${sufixo}`]
        );
        // As devoluções acima já esvaziaram o consignado: devolve 2 peças ao saldo para o relatório ter o que somar.
        await db.query('UPDATE produtos SET estoque_atual = 2 WHERE id = $1 AND empresa_id = $2', [S.brinco, S.empresaId]);
        const res = await get(S, '/relatorios/inventario');
        expect(res.status).toBe(200);
        const { totais, items } = res.body.data;
        expect(totais.valor_custo).toBe(40);
        expect(totais.unidades).toBe(6);

        const consignados = items.filter((i) => i.consignado);
        expect(consignados.length).toBeGreaterThan(0);
        expect(consignados.every((i) => i.valor_custo === 0)).toBe(true);
        expect(items.find((i) => i.nome.startsWith('Camiseta'))).toMatchObject({ valor_custo: 40 });
        expect(items.find((i) => i.nome.startsWith('Camiseta'))).not.toHaveProperty('consignado');
    });
});
