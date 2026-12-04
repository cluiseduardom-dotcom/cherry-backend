// Integração de verdade (Postgres da CI/dev): vínculo de consignação entre empresas (migration 139).
// C = consignante (dona das peças), S = consignatária (salão), X = terceira empresa, N = sem a funcionalidade.
jest.unmock('../../src/repositories/sessaoRepository');

const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const request = require('supertest');
const db = require('../../src/config/db');
const app = require('../../src/app');
const { makeToken } = require('../helpers/token');
const { criarRegistroDeEmpresas } = require('../helpers/limpezaEmpresasTeste');
const { hashCodigo, normalizarCodigo } = require('../../src/utils/conviteConsignacao');
const { MENSAGEM: SEM_FUNCIONALIDADE } = require('../../src/middlewares/exigirFuncionalidade');

const registro = criarRegistroDeEmpresas(db);
const sufixo = crypto.randomBytes(4).toString('hex');
const SENHA_HASH = bcrypt.hashSync(crypto.randomBytes(10).toString('hex'), 4);

const C = { u: {} };
const S = { u: {} };
const X = { u: {} };
const N = { u: {} };

async function criarEmpresa(alvo, rotulo, { comFuncionalidade = true } = {}) {
    alvo.nome = `Teste Consig ${rotulo} ${sufixo}`;
    const { rows } = await db.query(`INSERT INTO empresas (nome, status) VALUES ($1, 'ativa') RETURNING id`, [alvo.nome]);
    alvo.empresaId = registro.registrar(rows[0].id);
    alvo.centralId = (await db.query(`INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'central', 'Central') RETURNING id`, [alvo.empresaId])).rows[0].id;
    await db.query(`INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'transito', 'Em trânsito')`, [alvo.empresaId]);
    await db.query(
        `INSERT INTO empresa_planos (empresa_id, plano_id, vigencia_inicio, justificativa, responsavel)
         SELECT $1, id, (NOW() AT TIME ZONE 'America/Sao_Paulo')::date, 'teste', 'teste' FROM planos_comerciais WHERE codigo = 'basico'`,
        [alvo.empresaId]
    );
    if (comFuncionalidade) {
        await db.query(
            `INSERT INTO empresa_funcionalidades (empresa_id, funcionalidade, ligada, justificativa, responsavel)
             VALUES ($1, 'consignacao', true, 'teste', 'teste')`,
            [alvo.empresaId]
        );
    }
}

async function criarUsuario(alvo, rotulo, papel) {
    const { rows } = await db.query(
        `INSERT INTO usuarios (empresa_id, nome, email, senha, papel, ativo) VALUES ($1, $2, $3, $4, $5, true) RETURNING id`,
        [alvo.empresaId, `${rotulo} ${sufixo}`, `${rotulo}-${alvo.empresaId}-${sufixo}@teste.invalid`, SENHA_HASH, papel]
    );
    alvo.u[rotulo] = { id: rows[0].id, papel };
}

const auth = (alvo, rotulo = 'admin') => ({
    Authorization: `Bearer ${makeToken({ id: alvo.u[rotulo].id, role: alvo.u[rotulo].papel, empresa_id: alvo.empresaId, tv: 0 })}`
});
const post = (alvo, caminho, corpo, rotulo) => request(app).post(`/consignacao${caminho}`).set(auth(alvo, rotulo)).send(corpo ?? {});
const get = (alvo, caminho, rotulo) => request(app).get(`/consignacao${caminho}`).set(auth(alvo, rotulo));

const vinculoDb = async (id) => (await db.query('SELECT * FROM vinculos_consignacao WHERE id = $1', [id])).rows[0];
const criarConvite = (corpo = { comissao_pct: 15 }) => post(C, '/vinculos', corpo);

beforeAll(async () => {
    // Ordem de registro: a limpeza roda ao contrário, e a consignante (dona dos vínculos) tem de sair primeiro.
    await criarEmpresa(S, 'Salao');
    await criarEmpresa(X, 'Terceira');
    await criarEmpresa(N, 'SemFunc', { comFuncionalidade: false });
    await criarEmpresa(C, 'Cherry');
    for (const alvo of [C, S, X, N]) await criarUsuario(alvo, 'admin', 'admin');
    await criarUsuario(C, 'vendedor', 'vendedor');
    await criarUsuario(S, 'vendedor', 'vendedor');
});

afterAll(async () => {
    try {
        await registro.limpar();
    } finally {
        await db.end();
    }
});

describe('acesso', () => {
    test('sem a funcionalidade `consignacao` a rota é barrada, mesmo para admin', async () => {
        const res = await get(N, '/vinculos');
        expect(res.status).toBe(403);
        expect(res.body.message).toBe(SEM_FUNCIONALIDADE);
    });

    test('só administrador: vendedor recebe 403 nas duas pontas', async () => {
        expect((await post(C, '/vinculos', { comissao_pct: 15 }, 'vendedor')).status).toBe(403);
        expect((await post(S, '/convites/consultar', { codigo: 'AAAAA-AAAAA' }, 'vendedor')).status).toBe(403);
    });
});

describe('convite → aceite', () => {
    let vinculoId;
    let codigo;

    test('a consignante cria o convite: código só na resposta, padrão 7 dias, mensal, comissão sobre a referência', async () => {
        const res = await criarConvite({ comissao_pct: 15, observacao: 'Joias no balcão' });

        expect(res.status).toBe(201);
        codigo = res.body.data.codigo;
        vinculoId = res.body.data.vinculo.id;
        expect(codigo).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
        expect(res.body.data.vinculo).toMatchObject({
            papel: 'consignante',
            status: 'pendente',
            empresa_parceira: { nome: null },
            condicoes: { comissao_pct: 15, base_comissao: 'referencia', prazo_devolucao_dias: 7, periodicidade_acerto: 'mensal', compartilha_preco_venda: true },
            local: null,
            convite: { expirado: false },
            observacao: 'Joias no balcão'
        });

        const linha = await vinculoDb(vinculoId);
        expect(linha.codigo_convite_hash).toBe(hashCodigo(normalizarCodigo(codigo)));
        expect(JSON.stringify(linha)).not.toContain(codigo.replace('-', ''));
    });

    test('corpo fechado e comissão válida', async () => {
        expect((await criarConvite({ comissao_pct: 100 })).status).toBe(400);
        expect((await criarConvite({ comissao_pct: 15, empresa_consignataria_id: S.empresaId })).status).toBe(400);
    });

    test('a consignatária consulta o convite digitando de qualquer jeito, sem ver ids da consignante', async () => {
        const res = await post(S, '/convites/consultar', { codigo: codigo.toLowerCase().replace('-', ' ') });

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({
            consignante: { nome: C.nome },
            condicoes: { comissao_pct: 15, base_comissao: 'referencia', prazo_devolucao_dias: 7, periodicidade_acerto: 'mensal', compartilha_preco_venda: true },
            observacao: 'Joias no balcão',
            expira_em: expect.any(String)
        });
    });

    test('código errado ou malformado = 404 genérico; o próprio convite = 409', async () => {
        for (const errado of ['ZZZZZ-ZZZZZ', 'abc', '00000-00000']) {
            const res = await post(S, '/convites/consultar', { codigo: errado });
            expect(res.status).toBe(404);
            expect(res.body.message).toBe('Convite inválido ou expirado');
        }
        expect((await post(C, '/convites/consultar', { codigo })).status).toBe(409);
        expect((await post(C, '/convites/aceitar', { codigo })).status).toBe(409);
    });

    test('aceite: vínculo ativo, prazo ajustado à política da consignatária, local consignado criado na consignante', async () => {
        const res = await post(S, '/convites/aceitar', { codigo, prazo_devolucao_dias: 10 });

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            id: vinculoId,
            papel: 'consignataria',
            status: 'ativo',
            empresa_parceira: { nome: C.nome },
            condicoes: { comissao_pct: 15, prazo_devolucao_dias: 10 },
            local: null,
            convite: null
        });

        const linha = await vinculoDb(vinculoId);
        expect(linha).toMatchObject({ status: 'ativo', empresa_consignataria_id: S.empresaId, codigo_convite_hash: null, aceito_por: S.u.admin.id });
        const { rows: [local] } = await db.query('SELECT empresa_id, tipo, nome, ativo FROM locais_estoque WHERE id = $1', [linha.local_id]);
        expect(local).toEqual({ empresa_id: C.empresaId, tipo: 'consignado', nome: `Consignado - ${S.nome}`, ativo: true });
        S.vinculoId = vinculoId;
        S.localNaCherry = linha.local_id;
    });

    test('o código é de uso único', async () => {
        expect((await post(X, '/convites/aceitar', { codigo })).status).toBe(404);
        expect((await post(X, '/convites/consultar', { codigo })).status).toBe(404);
    });

    test('a consignante vê o local e a parceira; a trilha mostra os dois lados, sem nomes de usuário da outra empresa', async () => {
        const res = await get(C, `/vinculos/${vinculoId}`);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            papel: 'consignante',
            empresa_parceira: { nome: S.nome },
            local: { id: S.localNaCherry, nome: `Consignado - ${S.nome}` }
        });
        expect(res.body.data.eventos).toEqual([
            { acao: 'criar', motivo: null, criado_em: expect.any(String), por: `admin ${sufixo}`, lado: 'consignante' },
            { acao: 'aceitar', motivo: null, criado_em: expect.any(String), por: null, lado: 'consignataria' }
        ]);

        const daSalao = await get(S, `/vinculos/${vinculoId}`);
        expect(daSalao.body.data.eventos.map((e) => e.por)).toEqual([null, `admin ${sufixo}`]);
    });

    test('isolamento: terceira empresa não vê nem lista o vínculo', async () => {
        expect((await get(X, `/vinculos/${vinculoId}`)).status).toBe(404);
        expect((await get(X, '/vinculos')).body.data.items.map((v) => v.id)).not.toContain(vinculoId);
        const lista = await get(S, '/vinculos?status=ativo');
        expect(lista.body.data.items.find((v) => v.id === vinculoId)).toMatchObject({ papel: 'consignataria', status: 'ativo' });
    });

    test('só um vínculo ativo por par de empresas', async () => {
        const outro = await criarConvite({ comissao_pct: 10 });
        const res = await post(S, '/convites/aceitar', { codigo: outro.body.data.codigo });

        expect(res.status).toBe(409);
        expect((await vinculoDb(outro.body.data.vinculo.id)).status).toBe('pendente');
        expect((await post(C, `/vinculos/${outro.body.data.vinculo.id}/cancelar`, { motivo: 'duplicado' })).status).toBe(200);
    });
});

describe('ciclo de vida do convite', () => {
    test('renovar troca o código: o antigo deixa de valer', async () => {
        const criado = await criarConvite();
        const id = criado.body.data.vinculo.id;
        const renovado = await post(C, `/vinculos/${id}/convite`);

        expect(renovado.status).toBe(200);
        expect(renovado.body.data.codigo).not.toBe(criado.body.data.codigo);
        expect((await post(X, '/convites/consultar', { codigo: criado.body.data.codigo })).status).toBe(404);
        expect((await post(X, '/convites/consultar', { codigo: renovado.body.data.codigo })).status).toBe(200);

        // Só a consignante mexe no convite; para a outra empresa ele nem existe.
        expect((await post(X, `/vinculos/${id}/convite`)).status).toBe(404);
        expect((await post(X, `/vinculos/${id}/cancelar`, { motivo: 'tentativa' })).status).toBe(404);

        const cancelado = await post(C, `/vinculos/${id}/cancelar`, { motivo: 'desistimos' });
        expect(cancelado.status).toBe(200);
        expect(cancelado.body.data).toMatchObject({ status: 'cancelado', encerrado_pela: 'consignante', motivo_encerramento: 'desistimos' });
        expect((await post(X, '/convites/aceitar', { codigo: renovado.body.data.codigo })).status).toBe(404);
        expect((await post(C, `/vinculos/${id}/cancelar`, { motivo: 'de novo' })).status).toBe(409);
        expect((await post(C, `/vinculos/${id}/convite`)).status).toBe(409);
    });

    test('convite vencido não é aceito e aparece como expirado para a consignante', async () => {
        const criado = await criarConvite();
        const id = criado.body.data.vinculo.id;
        await db.query(`UPDATE vinculos_consignacao SET convite_expira_em = NOW() - INTERVAL '1 minute' WHERE id = $1`, [id]);

        expect((await post(X, '/convites/aceitar', { codigo: criado.body.data.codigo })).status).toBe(404);
        expect((await get(C, `/vinculos/${id}`)).body.data.convite).toMatchObject({ expirado: true });
        await post(C, `/vinculos/${id}/cancelar`, { motivo: 'vencido' });
    });

    test('motivo obrigatório para cancelar e encerrar', async () => {
        expect((await post(C, `/vinculos/${S.vinculoId}/encerrar`, {})).status).toBe(400);
        expect((await post(C, `/vinculos/${S.vinculoId}/encerrar`, { motivo: 'ok' })).status).toBe(400);
    });

    test('ativo não se cancela (encerra-se); pendente não se encerra (cancela-se)', async () => {
        expect((await post(C, `/vinculos/${S.vinculoId}/cancelar`, { motivo: 'teste' })).status).toBe(409);
        const pendente = await criarConvite();
        expect((await post(C, `/vinculos/${pendente.body.data.vinculo.id}/encerrar`, { motivo: 'teste' })).status).toBe(409);
        await post(C, `/vinculos/${pendente.body.data.vinculo.id}/cancelar`, { motivo: 'limpeza' });
    });
});

describe('local consignado escolhido na criação', () => {
    let localLivre;

    beforeAll(async () => {
        localLivre = (await db.query(`INSERT INTO locais_estoque (empresa_id, tipo, nome) VALUES ($1, 'consignado', 'Maleta do salão X') RETURNING id`, [C.empresaId])).rows[0].id;
    });

    test('local de outra empresa = 404; Central = 409', async () => {
        expect((await criarConvite({ comissao_pct: 15, local_id: S.centralId })).status).toBe(404);
        expect((await criarConvite({ comissao_pct: 15, local_id: C.centralId })).status).toBe(409);
    });

    test('um local só pode estar em um vínculo vivo; o aceite usa o local escolhido', async () => {
        const criado = await criarConvite({ comissao_pct: 12, local_id: localLivre });
        expect(criado.status).toBe(201);
        expect(criado.body.data.vinculo.local).toEqual({ id: localLivre, nome: 'Maleta do salão X' });

        const repetido = await criarConvite({ comissao_pct: 12, local_id: localLivre });
        expect(repetido.status).toBe(409);
        // Local ligado a um vínculo ativo também é recusado.
        expect((await criarConvite({ comissao_pct: 12, local_id: S.localNaCherry })).status).toBe(409);

        const locaisAntes = (await db.query('SELECT COUNT(*)::int AS n FROM locais_estoque WHERE empresa_id = $1', [C.empresaId])).rows[0].n;
        const aceito = await post(X, '/convites/aceitar', { codigo: criado.body.data.codigo });
        expect(aceito.status).toBe(200);
        expect((await vinculoDb(criado.body.data.vinculo.id)).local_id).toBe(localLivre);
        expect((await db.query('SELECT COUNT(*)::int AS n FROM locais_estoque WHERE empresa_id = $1', [C.empresaId])).rows[0].n).toBe(locaisAntes);
    });
});

describe('encerramento', () => {
    let produtoId;

    beforeAll(async () => {
        const { rows } = await db.query(
            `INSERT INTO produtos (empresa_id, nome, sku, preco_venda, custo, estoque_atual) VALUES ($1, $2, 'BR-CONS', 120, 40, 2) RETURNING id`,
            [C.empresaId, `Brinco ${sufixo}`]
        );
        produtoId = rows[0].id;
        await db.query('INSERT INTO estoque_locais (produto_id, local_id, empresa_id, saldo) VALUES ($1, $2, $3, 2)', [produtoId, S.localNaCherry, C.empresaId]);
    });

    test('com peças no consignado nenhuma ponta encerra', async () => {
        const res = await post(S, `/vinculos/${S.vinculoId}/encerrar`, { motivo: 'fim da parceria' });
        expect(res.status).toBe(409);
        expect((await vinculoDb(S.vinculoId)).status).toBe('ativo');
    });

    test('sem peças, a consignatária encerra; a trilha registra o lado e o motivo', async () => {
        await db.query('UPDATE estoque_locais SET saldo = 0 WHERE produto_id = $1 AND local_id = $2', [produtoId, S.localNaCherry]);

        const res = await post(S, `/vinculos/${S.vinculoId}/encerrar`, { motivo: 'fim da parceria' });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: 'encerrado', encerrado_pela: 'consignataria', motivo_encerramento: 'fim da parceria' });
        expect(res.body.data.eventos.at(-1)).toMatchObject({ acao: 'encerrar', lado: 'consignataria', motivo: 'fim da parceria' });
        expect((await post(C, `/vinculos/${S.vinculoId}/encerrar`, { motivo: 'de novo' })).status).toBe(409);
    });

    test('a trilha é imutável', async () => {
        await expect(db.query('UPDATE vinculos_consignacao_eventos SET motivo = $1 WHERE vinculo_id = $2', ['x', S.vinculoId])).rejects.toThrow(/imutável/);
        await expect(db.query('DELETE FROM vinculos_consignacao_eventos WHERE vinculo_id = $1', [S.vinculoId])).rejects.toThrow(/imutável/);
    });
});
