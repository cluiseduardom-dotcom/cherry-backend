// Integração: análise de viabilidade de licitações (migration 147 + licitacaoViabilidadeService), Postgres real.
// O que se prova:
//  - empresa vem do vínculo do operador no servidor; operador sem vínculo recebe 403;
//  - mesma oportunidade não duplica; importação original é imutável;
//  - caso USP gravado e recalculado no servidor bate com a especificação;
//  - finalizar congela snapshot com hash; depois o BANCO recusa alterar análise, itens, cotações e apagar histórico;
//  - empresa B não lê nem referencia nada da empresa A (serviço e FKs compostas);
//  - controle de concorrência (versao_registro) e versões sequenciais sob criação simultânea.
jest.setTimeout(90000);

const crypto = require('node:crypto');
const db = require('../../src/config/db');
const svc = require('../../src/services/licitacaoViabilidadeService');
const { criarRegistroDeEmpresas } = require('../helpers/limpezaEmpresasTeste');
const { criarOperadorComSessao, removerOperador } = require('../helpers/painelSessao');

const registro = criarRegistroDeEmpresas(db);
const SUFIXO = crypto.randomBytes(4).toString('hex');
const AGORA = new Date('2026-12-10T15:00:00Z');
const CONTROLE = '31723497000108-1-000177/2026';

const A = {};
const B = {};
let semVinculo;

async function montar(alvo, rotulo) {
    alvo.id = registro.registrar((await db.query(
        `INSERT INTO empresas (nome, status) VALUES ($1, 'ativa') RETURNING id`, [`Teste Licitacao ${rotulo} ${SUFIXO}`]
    )).rows[0].id);
    alvo.operador = await criarOperadorComSessao(`licit-${rotulo.toLowerCase()}`);
    await db.query(`INSERT INTO plataforma_operador_empresas (operador_id, empresa_id, criado_por) VALUES ($1, $2, 'teste')`, [alvo.operador.id, alvo.id]);
    alvo.fornecedor = (await db.query(
        `INSERT INTO fornecedores (empresa_id, nome, cnpj_cpf) VALUES ($1, $2, '11222333000181') RETURNING id`, [alvo.id, `Distribuidora ${rotulo}`]
    )).rows[0].id;
}

const itensUsp = [
    { numero_item: 1, descricao: 'Cilindro DR-2340', quantidade: 1, unidade: 'UN', origem: 'importado', dados_importados: { numeroItem: 1 } },
    { numero_item: 2, descricao: 'Toner TN-2370', quantidade: 3, unidade: 'UN', origem: 'importado', dados_importados: { numeroItem: 2 } }
];
const premissasUsp = {
    faturamento: '2121.31', aliquota_impostos_pct: 6, aliquota_validada: true, aliquota_origem: 'Simples Nacional, informada pelo contador',
    despesas_variaveis_pct: 5, frete_compra_adicional: 20, margem_desejada_pct: 10, capital_disponivel: 600
};

async function analiseUsp(alvo) {
    const { oportunidade } = await svc.importarOportunidade(alvo.id, alvo.operador.id, {
        numero_controle_pncp: CONTROLE, dados_importados: { objeto: 'Toners', valor: 2121.31 }, origem_dados: 'pncp_navegador'
    });
    const analise = await svc.criarAnalise(alvo.id, alvo.operador.id, {
        oportunidade_id: oportunidade.id, itens: itensUsp, premissas: premissasUsp,
        dados_licitacao: { orgao: { valor: 'USP', origem: 'importado' } }, dados_importados_snapshot: { objeto: 'Toners' }
    });
    const itens = (await db.query('SELECT id, numero_item FROM licitacao_analise_itens WHERE analise_id = $1 ORDER BY numero_item', [analise.id])).rows;
    let versao = 1;
    for (const [item, preco] of [[itens[0], '505.91'], [itens[1], '469.00']]) {
        const cot = await svc.registrarCotacao(alvo.id, alvo.operador.id, item.id, {
            fornecedor_id: alvo.fornecedor, descricao_produto: `Produto do item ${item.numero_item}`, preco_unitario: preco,
            cotada_em: '2026-12-09', validade: '2026-12-31'
        });
        ({ versao_registro: versao } = await svc.escolherCotacao(alvo.id, analise.id, item.id, cot.id, versao));
    }
    return { oportunidade, analise, itens, versao };
}

const recusa = (promessa, padrao) => expect(promessa).rejects.toThrow(padrao);

beforeAll(async () => {
    await montar(A, 'A');
    await montar(B, 'B');
    semVinculo = await criarOperadorComSessao('licit-sem');
});

afterAll(async () => {
    try {
        await registro.limpar();
        for (const op of [A.operador, B.operador, semVinculo].filter(Boolean)) await removerOperador(op);
    } finally {
        await db.end();
    }
});

describe('empresa do operador', () => {
    test('vem do vínculo no servidor; sem vínculo é 403', async () => {
        expect(await svc.empresaDoOperador(A.operador.id)).toBe(A.id);
        expect(await svc.empresaDoOperador(B.operador.id)).toBe(B.id);
        await expect(svc.empresaDoOperador(semVinculo.id)).rejects.toMatchObject({ statusCode: 403 });
    });
});

describe('oportunidade', () => {
    test('não duplica e a primeira importação vale; outra empresa tem a sua', async () => {
        const dados = { objeto: 'Papel A4' };
        const controle = `00000000000191-1-000001/2026`;
        const a1 = await svc.importarOportunidade(A.id, A.operador.id, { numero_controle_pncp: controle, dados_importados: dados, origem_dados: 'pncp_navegador' });
        const a2 = await svc.importarOportunidade(A.id, A.operador.id, { numero_controle_pncp: controle, dados_importados: { objeto: 'alterado' }, origem_dados: 'manual' });
        const b1 = await svc.importarOportunidade(B.id, B.operador.id, { numero_controle_pncp: controle, dados_importados: dados, origem_dados: 'pncp_navegador' });
        expect(a1.criada).toBe(true);
        expect(a2.criada).toBe(false);
        expect(a2.oportunidade.id).toBe(a1.oportunidade.id);
        expect(a2.oportunidade.dados_importados).toEqual(dados);
        expect(a1.oportunidade.orgao_cnpj).toBe('00000000000191');
        expect(b1.oportunidade.id).not.toBe(a1.oportunidade.id);
        await recusa(db.query('UPDATE licitacao_oportunidades SET dados_importados = $2 WHERE id = $1', [a1.oportunidade.id, '{}']), /imutável/);
        await recusa(db.query('DELETE FROM licitacao_oportunidades WHERE id = $1', [a1.oportunidade.id]), /não é apagado/);
    });
});

describe('caso USP de ponta a ponta no banco', () => {
    let ctx;
    beforeAll(async () => { ctx = await analiseUsp(A); });

    test('recalcula no servidor com os valores da especificação', async () => {
        const { resultado, versao_registro } = await svc.recalcular(A.id, ctx.analise.id, ctx.versao, AGORA);
        ctx.versao = versao_registro;
        expect(resultado).toMatchObject({
            mercadorias: '1912.91', custo_direto: '1932.91', impostos: '127.28', despesas_variaveis: '106.07',
            lucro: '-44.95', margem_pct: '-2.12', capital_adicional: '1332.91', teto_compra_mercadorias: '1655.83',
            classificacao: 'inviavel'
        });
        const gravado = (await db.query('SELECT classificacao, resultado FROM licitacao_analises WHERE id = $1', [ctx.analise.id])).rows[0];
        expect(gravado.classificacao).toBe('inviavel');
        expect(gravado.resultado.lucro).toBe('-44.95');
    });

    test('versão desatualizada é recusada (409)', async () => {
        await expect(svc.recalcular(A.id, ctx.analise.id, ctx.versao - 1, AGORA)).rejects.toMatchObject({ statusCode: 409 });
    });

    test('simulação de lances é gravada sem mexer na análise', async () => {
        const sims = await svc.simular(A.id, A.operador.id, ctx.analise.id, ['2171.81', '2446.73'], AGORA);
        expect(sims.map((s) => s.lucro)).toEqual(['0.00', '244.68']);
        const n = (await db.query('SELECT COUNT(*)::int AS n FROM licitacao_simulacoes WHERE analise_id = $1', [ctx.analise.id])).rows[0].n;
        expect(n).toBe(2);
    });

    test('resultado de disputa só depois de finalizar', async () => {
        await recusa(db.query(
            `INSERT INTO licitacao_resultados (empresa_id, analise_id, participou) VALUES ($1, $2, false)`, [A.id, ctx.analise.id]
        ), /finalizada/);
    });

    test('finalizar exige justificativa e congela snapshot verificável', async () => {
        await expect(svc.finalizar(A.id, A.operador.id, ctx.analise.id, { versao_registro: ctx.versao, justificativa: ' ' }, AGORA))
            .rejects.toMatchObject({ statusCode: 400 });
        const r = await svc.finalizar(A.id, A.operador.id, ctx.analise.id, { versao_registro: ctx.versao, justificativa: 'Prejuízo: não participar.' }, AGORA);
        expect(r.classificacao).toBe('inviavel');
        expect(r.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(await svc.verificarSnapshot(A.id, ctx.analise.id)).toBe(true);
        const snap = (await db.query('SELECT snapshot_final FROM licitacao_analises WHERE id = $1', [ctx.analise.id])).rows[0].snapshot_final;
        expect(snap.itens[1].cotacao).toMatchObject({ preco_unitario: '469.0000', fornecedor_nome: 'Distribuidora A', validade: '2026-12-31' });
        expect(snap.resultado.lucro).toBe('-44.95');
    });

    test('depois de finalizada, o banco recusa qualquer alteração', async () => {
        const id = ctx.analise.id;
        await recusa(db.query('UPDATE licitacao_analises SET faturamento = 9999 WHERE id = $1', [id]), /finalizada/);
        await recusa(db.query(`UPDATE licitacao_analises SET status = 'rascunho' WHERE id = $1`, [id]), /finalizada/);
        await recusa(db.query('DELETE FROM licitacao_analises WHERE id = $1', [id]), /não é apagado/);
        await recusa(db.query('UPDATE licitacao_analise_itens SET quantidade = 99 WHERE id = $1', [ctx.itens[0].id]), /rascunho/);
        await recusa(db.query('DELETE FROM licitacao_analise_itens WHERE id = $1', [ctx.itens[0].id]), /rascunho/);
        await recusa(svc.registrarCotacao(A.id, A.operador.id, ctx.itens[0].id, {
            fornecedor_id: A.fornecedor, descricao_produto: 'x', preco_unitario: 1, cotada_em: '2026-12-10'
        }), /rascunho/);
        await recusa(db.query('UPDATE licitacao_cotacoes SET preco_unitario = 1 WHERE analise_item_id = $1', [ctx.itens[0].id]), /não muda/);
        await recusa(db.query('DELETE FROM licitacao_simulacoes WHERE analise_id = $1', [id]), /não muda/);
        await expect(svc.recalcular(A.id, id, undefined, AGORA)).rejects.toMatchObject({ statusCode: 409 });
    });

    test('mudança posterior no fornecedor não altera o snapshot', async () => {
        await db.query(`UPDATE fornecedores SET nome = 'Novo nome' WHERE id = $1`, [A.fornecedor]);
        expect(await svc.verificarSnapshot(A.id, ctx.analise.id)).toBe(true);
        await db.query(`UPDATE fornecedores SET nome = 'Distribuidora A' WHERE id = $1`, [A.fornecedor]);
    });

    test('resultado da disputa é registrado e não se apaga', async () => {
        await db.query(
            `INSERT INTO licitacao_resultados (empresa_id, analise_id, participou, resultado) VALUES ($1, $2, false, 'cancelada')`, [A.id, ctx.analise.id]
        );
        await recusa(db.query('DELETE FROM licitacao_resultados WHERE analise_id = $1', [ctx.analise.id]), /não é apagado/);
        await recusa(db.query(
            `UPDATE licitacao_resultados SET resultado = 'desclassificada' WHERE analise_id = $1`, [ctx.analise.id]
        ), /licitacao_resultados_(motivo|participou)_chk/);
    });
});

describe('isolamento entre empresas', () => {
    let ctxA;
    beforeAll(async () => { ctxA = await analiseUsp(A); }); // nova versão (rascunho) da mesma oportunidade

    test('versão nova da mesma oportunidade', async () => {
        expect(ctxA.analise.versao).toBe(2);
    });

    test('empresa B não enxerga nem altera análise da A pelo serviço', async () => {
        await expect(svc.recalcular(B.id, ctxA.analise.id, undefined, AGORA)).rejects.toMatchObject({ statusCode: 404 });
        await expect(svc.finalizar(B.id, B.operador.id, ctxA.analise.id, { justificativa: 'x' }, AGORA)).rejects.toMatchObject({ statusCode: 404 });
        await expect(svc.simular(B.id, B.operador.id, ctxA.analise.id, ['1'], AGORA)).rejects.toMatchObject({ statusCode: 404 });
        await expect(svc.verificarSnapshot(B.id, ctxA.analise.id)).rejects.toMatchObject({ statusCode: 404 });
        await expect(svc.registrarCotacao(B.id, B.operador.id, ctxA.itens[0].id, {
            fornecedor_id: B.fornecedor, descricao_produto: 'x', preco_unitario: 1, cotada_em: '2026-12-10'
        })).rejects.toMatchObject({ statusCode: 404 });
        await expect(svc.criarAnalise(B.id, B.operador.id, { oportunidade_id: ctxA.oportunidade.id })).rejects.toMatchObject({ statusCode: 404 });
    });

    test('empresa A não usa fornecedor da B', async () => {
        await expect(svc.registrarCotacao(A.id, A.operador.id, ctxA.itens[0].id, {
            fornecedor_id: B.fornecedor, descricao_produto: 'x', preco_unitario: 1, cotada_em: '2026-12-10'
        })).rejects.toMatchObject({ statusCode: 404 });
    });

    test('o banco recusa referência cruzada mesmo com id correto', async () => {
        await recusa(db.query(
            `INSERT INTO licitacao_cotacoes (empresa_id, analise_item_id, fornecedor_id, descricao_produto, preco_unitario, cotada_em)
             VALUES ($1, $2, $3, 'x', 1, '2026-12-10')`, [B.id, ctxA.itens[0].id, B.fornecedor]
        ), /licitacao_cotacoes_item_fk/);
        await recusa(db.query(
            `INSERT INTO licitacao_cotacoes (empresa_id, analise_item_id, fornecedor_id, descricao_produto, preco_unitario, cotada_em)
             VALUES ($1, $2, $3, 'x', 1, '2026-12-10')`, [A.id, ctxA.itens[0].id, B.fornecedor]
        ), /licitacao_cotacoes_fornecedor_fk/);
        await recusa(db.query(
            `INSERT INTO licitacao_analises (empresa_id, oportunidade_id, versao) VALUES ($1, $2, 99)`, [B.id, ctxA.oportunidade.id]
        ), /licitacao_analises_oportunidade_fk/);
    });

    test('cotação de um item não pode ser escolhida para outro item', async () => {
        const cotItem1 = (await db.query('SELECT cotacao_escolhida_id FROM licitacao_analise_itens WHERE id = $1', [ctxA.itens[0].id])).rows[0].cotacao_escolhida_id;
        await expect(svc.escolherCotacao(A.id, ctxA.analise.id, ctxA.itens[1].id, cotItem1, ctxA.versao)).rejects.toMatchObject({ statusCode: 400 });
    });
});

describe('concorrência', () => {
    test('criações simultâneas da mesma oportunidade geram versões distintas e sequenciais', async () => {
        const { oportunidade } = await svc.importarOportunidade(B.id, B.operador.id, {
            numero_controle_pncp: '00000000000272-1-000009/2026', dados_importados: {}, origem_dados: 'manual'
        });
        const criadas = await Promise.all(Array.from({ length: 5 }, () => svc.criarAnalise(B.id, B.operador.id, { oportunidade_id: oportunidade.id })));
        expect(criadas.map((a) => a.versao).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
    });
});
