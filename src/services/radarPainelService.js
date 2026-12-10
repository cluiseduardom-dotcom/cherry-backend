const AppError = require('../errors/AppError');

// Chamada autenticada ao Radar com tratamento uniforme de falhas.
async function chamarRadar(url, { method, token, corpo }) {
    let response;
    try {
        response = await fetch(url, {
            method,
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${token}`,
                ...(corpo ? { 'Content-Type': 'application/json' } : {})
            },
            ...(corpo ? { body: JSON.stringify(corpo) } : {}),
            // Precisa ser maior que PNCP_TOTAL_BUDGET_MS do Radar (18 s) + latência de rede.
            signal: AbortSignal.timeout(25000)
        });
    } catch {
        throw new AppError('Não foi possível consultar o Radar neste momento.', 502);
    }

    if (!response.ok) {
        // Não repassar corpo externo: pode conter detalhes internos ou dados não confiáveis.
        throw new AppError(response.status === 503
            ? 'Radar temporariamente indisponível.'
            : 'Falha na consulta ao Radar.', response.status === 503 ? 503 : 502);
    }

    let payload;
    try {
        payload = await response.json();
    } catch {
        throw new AppError('O Radar retornou uma resposta inválida.', 502);
    }

    if (!payload || !Array.isArray(payload.opportunities) || !Number.isFinite(payload.count)) {
        throw new AppError('O Radar retornou uma resposta fora do contrato esperado.', 502);
    }

    return payload;
}

function configuracao() {
    const baseUrl = process.env.RADAR_API_URL;
    const token = process.env.RADAR_API_TOKEN;
    if (!baseUrl || !token || token.length < 32) {
        throw new AppError('Radar temporariamente indisponível: integração não configurada.', 503);
    }
    try {
        return { url: new URL('/api/opportunities/score', baseUrl), token };
    } catch {
        throw new AppError('Configuração do Radar inválida.', 503);
    }
}

// Pontua editais que o painel buscou direto no PNCP (o portal recusa conexões do nosso servidor).
async function pontuarOportunidades({ items, totalPncp, filtros }) {
    const { url, token } = configuracao();
    return chamarRadar(url, {
        method: 'POST',
        token,
        corpo: {
            items,
            totalPncp: totalPncp ?? null,
            filters: { ufs: filtros.ufs, q: filtros.q, modalidades: filtros.modalidades, daysAhead: filtros.daysAhead }
        }
    });
}

async function consultarOportunidades({ ufs, q = '', modalidades = [], daysAhead, category, minScore }) {
    const baseUrl = process.env.RADAR_API_URL;
    const token = process.env.RADAR_API_TOKEN;

    if (!baseUrl || !token || token.length < 32) {
        throw new AppError('Radar temporariamente indisponível: integração não configurada.', 503);
    }

    let url;
    try {
        url = new URL('/api/opportunities', baseUrl);
        // Lista vazia = todos os estados.
        url.searchParams.set('ufs', ufs && ufs.length ? ufs.join(',') : 'todos');
        if (q) url.searchParams.set('q', q);
        if (modalidades.length) url.searchParams.set('modalidades', modalidades.join(','));
        url.searchParams.set('daysAhead', String(daysAhead));
        url.searchParams.set('category', category);
        url.searchParams.set('minScore', String(minScore));
    } catch {
        throw new AppError('Configuração do Radar inválida.', 503);
    }

    return chamarRadar(url, { method: 'GET', token });
}

module.exports = { consultarOportunidades, pontuarOportunidades };
