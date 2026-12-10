const radar = require('../../src/services/radarPainelService');

const originalFetch = global.fetch;
const originalUrl = process.env.RADAR_API_URL;
const originalToken = process.env.RADAR_API_TOKEN;

afterEach(() => {
    global.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.RADAR_API_URL;
    else process.env.RADAR_API_URL = originalUrl;
    if (originalToken === undefined) delete process.env.RADAR_API_TOKEN;
    else process.env.RADAR_API_TOKEN = originalToken;
});

describe('Radar PNCP do Painel', () => {
    test('valida e normaliza filtros', () => {
        expect(radar.validarFiltros({ uf: 'sp', daysAhead: '30', minScore: '50', category: 'escritorio' }))
            .toEqual({ uf: 'SP', daysAhead: 30, minScore: 50, category: 'escritorio' });
        expect(() => radar.validarFiltros({ uf: 'São Paulo' })).toThrow('UF inválida');
        expect(() => radar.validarFiltros({ daysAhead: 120 })).toThrow('entre 1 e 90');
        expect(() => radar.validarFiltros({ minScore: 101 })).toThrow('entre 0 e 100');
        expect(() => radar.validarFiltros({ category: 'nao-existe' })).toThrow('Categoria inválida');
    });

    test('envia filtros e token server-to-server e devolve oportunidades', async () => {
        process.env.RADAR_API_URL = 'https://gironex-radar-pncp.onrender.com/';
        process.env.RADAR_API_TOKEN = 'x'.repeat(40);
        const payload = { count: 1, opportunities: [{ id: 'pncp-1' }], fetchedAt: '2026-12-09T12:00:00.000Z' };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => payload });

        const result = await radar.consultarRadar({ uf: 'SP', daysAhead: 30, category: 'todas', minScore: 0 });
        const [url, options] = global.fetch.mock.calls[0];
        expect(url).toContain('/api/opportunities?');
        expect(url).toContain('uf=SP');
        expect(url).toContain('daysAhead=30');
        expect(options.headers.authorization).toBe(`Bearer ${'x'.repeat(40)}`);
        expect(result).toEqual(payload);
    });

    test('falha fechada quando as variáveis não estão configuradas', async () => {
        delete process.env.RADAR_API_URL;
        delete process.env.RADAR_API_TOKEN;
        await expect(radar.consultarRadar({})).rejects.toMatchObject({ statusCode: 503 });
    });

    test('não repassa detalhes internos quando o serviço remoto falha por autenticação', async () => {
        process.env.RADAR_API_URL = 'https://gironex-radar-pncp.onrender.com';
        process.env.RADAR_API_TOKEN = 'x'.repeat(40);
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: 'token secreto incorreto' }) });
        await expect(radar.consultarRadar({ uf: 'SP' })).rejects.toThrow('autenticação ou configuração');
    });
});
