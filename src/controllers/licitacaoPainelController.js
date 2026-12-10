'use strict';

// Análise de viabilidade de licitações no Painel GiroNex. A empresa vem do vínculo do operador no servidor
// (req.empresaLicitacao, middleware requireEmpresaLicitacao); nunca do corpo ou da consulta.

const AppError = require('../errors/AppError');
const response = require('../utils/response');
const svc = require('../services/licitacaoViabilidadeService');
const painelRepository = require('../repositories/painelRepository');
const v = require('../validations/licitacaoValidation');

function ler(schema, dados) {
    const r = schema.safeParse(dados);
    if (!r.success) {
        const issue = r.error.issues[0];
        const campo = issue.path?.length ? ` (${issue.path.join('.')})` : '';
        throw new AppError(`${issue.message}${campo}`, 400);
    }
    return r.data;
}

const idDe = (valor, rotulo = 'Identificador') => {
    const r = v.id.safeParse(valor);
    if (!r.success) throw new AppError(`${rotulo} inválido.`, 400);
    return r.data;
};

// Trigger do banco recusou (análise não está em rascunho, cotação imutável...): conflito de estado, não erro interno.
function traduzirErroBanco(erro) {
    if (erro?.code === '23001') return new AppError('A análise não pode mais ser alterada (finalizada ou cancelada).', 409);
    if (erro?.code === '23503') return new AppError('Referência inválida para esta empresa.', 400);
    if (erro?.code === '23514') return new AppError('Dados fora das regras da análise.', 400);
    return erro;
}

// Executa, responde e grava na trilha do painel (só ids e a ação; nunca preços ou o corpo).
const acao = (nomeEvento, fn, status = 200) => async (req, res, next) => {
    try {
        res.set('Cache-Control', 'no-store');
        const { dados, detalhe } = await fn(req);
        if (nomeEvento) {
            await painelRepository.registrarEvento({
                operador_id: req.operador.id, acao: nomeEvento, alvo_empresa_id: req.empresaLicitacao, detalhe, ip: req.ip
            }).catch((erro) => console.error('Painel: falha ao gravar evento', nomeEvento, erro.message));
        }
        return response.success(res, dados, status);
    } catch (erro) {
        return next(traduzirErroBanco(erro));
    }
};

const importar = acao('licitacao_importada', async (req) => {
    const dados = await svc.importarEAbrir(req.empresaLicitacao, req.operador.id, ler(v.importarSchema, req.body));
    return { dados, detalhe: { analise_id: dados.analise_id, reaproveitada: dados.reaproveitada } };
}, 201);

const listar = acao(null, async (req) => ({ dados: await svc.listar(req.empresaLicitacao, ler(v.listarSchema, req.query)) }));

const detalhe = acao(null, async (req) => ({ dados: await svc.detalhe(req.empresaLicitacao, idDe(req.params.id, 'Análise')) }));

const atualizar = acao('licitacao_analise_alterada', async (req) => {
    const id = idDe(req.params.id, 'Análise');
    const dados = await svc.atualizar(req.empresaLicitacao, id, ler(v.atualizarSchema, req.body));
    return { dados, detalhe: { analise_id: id } };
});

// Cálculo sem salvar (o painel chama a cada alteração, com espera curta). Não vai para a trilha.
const previa = acao(null, async (req) => ({
    dados: await svc.previa(req.empresaLicitacao, idDe(req.params.id, 'Análise'), ler(v.atualizarSchema, req.body))
}));

const registrarCotacao = acao('licitacao_cotacao_registrada', async (req) => {
    const analiseId = idDe(req.params.id, 'Análise');
    const itemId = idDe(req.params.itemId, 'Item');
    const dados = ler(v.cotacaoSchema, req.body);
    const item = await svc.detalheItem(req.empresaLicitacao, analiseId, itemId);
    const cot = await svc.registrarCotacao(req.empresaLicitacao, req.operador.id, item.id, dados);
    return { dados: { id: cot.id }, detalhe: { analise_id: analiseId, item_id: itemId, cotacao_id: cot.id } };
}, 201);

const escolherCotacao = acao('licitacao_cotacao_escolhida', async (req) => {
    const analiseId = idDe(req.params.id, 'Análise');
    const itemId = idDe(req.params.itemId, 'Item');
    const { cotacao_id: cotacaoId, versao_registro: versao } = ler(v.escolherCotacaoSchema, req.body);
    await svc.escolherCotacao(req.empresaLicitacao, analiseId, itemId, cotacaoId, versao);
    const dados = await svc.recalcular(req.empresaLicitacao, analiseId);
    return { dados, detalhe: { analise_id: analiseId, item_id: itemId, cotacao_id: cotacaoId } };
});

const simular = acao(null, async (req) => {
    const id = idDe(req.params.id, 'Análise');
    return { dados: await svc.simular(req.empresaLicitacao, req.operador.id, id, ler(v.simularSchema, req.body).lances) };
});

const finalizar = acao('licitacao_analise_finalizada', async (req) => {
    const id = idDe(req.params.id, 'Análise');
    const dados = await svc.finalizar(req.empresaLicitacao, req.operador.id, id, ler(v.finalizarSchema, req.body));
    return { dados, detalhe: { analise_id: id, classificacao: dados.classificacao, snapshot_hash: dados.snapshot_hash } };
});

const cancelar = acao('licitacao_analise_cancelada', async (req) => {
    const id = idDe(req.params.id, 'Análise');
    const dados = await svc.cancelar(req.empresaLicitacao, id, ler(v.cancelarSchema, req.body));
    return { dados, detalhe: { analise_id: id } };
});

const duplicar = acao('licitacao_analise_duplicada', async (req) => {
    const id = idDe(req.params.id, 'Análise');
    const dados = await svc.duplicar(req.empresaLicitacao, req.operador.id, id);
    return { dados, detalhe: { analise_id: dados.id, origem_id: id } };
}, 201);

const verificar = acao(null, async (req) => ({
    dados: { integro: await svc.verificarSnapshot(req.empresaLicitacao, idDe(req.params.id, 'Análise')) }
}));

const registrarDisputa = acao('licitacao_disputa_registrada', async (req) => {
    const id = idDe(req.params.id, 'Análise');
    const dados = await svc.registrarDisputa(req.empresaLicitacao, req.operador.id, id, ler(v.disputaSchema, req.body));
    return { dados, detalhe: { analise_id: id } };
});

const listarFornecedores = acao(null, async (req) => ({
    dados: await svc.listarFornecedores(req.empresaLicitacao, ler(v.buscaFornecedorSchema, req.query))
}));

const criarFornecedor = acao('licitacao_fornecedor_criado', async (req) => {
    const dados = await svc.criarFornecedor(req.empresaLicitacao, ler(v.fornecedorSchema, req.body));
    return { dados, detalhe: { fornecedor_id: dados.id } };
}, 201);

const cotacoesDoFornecedor = acao(null, async (req) => ({
    dados: await svc.cotacoesDoFornecedor(req.empresaLicitacao, idDe(req.params.id, 'Fornecedor'))
}));

module.exports = {
    importar, listar, detalhe, atualizar, previa, registrarCotacao, escolherCotacao, simular, finalizar, cancelar, duplicar, verificar,
    registrarDisputa, listarFornecedores, criarFornecedor, cotacoesDoFornecedor
};
