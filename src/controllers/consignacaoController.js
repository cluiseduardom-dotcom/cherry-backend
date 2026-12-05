const service = require('../services/consignacaoVinculosService');
const remessas = require('../services/consignacaoRemessasService');
const eventos = require('../services/consignacaoEventosService');
const acertos = require('../services/consignacaoAcertosService');
const devolucoes = require('../services/consignacaoDevolucoesService');
const response = require('../utils/response');
const AppError = require('../errors/AppError');
const {
    criarVinculoSchema, consultarConviteSchema, aceitarConviteSchema, motivoSchema, semCorpoSchema, listarVinculosSchema,
    criarRemessaSchema, listarRemessasSchema, listarEventosSchema, fecharAcertoSchema, receberAcertoSchema, listarAcertosSchema,
    criarDevolucaoSchema, receberDevolucaoSchema, listarDevolucoesSchema
} = require('../validations/consignacaoValidation');

function parseId(valor) {
    const id = Number(valor);
    if (!Number.isInteger(id) || id <= 0) throw new AppError('ID inválido', 400);
    return id;
}

// Idempotency-Key opcional (mesmo formato do caixa): com ela, repetir o POST (retry, duplo clique) devolve o mesmo recurso.
const CHAVE_IDEMPOTENCIA = /^[A-Za-z0-9_-]{8,80}$/;

function chaveIdempotencia(req) {
    const chave = (req.get('Idempotency-Key') ?? '').trim();
    if (!chave) return null;
    if (!CHAVE_IDEMPOTENCIA.test(chave)) throw new AppError('Idempotency-Key inválida (use de 8 a 80 letras, números, _ ou -)', 400);
    return chave;
}

function parseCorpo(schema, corpo) {
    const r = schema.safeParse(corpo ?? {});
    if (!r.success) throw new AppError(r.error.issues[0].message, 400);
    return r.data;
}

function paginacao(query) {
    let page = parseInt(query.page, 10);
    let pageSize = parseInt(query.pageSize, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (!Number.isInteger(pageSize) || pageSize < 1) pageSize = 20;
    if (pageSize > 100) pageSize = 100;
    return { page, pageSize };
}

const rota = (fn) => async (req, res, next) => {
    try {
        return await fn(req, res);
    } catch (error) {
        return next(error);
    }
};

const criar = rota(async (req, res) => {
    const dados = parseCorpo(criarVinculoSchema, req.body);
    return response.success(res, await service.criar(dados, req.usuario), 201);
});

const listar = rota(async (req, res) => {
    const filtros = parseCorpo(listarVinculosSchema, { status: req.query.status });
    return response.success(res, await service.listar({ ...filtros, ...paginacao(req.query) }, req.usuario));
});

const obter = rota(async (req, res) => response.success(res, await service.obter(parseId(req.params.id), req.usuario)));

const renovarConvite = rota(async (req, res) => {
    const id = parseId(req.params.id);
    parseCorpo(semCorpoSchema, req.body);
    return response.success(res, await service.renovarConvite(id, req.usuario));
});

const cancelar = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await service.cancelar(id, motivo, req.usuario));
});

const encerrar = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await service.encerrar(id, motivo, req.usuario));
});

const consultarConvite = rota(async (req, res) => {
    const { codigo } = parseCorpo(consultarConviteSchema, req.body);
    return response.success(res, await service.consultarConvite(codigo, req.usuario));
});

const aceitarConvite = rota(async (req, res) => {
    const dados = parseCorpo(aceitarConviteSchema, req.body);
    return response.success(res, await service.aceitarConvite(dados, req.usuario));
});

const criarRemessa = rota(async (req, res) => {
    const vinculoId = parseId(req.params.id);
    const dados = parseCorpo(criarRemessaSchema, req.body);
    return response.success(res, await remessas.criar(vinculoId, dados, req.usuario, chaveIdempotencia(req)), 201);
});

const listarRemessas = rota(async (req, res) => {
    const filtros = parseCorpo(listarRemessasSchema, { status: req.query.status, vinculo_id: req.query.vinculo_id });
    return response.success(res, await remessas.listar({ ...filtros, ...paginacao(req.query) }, req.usuario));
});

const obterRemessa = rota(async (req, res) => response.success(res, await remessas.obter(parseId(req.params.id), req.usuario)));

const aceitarRemessa = rota(async (req, res) => {
    const id = parseId(req.params.id);
    parseCorpo(semCorpoSchema, req.body);
    return response.success(res, await remessas.aceitar(id, req.usuario));
});

const recusarRemessa = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await remessas.recusar(id, motivo, req.usuario));
});

const cancelarRemessa = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await remessas.cancelar(id, motivo, req.usuario));
});

const listarEventos = rota(async (req, res) => {
    const filtros = parseCorpo(listarEventosSchema, { tipo: req.query.tipo, vinculo_id: req.query.vinculo_id });
    return response.success(res, await eventos.listar({ ...filtros, ...paginacao(req.query) }, req.usuario));
});

const resumoVinculo = rota(async (req, res) => response.success(res, await eventos.resumo(parseId(req.params.id), req.usuario)));

const fecharAcerto = rota(async (req, res) => {
    const vinculoId = parseId(req.params.id);
    const dados = parseCorpo(fecharAcertoSchema, req.body);
    return response.success(res, await acertos.fechar(vinculoId, dados, req.usuario, chaveIdempotencia(req)), 201);
});

const listarAcertos = rota(async (req, res) => {
    const filtros = parseCorpo(listarAcertosSchema, { status: req.query.status, vinculo_id: req.query.vinculo_id });
    return response.success(res, await acertos.listar({ ...filtros, ...paginacao(req.query) }, req.usuario));
});

const obterAcerto = rota(async (req, res) => response.success(res, await acertos.obter(parseId(req.params.id), req.usuario)));

const confirmarAcerto = rota(async (req, res) => {
    const id = parseId(req.params.id);
    parseCorpo(semCorpoSchema, req.body);
    return response.success(res, await acertos.confirmar(id, req.usuario));
});

const contestarAcerto = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await acertos.contestar(id, motivo, req.usuario));
});

const cancelarAcerto = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await acertos.cancelar(id, motivo, req.usuario));
});

const receberAcerto = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const dados = parseCorpo(receberAcertoSchema, req.body);
    return response.success(res, await acertos.receber(id, dados, req.usuario));
});

const criarDevolucao = rota(async (req, res) => {
    const vinculoId = parseId(req.params.id);
    const dados = parseCorpo(criarDevolucaoSchema, req.body);
    return response.success(res, await devolucoes.criar(vinculoId, dados, req.usuario, chaveIdempotencia(req)), 201);
});

const pecasParaDevolver = rota(async (req, res) => response.success(res, await devolucoes.pecas(parseId(req.params.id), req.usuario)));

const listarDevolucoes = rota(async (req, res) => {
    const filtros = parseCorpo(listarDevolucoesSchema, { status: req.query.status, vinculo_id: req.query.vinculo_id });
    return response.success(res, await devolucoes.listar({ ...filtros, ...paginacao(req.query) }, req.usuario));
});

const obterDevolucao = rota(async (req, res) => response.success(res, await devolucoes.obter(parseId(req.params.id), req.usuario)));

const receberDevolucao = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const dados = parseCorpo(receberDevolucaoSchema, req.body);
    return response.success(res, await devolucoes.receber(id, dados, req.usuario));
});

const recusarDevolucao = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await devolucoes.recusar(id, motivo, req.usuario));
});

const cancelarDevolucao = rota(async (req, res) => {
    const id = parseId(req.params.id);
    const { motivo } = parseCorpo(motivoSchema, req.body);
    return response.success(res, await devolucoes.cancelar(id, motivo, req.usuario));
});

module.exports = {
    criar, listar, obter, renovarConvite, cancelar, encerrar, consultarConvite, aceitarConvite,
    criarRemessa, listarRemessas, obterRemessa, aceitarRemessa, recusarRemessa, cancelarRemessa,
    listarEventos, resumoVinculo,
    fecharAcerto, listarAcertos, obterAcerto, confirmarAcerto, contestarAcerto, cancelarAcerto, receberAcerto,
    criarDevolucao, pecasParaDevolver, listarDevolucoes, obterDevolucao, receberDevolucao, recusarDevolucao, cancelarDevolucao
};
