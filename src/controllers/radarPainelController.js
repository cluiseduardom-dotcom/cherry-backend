const AppError = require('../errors/AppError');
const response = require('../utils/response');
const radar = require('../services/radarPainelService');

async function consultar(req, res, next) {
    try {
        res.set('Cache-Control', 'no-store');
        const filtros = radar.validarFiltros(req.query);
        const dados = await radar.consultarRadar(filtros);
        return response.success(res, dados);
    } catch (error) {
        return next(error instanceof AppError ? error : new AppError('Falha ao consultar o Radar PNCP.', 502));
    }
}

module.exports = { consultar };
