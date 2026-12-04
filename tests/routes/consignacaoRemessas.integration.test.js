// Integração de verdade (Postgres da CI/dev): remessa de consignação (migration 141).
// C = consignante (Cherry), S = consignatária (salão), X = terceira empresa.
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

async function criarEmpresa(alvo, rotulo, funcionalidades) {
    alvo.nome = `Teste Remessa ${rotulo} ${sufixo}`;
    alvo.empresaId = registro.registrar((await um(`INSERT INTO empresas (nome, status) VALUES ($1, 'ativa') RETURNING id`, [alvo.nome])).id);
    alvo.centralId = (await um(`INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'central', 'Central') RETURNING id`, [alvo.empresaId])).id;
    alvo.transitoId = (await um(`INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'transito', 'Em trânsito') RETURNING id`, [alvo.empresaId])).id;
    await db.query(
        `INSERT INTO empresa_planos (empresa_id, plano_id, vigencia_inicio, justificativa, responsavel)
         SELECT $1, id, (NOW() AT TIME ZONE 'America/Sao_Paulo')::date, 'teste', 'teste' FROM planos_comerciais WHERE codigo = 'basico'`,
        [alvo.empresaId]
    );
    for (const f of funcionalidades) {
        await db.query(
            `INSERT INTO empresa_funcionalidades (empresa_id, funcionalidade, ligada, justificativa, responsavel) VALUES ($1, $2, true, 'teste', 'teste')`,
            [alvo.empresaId, f]
        );
    }
    alvo.canalId = (await um(`INSERT INTO canais_venda (empresa_id, nome) VALUES ($1, 'Balcão') RETURNING id`, [alvo.empresaId])).id;
    alvo.u.admin = { id: (await um(
        `INSERT INTO usuarios (empresa_id, nome, email, senha, papel, ativo) VALUES ($1, $2, $3, $4, 'admin', true) RETURNING id`,
        [alvo.empresaId, `admin ${sufixo}`, `admin-${alvo.empresaId}-${sufixo}@teste.invalid`, SENHA_HASH]
    )).id, papel: 'admin' };
}

const auth = (alvo) => ({ Authorization: `Bearer ${makeToken({ id: alvo.u.admin.id, role: 'admin', empresa_id: alvo.empresaId, tv: 0 })}` });
const post = (alvo, caminho, corpo) => request(app).post(caminho).set(auth(alvo)).send(corpo ?? {});
const get = (alvo, caminho) => request(app).get(caminho).set(auth(alvo));

async function produto(alvo, { nome, custo, preco, saldos, codigo, rastreado = false }) {
    const total = Object.values(saldos).reduce((a, b) => a + b, 0);
    const { id } = await um(
        `INSERT INTO produtos (empresa_id, nome, sku, categoria, custo, estoque_atual, rastreia_unidade)
         VALUES ($1, $2, $3, 'Brincos', $4, $5, $6) RETURNING id`,
        [alvo.empresaId, `${nome} ${sufixo}`, `BRZ-26-${nome}`, custo, total, rastreado]
    );
    for (const [localId, saldo] of Object.entries(saldos)) {
        await db.query('INSERT INTO estoque_locais (produto_id, local_id, empresa_id, saldo) VALUES ($1, $2, $3, $4)', [id, Number(localId), alvo.empresaId, saldo]);
    }
    if (preco) {
        await db.query(
            `INSERT INTO precos_produto (empresa_id, produto_id, canal_id, preco_venda, markup_percentual, margem_percentual) VALUES ($1, $2, $3, $4, 200, 66.67)`,
            [alvo.empresaId, id, alvo.canalId, preco]
        );
    }
    if (codigo) {
        await db.query(`INSERT INTO produtos_codigos (empresa_id, produto_id, codigo, tipo, principal) VALUES ($1, $2, $3, 'INTERNO', true)`, [alvo.empresaId, id, codigo]);
    }
    return id;
}

const saldo = async (alvo, produtoId, localId) =>
    (await db.query('SELECT saldo FROM estoque_locais WHERE empresa_id = $1 AND produto_id = $2 AND local_id = $3', [alvo.empresaId, produtoId, localId])).rows[0]?.saldo ?? 0;

const codigoCherry = `CHR${sufixo}`;
const codigoColidente = `COL${sufixo}`;

beforeAll(async () => {
    // A consignante é registrada por último: a limpeza roda ao contrário e ela sai primeiro.
    await criarEmpresa(S, 'Salao', ['consignacao']);
    await criarEmpresa(X, 'Terceira', ['consignacao']);
    await criarEmpresa(C, 'Cherry', ['consignacao', 'maletas']);

    C.maletaSalao = (await um(`INSERT INTO locais_estoque (empresa_id, tipo, nome, usuario_id) VALUES ($1, 'maleta', 'Maleta Salão', $2) RETURNING id`, [C.empresaId, C.u.admin.id])).id;
    C.brinco = await produto(C, { nome: 'Brinco', custo: 40, preco: 120, saldos: { [C.maletaSalao]: 5 }, codigo: codigoCherry });
    C.colar = await produto(C, { nome: 'Colar', custo: 50, saldos: { [C.centralId]: 3 } });
    C.anel = await produto(C, { nome: 'Anel', custo: 30, preco: 90, saldos: { [C.centralId]: 2 }, codigo: codigoColidente });
    C.relogio = await produto(C, { nome: 'Relogio', custo: 100, preco: 300, saldos: { [C.centralId]: 1 }, rastreado: true });

    // Produto PRÓPRIO do salão com o mesmo código de barras do anel da Cherry: o código não pode ser copiado.
    S.proprio = await produto(S, { nome: 'Pomada', custo: 10, preco: 35, saldos: { [S.centralId]: 4 }, codigo: codigoColidente });

    const convite = await post(C, '/consignacao/vinculos', { comissao_pct: 15 });
    await post(S, '/consignacao/convites/aceitar', { codigo: convite.body.data.codigo });
    C.vinculoId = convite.body.data.vinculo.id;
    C.consignadoId = (await um('SELECT local_id FROM vinculos_consignacao WHERE id = $1', [C.vinculoId])).local_id;
});

afterAll(async () => {
    // Consignação liga as duas empresas nos dois sentidos (produto do salão → vínculo da Cherry; item da remessa → produto
    // do salão): desfaz essas pontes antes da limpeza por empresa.
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL vertumno.limpeza_teste = 'on'`);
        await client.query('DELETE FROM remessa_consignacao_itens WHERE empresa_id = $1', [C.empresaId]);
        await client.query('DELETE FROM remessas_consignacao WHERE empresa_id = $1', [C.empresaId]);
        for (const tabela of ['produtos_codigos', 'precos_produto', 'movimentacoes_estoque', 'estoque_locais']) {
            await client.query(
                `DELETE FROM ${tabela} WHERE empresa_id = $1 AND produto_id IN (SELECT id FROM produtos WHERE empresa_id = $1 AND origem = 'consignado')`,
                [S.empresaId]
            );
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

describe('criar remessa (consignante)', () => {
    test('validações: sem preço, rastreio por unidade, origem inválida e local de outra empresa', async () => {
        const semPreco = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.centralId, itens: [{ produto_id: C.colar, quantidade: 1 }] });
        expect(semPreco.status).toBe(409);
        expect(semPreco.body.message).toContain('Informe o preço de referência');

        const rastreado = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.centralId, itens: [{ produto_id: C.relogio, quantidade: 1 }] });
        expect(rastreado.status).toBe(409);

        const doConsignado = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.consignadoId, itens: [{ produto_id: C.brinco, quantidade: 1 }] });
        expect(doConsignado.status).toBe(409);

        const deOutraEmpresa = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: S.centralId, itens: [{ produto_id: C.brinco, quantidade: 1 }] });
        expect(deOutraEmpresa.status).toBe(404);

        const produtoDoSalao = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.centralId, itens: [{ produto_id: S.proprio, quantidade: 1 }] });
        expect(produtoDoSalao.status).toBe(404);

        // A consignatária não cria remessa no vínculo em que ela recebe.
        expect((await post(S, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: S.centralId, itens: [{ produto_id: S.proprio, quantidade: 1 }] })).status).toBe(404);
        // Saldo insuficiente na origem.
        expect((await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.maletaSalao, itens: [{ produto_id: C.brinco, quantidade: 6 }] })).status).toBe(409);
    });

    test('cria pendente, congela referência/comissão/repasse e põe as peças em trânsito', async () => {
        const res = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, {
            origem_local_id: C.maletaSalao,
            itens: [{ produto_id: C.brinco, quantidade: 2 }, { produto_id: C.colar, quantidade: 1, preco_referencia: 150 }],
            observacao: 'Primeira maleta'
        });
        expect(res.status).toBe(409); // o colar não está na maleta: a origem é uma só por remessa, e nada é gravado
        expect(await saldo(C, C.brinco, C.maletaSalao)).toBe(5);

        const ok = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, {
            origem_local_id: C.maletaSalao,
            itens: [{ produto_id: C.brinco, quantidade: 2 }],
            observacao: 'Primeira maleta'
        });
        expect(ok.status).toBe(201);
        C.remessa1 = ok.body.data.id;
        expect(ok.body.data).toMatchObject({
            papel: 'consignante',
            status: 'pendente',
            origem: { id: C.maletaSalao, nome: 'Maleta Salão' },
            empresa_parceira: { nome: S.nome },
            itens: [{ produto_id: C.brinco, sku: 'BRZ-26-Brinco', quantidade: 2, preco_referencia: 120, comissao_pct: 15, valor_repasse: 102, subtotal_referencia: 240, subtotal_repasse: 204 }],
            totais: { pecas: 2, total_referencia: 240, total_repasse: 204 }
        });
        expect(await saldo(C, C.brinco, C.maletaSalao)).toBe(3);
        expect(await saldo(C, C.brinco, C.transitoId)).toBe(2);
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(0);
    });
});

describe('o que cada ponta vê', () => {
    test('a consignatária vê nome, referência, comissão e repasse; nunca custo, SKU, origem ou ids da consignante', async () => {
        const res = await get(S, `/consignacao/remessas/${C.remessa1}`);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            papel: 'consignataria',
            status: 'pendente',
            origem: null,
            empresa_parceira: { nome: C.nome },
            itens: [{ nome: `Brinco ${sufixo}`, quantidade: 2, preco_referencia: 120, comissao_pct: 15, valor_repasse: 102, produto_id: null }]
        });
        const json = JSON.stringify(res.body.data);
        for (const proibido of ['"custo"', '"sku"', 'BRZ-26', `"produto_id":${C.brinco}`]) expect(json).not.toContain(proibido);
    });

    test('terceira empresa não vê nem responde; a consignante não aceita a própria remessa', async () => {
        expect((await get(X, `/consignacao/remessas/${C.remessa1}`)).status).toBe(404);
        expect((await post(X, `/consignacao/remessas/${C.remessa1}/aceitar`)).status).toBe(404);
        expect((await post(C, `/consignacao/remessas/${C.remessa1}/aceitar`)).status).toBe(404);
        expect((await post(S, `/consignacao/remessas/${C.remessa1}/cancelar`, { motivo: 'tentativa' })).status).toBe(404);
        expect((await get(X, '/consignacao/remessas')).body.data.items).toEqual([]);
    });

    test('a transferência da remessa e o local consignado não se mexem pela tela de Transferências', async () => {
        const { transferencia_id } = await um('SELECT transferencia_id FROM remessas_consignacao WHERE id = $1', [C.remessa1]);
        const aceitar = await post(C, `/estoque/transferencias/${transferencia_id}/aceitar`);
        expect(aceitar.status).toBe(409);
        expect(aceitar.body.message).toContain('remessa de consignação');
        expect((await post(C, `/estoque/transferencias/${transferencia_id}/cancelar`, { motivo: 'por fora' })).status).toBe(409);

        const manual = await post(C, '/estoque/transferencias', { origem_local_id: C.centralId, destino_local_id: C.consignadoId, itens: [{ produto_id: C.colar, quantidade: 1 }] });
        expect(manual.status).toBe(409);
        expect(manual.body.message).toContain('consignação ativa');
    });
});

describe('aceite (consignatária)', () => {
    test('aceitar cria o produto de terceiro no salão, com custo = repasse, preço inicial = referência e a etiqueta da Cherry', async () => {
        const res = await post(S, `/consignacao/remessas/${C.remessa1}/aceitar`);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'aceita', resolvida_pela: 'consignataria', avisos: [] });
        const produtoSalao = res.body.data.itens[0].produto_id;
        expect(produtoSalao).toEqual(expect.any(Number));
        S.brinco = produtoSalao;

        const p = await um('SELECT empresa_id, nome, sku, custo::float8 AS custo, origem, consignacao_vinculo_id, consignacao_produto_origem_id, estoque_atual FROM produtos WHERE id = $1', [produtoSalao]);
        expect(p).toEqual({
            empresa_id: S.empresaId, nome: `Brinco ${sufixo}`, sku: `CONS${C.vinculoId}-${C.brinco}`, custo: 102,
            origem: 'consignado', consignacao_vinculo_id: C.vinculoId, consignacao_produto_origem_id: C.brinco, estoque_atual: 2
        });
        // 120 / 102 − 1 = 17,65% de markup; (120 − 102) / 120 = 15% de margem.
        expect(await um('SELECT preco_venda::float8 AS preco, markup_percentual::float8 AS markup, margem_percentual::float8 AS margem FROM precos_produto WHERE empresa_id = $1 AND produto_id = $2', [S.empresaId, produtoSalao]))
            .toEqual({ preco: 120, markup: 17.65, margem: 15 });
        expect(await um('SELECT codigo, principal FROM produtos_codigos WHERE empresa_id = $1 AND produto_id = $2', [S.empresaId, produtoSalao]))
            .toEqual({ codigo: codigoCherry, principal: true });
        expect(await saldo(S, produtoSalao, S.centralId)).toBe(2);
        expect(await um(`SELECT origem, motivo FROM movimentacoes_estoque WHERE empresa_id = $1 AND produto_id = $2`, [S.empresaId, produtoSalao]))
            .toEqual({ origem: 'consignacao', motivo: `Consignação: remessa #${C.remessa1}` });

        // Na Cherry: a transferência fecha e as peças estão no consignado.
        expect(await saldo(C, C.brinco, C.transitoId)).toBe(0);
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(2);
        expect((await um('SELECT t.status FROM transferencias_estoque t JOIN remessas_consignacao r ON r.transferencia_id = t.id WHERE r.id = $1', [C.remessa1])).status).toBe('concluida');
        expect((await post(S, `/consignacao/remessas/${C.remessa1}/aceitar`)).status).toBe(409);
    });

    test('reposição do mesmo produto reaproveita o produto do salão: custo vira o novo repasse, o preço dele não muda', async () => {
        const nova = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, {
            origem_local_id: C.maletaSalao, itens: [{ produto_id: C.brinco, quantidade: 1, preco_referencia: 130 }]
        });
        expect(nova.status).toBe(201);
        expect(nova.body.data.itens[0]).toMatchObject({ preco_referencia: 130, valor_repasse: 110.5 }); // 130 × 0,85

        const res = await post(S, `/consignacao/remessas/${nova.body.data.id}/aceitar`);
        expect(res.status).toBe(200);
        expect(res.body.data.itens[0].produto_id).toBe(S.brinco);
        expect((await um('SELECT custo::float8 AS custo, estoque_atual FROM produtos WHERE id = $1', [S.brinco]))).toEqual({ custo: 110.5, estoque_atual: 3 });
        expect((await db.query('SELECT 1 FROM precos_produto WHERE empresa_id = $1 AND produto_id = $2', [S.empresaId, S.brinco])).rows).toHaveLength(1);
        expect(await saldo(C, C.brinco, C.consignadoId)).toBe(3);
    });

    test('código de barras que colide com um produto do salão não é copiado e vira aviso', async () => {
        const nova = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, {
            origem_local_id: C.centralId, itens: [{ produto_id: C.anel, quantidade: 1 }, { produto_id: C.colar, quantidade: 2, preco_referencia: 150 }]
        });
        expect(nova.status).toBe(201);
        expect(nova.body.data.totais).toEqual({ pecas: 3, total_referencia: 390, total_repasse: 331.5 }); // 90 + 2×150; 76,50 + 2×127,50

        const res = await post(S, `/consignacao/remessas/${nova.body.data.id}/aceitar`);
        expect(res.status).toBe(200);
        expect(res.body.data.avisos).toEqual([expect.stringContaining('código de barras')]);
        const anelSalao = res.body.data.itens.find((i) => i.nome.startsWith('Anel')).produto_id;
        expect((await db.query('SELECT 1 FROM produtos_codigos WHERE empresa_id = $1 AND produto_id = $2', [S.empresaId, anelSalao])).rows).toHaveLength(0);
        // O código continua sendo do produto próprio do salão.
        expect((await um('SELECT produto_id FROM produtos_codigos WHERE empresa_id = $1 AND codigo = $2', [S.empresaId, codigoColidente])).produto_id).toBe(S.proprio);
    });
});

describe('recusa e cancelamento', () => {
    test('a consignatária recusa: as peças voltam à origem na Cherry e nada entra no salão', async () => {
        const nova = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.maletaSalao, itens: [{ produto_id: C.brinco, quantidade: 1 }] });
        const antesSalao = await saldo(S, S.brinco, S.centralId);

        expect((await post(S, `/consignacao/remessas/${nova.body.data.id}/recusar`, {})).status).toBe(400);
        const res = await post(S, `/consignacao/remessas/${nova.body.data.id}/recusar`, { motivo: 'peças repetidas' });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'recusada', resolvida_pela: 'consignataria', motivo_resolucao: 'peças repetidas' });
        expect(await saldo(C, C.brinco, C.maletaSalao)).toBe(2);
        expect(await saldo(C, C.brinco, C.transitoId)).toBe(0);
        expect(await saldo(S, S.brinco, S.centralId)).toBe(antesSalao);
    });

    test('a consignante cancela antes da resposta; depois disso ninguém mais responde', async () => {
        const nova = await post(C, `/consignacao/vinculos/${C.vinculoId}/remessas`, { origem_local_id: C.maletaSalao, itens: [{ produto_id: C.brinco, quantidade: 1 }] });
        const res = await post(C, `/consignacao/remessas/${nova.body.data.id}/cancelar`, { motivo: 'enviei errado' });

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'cancelada', resolvida_pela: 'consignante' });
        expect(await saldo(C, C.brinco, C.maletaSalao)).toBe(2);
        expect((await post(S, `/consignacao/remessas/${nova.body.data.id}/aceitar`)).status).toBe(409);
        expect((await post(C, `/consignacao/remessas/${nova.body.data.id}/cancelar`, { motivo: 'de novo' })).status).toBe(409);
    });

    test('listas: cada ponta vê as remessas do vínculo, com totais', async () => {
        const daCherry = await get(C, `/consignacao/remessas?vinculo_id=${C.vinculoId}`);
        const doSalao = await get(S, '/consignacao/remessas?status=aceita');

        expect(daCherry.body.data.total).toBe(5);
        expect(doSalao.body.data.items).toHaveLength(3);
        expect(doSalao.body.data.items.every((r) => r.papel === 'consignataria' && r.origem === null && r.totais.pecas > 0)).toBe(true);
    });

    test('com peças no consignado o vínculo não se encerra', async () => {
        expect((await post(C, `/consignacao/vinculos/${C.vinculoId}/encerrar`, { motivo: 'fim' })).status).toBe(409);
    });
});
