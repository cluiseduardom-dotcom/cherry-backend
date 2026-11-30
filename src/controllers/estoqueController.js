const estoqueService = require('../services/estoqueService');
const response = require('../utils/response');
const AppError = require('../errors/AppError');
const { registrarMovimentacaoSchema } = require('../validations/estoqueValidation');
const { listarMovimentacoesRelatorioSchema } = require('../validations/listarMovimentacoesEstoqueValidation');
const { listarEntradasSchema } = require('../validations/entradasEstoqueValidation');

function parseId(value) {
    const id = Number(value);

    if (!Number.isInteger(id) || id <= 0) {
        throw new AppError('ID inválido', 400);
    }

    return id;
}

function parsePaginacao(query) {
    let page = parseInt(query.page, 10);
    let pageSize = parseInt(query.pageSize, 10);

    if (!Number.isInteger(page) || page < 1) page = 1;
    if (!Number.isInteger(pageSize) || pageSize < 1) pageSize = 20;
    if (pageSize > 100) pageSize = 100;

    return { page, pageSize };
}

async function listarEntradas(req, res, next) {
    try {
        const parsed = listarEntradasSchema.safeParse({
            data_de: req.query.data_de,
            data_ate: req.query.data_ate,
            origem: req.query.origem,
            fornecedor_id: req.query.fornecedor_id
        });

        if (!parsed.success) {
            throw new AppError(parsed.error.issues[0].message, 400);
        }

        return response.success(res, await estoqueService.listarEntradasPorProduto(parsed.data, req.usuario.empresa_id));
    } catch (error) {
        next(error);
    }
}

async function listarMovimentacoesRelatorio(req, res, next) {
    try {
        const paginacao = parsePaginacao(req.query);

        const parsedFiltros = listarMovimentacoesRelatorioSchema.safeParse({
            produto_id: req.query.produto_id,
            data_de: req.query.data_de,
            data_ate: req.query.data_ate
        });

        if (!parsedFiltros.success) {
            throw new AppError(parsedFiltros.error.issues[0].message, 400);
        }

        const resultado = await estoqueService.listarMovimentacoesRelatorio({
            ...paginacao,
            ...parsedFiltros.data
        }, req.usuario.empresa_id);

        return response.success(res, resultado);
    } catch (error) {
        next(error);
    }
}

async function registrarMovimentacao(req, res, next) {
    try {
        const produtoId = parseId(req.params.id);

        const parsed = registrarMovimentacaoSchema.safeParse(req.body);

        if (!parsed.success) {
            throw new AppError(parsed.error.issues[0].message, 400);
        }

        const movimentacao = await estoqueService.registrarMovimentacao(
            produtoId,
            parsed.data,
            req.usuario.id,
            req.usuario.empresa_id,
            req.usuario
        );

        return response.success(res, movimentacao, 201);
    } catch (error) {
        next(error);
    }
}

async function historico(req, res, next) {
    try {
        const produtoId = parseId(req.params.id);
        const paginacao = parsePaginacao(req.query);

        const resultado = await estoqueService.historicoPorProduto(produtoId, paginacao, req.usuario.empresa_id);

        return response.success(res, resultado);
    } catch (error) {
        next(error);
    }
}

async function saldosPorLocal(req, res, next) {
    try {
        const produtoId = parseId(req.params.id);
        const resultado = await estoqueService.saldosPorLocal(produtoId, req.usuario.empresa_id);
        return response.success(res, resultado);
    } catch (error) {
        next(error);
    }
}

async function listarLocais(req, res, next) {
    try {
        return response.success(res, await estoqueService.listarLocais(req.usuario.empresa_id));
    } catch (error) {
        next(error);
    }
}

async function alertas(req, res, next) {
    try {
        const dados = await estoqueService.alertasEstoqueBaixo(req.usuario.empresa_id);
        return response.success(res, dados);
    } catch (error) {
        next(error);
    }
}

module.exports = {
    registrarMovimentacao,
    historico,
    saldosPorLocal,
    listarLocais,
    alertas,
    listarMovimentacoesRelatorio,
    listarEntradas
};
