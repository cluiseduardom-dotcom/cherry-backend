// Integração de verdade (Postgres da CI/dev): eventos de consignação (migration 142) — venda, estorno e perda de peças
// consignadas no estoque da consignatária, com a baixa espelhada na consignante. C = Cherry (consignante), S = salão.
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

const um = async (sql, params) => (await db.query(sql, params)).rows[0];

async function criarEmpresa(alvo, rotulo) {
    alvo.nome = `Teste Vendas Consig ${rotulo} ${sufixo}`;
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

const saldo = async (alvo, produtoId, localId) =>
    (await db.query('SELECT saldo FROM estoque_locais WHERE empresa_id = $1 AND produto_id = $2 AND local_id = $3', [alvo.empresaId, produtoId, localId])).rows[0]?.saldo ?? 0;

async function remessa(itens) {
    const r = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.centralId, itens });
    expect(r.status).toBe(201);
    const a = await post(S, `/consignacao/remessas/${r.body.data.id}/aceitar`);
    expect(a.status).toBe(200);
    return a.body.data;
}

async function vender(produtoId, quantidade, total) {
    const res = await post(S, '/vendas', { itens: [{ produto_id: produtoId, quantidade }], pagamentos: [{ forma_pagamento: 'dinheiro', valor: total }] });
    return res;
}

const eventosDaVenda = async (vendaId) =>
    (await db.query(
        `SELECT tipo, quantidade, valor_repasse::float8 AS repasse, valor_devido::float8 AS devido, preco_praticado::float8 AS praticado
         FROM consignacao_eventos WHERE empresa_consignataria_id = $1 AND venda_id = $2 ORDER BY id`,
        [S.empresaId, vendaId]
    )).rows;

beforeAll(async () => {
    await criarEmpresa(S, 'Salao');
    await criarEmpresa(C, 'Cherry');

    C.brinco = await produtoCherry('Brinco', 40, 120, 10);
    C.colar = await produtoCherry('Colar', 66.67, 200, 5);

    const convite = await post(C, '/consignacao/vinculos', { comissao_pct: 15 });
    await post(S, '/consignacao/convites/aceitar', { codigo: convite.body.data.codigo });
    C.vinculoId = convite.body.data.vinculo.id;
    C.consignadoId = (await um('SELECT local_id FROM vinculos_consignacao WHERE id = $1', [C.vinculoId])).local_id;

    // Duas remessas do brinco com referências diferentes (120 e 130) e uma do colar: o FIFO tem de respeitar a ordem.
    const r1 = await remessa([{ produto_id: C.brinco, quantidade: 2 }, { produto_id: C.colar, quantidade: 2 }]);
    await remessa([{ produto_id: C.brinco, quantidade: 1, preco_referencia: 130 }]);
    S.brinco = r1.itens.find((i) => i.nome.startsWith('Brinco')).produto_id;
    S.colar = r1.itens.find((i) => i.nome.startsWith('Colar')).produto_id;
});

afterAll(async () => {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL vertumno.limpeza_teste = 'on'`);
        await client.query('DELETE FROM consignacao_eventos WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM remessa_consignacao_itens WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM remessas_consignacao WHERE empresa_id = $1', [C.empresaId]);
        // Vendas do salão e tudo o que delas depende saem na limpeza normal do salão; aqui só o que referencia produto consignado.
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

describe('venda no parceiro', () => {
    test('vender 3 brincos consome as remessas em ordem (FIFO) e baixa o consignado da Cherry na mesma transação', async () => {
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(3);

        const res = await vender(S.brinco, 3, 360);
        expect(res.status).toBe(201);
        S.venda1 = res.body.data.id;

        // 2 peças da 1ª remessa (repasse 102) e 1 da 2ª (repasse 110,50); preço praticado = o do salão (120).
        expect(await eventosDaVenda(S.venda1)).toEqual([
            { tipo: 'venda', quantidade: 2, repasse: 102, devido: 204, praticado: 120 },
            { tipo: 'venda', quantidade: 1, repasse: 110.5, devido: 110.5, praticado: 120 }
        ]);
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(0);
        expect(await saldo(S, S.brinco, S.centralId)).toBe(0);
    });

    test('tempo real: a Cherry vê peça, preço do salão e repasse; o salão vê também o número da venda dele', async () => {
        const daCherry = await get(C, `/consignacao/eventos?vinculo_id=${C.vinculoId}`);
        expect(daCherry.status).toBe(200);
        expect(daCherry.body.data.items[0]).toMatchObject({
            papel: 'consignante', tipo: 'venda', nome: `Brinco ${sufixo}`, preco_praticado: 120, venda_id: null,
            empresa_parceira: { nome: S.nome }, acertado: false
        });
        expect(JSON.stringify(daCherry.body.data)).not.toContain('"custo"');

        const doSalao = await get(S, '/consignacao/eventos');
        expect(doSalao.body.data.items.every((e) => e.venda_id === S.venda1 && e.papel === 'consignataria')).toBe(true);

        const resumo = await get(C, `/consignacao/vinculos/${C.vinculoId}/resumo`);
        // Com o parceiro: 2 colares × repasse 170 = 340. Devido: 204 + 110,50.
        expect(resumo.body.data).toEqual({
            vinculo_id: C.vinculoId, papel: 'consignante', pecas_com_parceiro: 2, valor_repasse_com_parceiro: 340,
            pecas_vendidas: 3, pecas_perdidas: 0, pecas_em_devolucao: 0, devido_em_aberto: 314.5, devido_em_acerto: 0, devido_total: 314.5,
            acertos_pendentes: 0, acertos_a_receber: 0, pecas_paradas: 0
        });
    });

    test('se a Cherry não tiver as peças no consignado (divergência), a venda do salão é recusada e nada é gravado', async () => {
        await db.query('UPDATE estoque_locais SET saldo = 0 WHERE empresa_id = $1 AND produto_id = $2 AND local_id = $3', [C.empresaId, C.colar, C.consignadoId]);
        const antes = await saldo(S, S.colar, S.centralId);

        const res = await vender(S.colar, 1, 200);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain('não confere');
        expect(await saldo(S, S.colar, S.centralId)).toBe(antes);
        expect((await db.query('SELECT 1 FROM consignacao_eventos WHERE produto_consignatario_id = $1', [S.colar])).rows).toHaveLength(0);

        await db.query('UPDATE estoque_locais SET saldo = 2 WHERE empresa_id = $1 AND produto_id = $2 AND local_id = $3', [C.empresaId, C.colar, C.consignadoId]);
    });
});

describe('cancelamento da venda', () => {
    test('dentro do prazo: estorna os eventos e devolve as peças nas duas pontas', async () => {
        const res = await request(app).patch(`/vendas/${S.venda1}/cancelar`).set(auth(S)).send({ motivo: 'cliente devolveu' });
        expect(res.status).toBe(200);

        const eventos = await eventosDaVenda(S.venda1);
        expect(eventos.filter((e) => e.tipo === 'estorno')).toEqual([
            { tipo: 'estorno', quantidade: 2, repasse: 102, devido: -204, praticado: 120 },
            { tipo: 'estorno', quantidade: 1, repasse: 110.5, devido: -110.5, praticado: 120 }
        ]);
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(3);
        expect(await saldo(S, S.brinco, S.centralId)).toBe(3);
        expect((await um(`SELECT SUM(quantidade_baixada)::int AS b FROM remessa_consignacao_itens WHERE produto_consignatario_id = $1`, [S.brinco])).b).toBe(0);
        expect((await get(C, `/consignacao/vinculos/${C.vinculoId}/resumo`)).body.data).toMatchObject({ pecas_vendidas: 0, devido_em_aberto: 0, pecas_com_parceiro: 5 });
    });

    test('fora do prazo: o cancelamento é recusado e o repasse continua devido', async () => {
        const res = await vender(S.brinco, 1, 120);
        expect(res.status).toBe(201);
        await db.query('UPDATE vinculos_consignacao SET prazo_devolucao_dias = 0 WHERE id = $1', [C.vinculoId]);
        await db.query(`UPDATE vendas SET data = NOW() - INTERVAL '2 days' WHERE id = $1`, [res.body.data.id]);

        const cancel = await request(app).patch(`/vendas/${res.body.data.id}/cancelar`).set(auth(S)).send({ motivo: 'cliente devolveu' });
        expect(cancel.status).toBe(409);
        expect(cancel.body.message).toContain('prazo de devolução');
        expect((await um('SELECT status FROM vendas WHERE id = $1', [res.body.data.id])).status).toBe('finalizada');
        expect(await eventosDaVenda(res.body.data.id)).toEqual([{ tipo: 'venda', quantidade: 1, repasse: 102, devido: 102, praticado: 120 }]);

        await db.query('UPDATE vinculos_consignacao SET prazo_devolucao_dias = 7 WHERE id = $1', [C.vinculoId]);
    });
});

describe('perda e entradas', () => {
    test('saída avulsa (perda) de peça consignada vira evento de perda pela referência cheia', async () => {
        const res = await post(S, `/produtos/${S.colar}/movimentacoes`, { tipo: 'saida', quantidade: 1, motivo_codigo: 'perda' });
        expect(res.status).toBe(201);

        const perda = await um(
            `SELECT quantidade, preco_referencia::float8 AS ref, valor_devido::float8 AS devido, movimentacao_id FROM consignacao_eventos
             WHERE produto_consignatario_id = $1 AND tipo = 'perda'`,
            [S.colar]
        );
        expect(perda).toMatchObject({ quantidade: 1, ref: 200, devido: 200 });
        expect(perda.movimentacao_id).toEqual(expect.any(Number));
        expect(await saldo(C, C.colar, C.consignadoId)).toBe(1);
        expect(await saldo(S, S.colar, S.centralId)).toBe(1);
    });

    test('peça consignada não entra por entrada avulsa nem por ajuste para mais', async () => {
        const entrada = await post(S, `/produtos/${S.colar}/movimentacoes`, { tipo: 'entrada', quantidade: 1, motivo_codigo: 'recebimento_sem_compra', observacao: 'achei uma' });
        expect(entrada.status).toBe(409);
        expect(entrada.body.message).toContain('remessa');

        const ajuste = await post(S, `/produtos/${S.colar}/movimentacoes`, { tipo: 'ajuste', quantidade: 5, motivo_codigo: 'contagem' });
        expect(ajuste.status).toBe(409);
        expect(await saldo(S, S.colar, S.centralId)).toBe(1);
    });

    test('ajuste para menos (contagem) também é perda', async () => {
        const res = await post(S, `/produtos/${S.colar}/movimentacoes`, { tipo: 'ajuste', quantidade: 0, motivo_codigo: 'contagem' });
        expect(res.status).toBe(201);
        expect((await um(`SELECT COUNT(*)::int AS n, SUM(valor_devido)::float8 AS devido FROM consignacao_eventos WHERE produto_consignatario_id = $1 AND tipo = 'perda'`, [S.colar])))
            .toEqual({ n: 2, devido: 400 });
        expect(await saldo(C, C.colar, C.consignadoId)).toBe(0);
    });

    test('a Cherry não movimenta à mão o local consignado de um vínculo ativo', async () => {
        const res = await post(C, `/produtos/${C.brinco}/movimentacoes`, { tipo: 'saida', quantidade: 1, motivo_codigo: 'perda', local_id: C.consignadoId });
        expect(res.status).toBe(409);
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(2);
    });
});

describe('trilha', () => {
    test('evento é imutável; só o acerto_id pode ser preenchido uma vez', async () => {
        const { id } = await um('SELECT id FROM consignacao_eventos WHERE empresa_id = $1 ORDER BY id LIMIT 1', [C.empresaId]);
        await expect(db.query('UPDATE consignacao_eventos SET quantidade = 99 WHERE id = $1', [id])).rejects.toThrow(/imutável/);
        await expect(db.query('DELETE FROM consignacao_eventos WHERE id = $1', [id])).rejects.toThrow(/imutável/);
    });

    test('com peças com o parceiro o vínculo não se encerra', async () => {
        expect((await post(S, `/consignacao/vinculos/${C.vinculoId}/encerrar`, { motivo: 'fim' })).status).toBe(409);
    });
});
