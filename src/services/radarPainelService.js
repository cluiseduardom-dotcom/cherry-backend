const AppError = require('../errors/AppError');

const CATEGORIAS = ['escritorio', 'embalagens', 'informatica', 'outros', 'todas'];

function validarFiltros(query = {}) {
    const uf = String(query.uf || 'SP').toUpperCase();
    const daysAhead = Number(query.daysAhead ?? 30);
    const minScore = Number(query.minScore ?? 0);
    const category = String(query.category || 'todas');

    if (!/^[A-Z]{2}$/.test(uf)) throw new AppError('UF inválida para consulta do Radar', 400);
    if (!Number.isInteger(daysAhead) || daysAhead < 1 || daysAhead > 90) {
        throw new AppError('O prazo do Radar deve estar entre 1 e 90 dias', 400);
    }
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 100) {
        throw new AppError('A aderência mínima deve estar entre 0 e 100', 400);
    }
    if (!CATEGORIAS.includes(category)) throw new AppError('Categoria inválida para consulta do Radar', 400);

    return { uf, daysAhead, category, minScore };
}

async function consultarRadar(filtros) {
    const baseUrl = String(process.env.RADAR_API_URL || '').trim().replace(/\/+$/, '');
    const token = process.env.RADAR_API_TOKEN || '';

    if (!baseUrl || token.length < 32) {
        throw new AppError('O serviço Radar PNCP ainda não está configurado no backend.', 503);
    }

    let url;
    try {
        url = new URL('/api/opportunities', baseUrl);
    } catch {
        throw new AppError('A URL do serviço Radar PNCP está inválida.', 503);
    }

    Object.entries(filtros).forEach(([key, value]) => url.searchParams.set(key, String(value)));

    let upstream;
    try {
        upstream = await global.fetch(url, {
            method: 'GET',
            headers: { accept: 'application/json', authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(35_000)
        });
    } catch {
        throw new AppError('Não foi possível conectar ao serviço Radar PNCP. Tente novamente em instantes.', 502);
    }

    let body;
    try {
        body = await upstream.json();
    } catch {
        throw new AppError('O serviço Radar PNCP retornou uma resposta inválida.', 502);
    }

    if (!upstream.ok) {
        if (upstream.status === 401 || upstream.status === 503) {
            throw new AppError('A autenticação ou configuração do serviço Radar PNCP está incorreta.', 502);
        }
        throw new AppError(body?.error || 'Falha ao consultar as oportunidades no PNCP.', 502);
    }

    if (!body || !Array.isArray(body.opportunities) || typeof body.count !== 'number') {
        throw new AppError('O serviço Radar PNCP retornou dados fora do formato esperado.', 502);
    }

    return body;
}

module.exports = { validarFiltros, consultarRadar };
