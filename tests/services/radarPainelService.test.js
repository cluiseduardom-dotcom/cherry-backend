const radar = require('../../src/services/radarPainelService');

describe('radarPainelService', () => {
    const originalUrl = process.env.RADAR_API_URL;
    const originalToken = process.env.RADAR_API_TOKEN;
    const originalFetch = global.fetch;

    afterEach(() => {
        if (originalUrl === undefined) delete process.env.RADAR_API_URL;
        else process.env.RADAR_API_URL = originalUrl;
        if (originalToken === undefined) delete process.env.RADAR_API_TOKEN;
        else process.env.RADAR_API_TOKEN = originalToken;
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test('falha fechada quando a integração não está configurada', async () => {
        delete process.env.RADAR_API_URL;
        delete process.env.RADAR_API_TOKEN;
        await expect(radar.consultarOportunidades({ ufs: ['SP'], daysAhead: 30, category: 'todas', minScore: 0 }))
            .rejects.toMatchObject({ statusCode: 503 });
    });

    test('envia filtros e credencial de serviço sem expor o token na resposta', async () => {
        process.env.RADAR_API_URL = 'https://radar.example.com';
        process.env.RADAR_API_TOKEN = 'x'.repeat(40);
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ count: 0, opportunities: [], source: 'PNCP' })
        });

        const result = await radar.consultarOportunidades({ ufs: ['SP', 'RJ'], q: 'lâmpada', modalidades: ['dispensa'], daysAhead: 15, category: 'escritorio', minScore: 40 });
        const [urlChamada, options] = global.fetch.mock.calls[0];
        // O serviço passa um objeto URL ao fetch; o texto da URL é o que importa aqui.
        const url = String(urlChamada);

        const params = new URL(url).searchParams;
        expect(params.get('ufs')).toBe('SP,RJ');
        expect(params.get('q')).toBe('lâmpada');
        expect(params.get('modalidades')).toBe('dispensa');
        expect(url).toContain('daysAhead=15');
        expect(url).toContain('category=escritorio');
        expect(url).toContain('minScore=40');
        expect(options.headers.Authorization).toBe(`Bearer ${'x'.repeat(40)}`);
        expect(JSON.stringify(result)).not.toContain('Authorization');
    });

    test('converte falha externa em erro 502 sem repassar detalhes', async () => {
        process.env.RADAR_API_URL = 'https://radar.example.com';
        process.env.RADAR_API_TOKEN = 'x'.repeat(40);
        global.fetch = jest.fn().mockRejectedValue(new Error('internal host detail'));

        await expect(radar.consultarOportunidades({ ufs: ['SP'], daysAhead: 30, category: 'todas', minScore: 0 }))
            .rejects.toMatchObject({ statusCode: 502, message: 'Não foi possível consultar o Radar neste momento.' });
    });

    test('lista vazia de estados vira "todos" e omite texto vazio', async () => {
        process.env.RADAR_API_URL = 'https://radar.example.com';
        process.env.RADAR_API_TOKEN = 'x'.repeat(40);
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ count: 0, opportunities: [] }) });

        await radar.consultarOportunidades({ ufs: [], q: '', modalidades: [], daysAhead: 30, category: 'todas', minScore: 0 });
        const params = new URL(String(global.fetch.mock.calls[0][0])).searchParams;
        expect(params.get('ufs')).toBe('todos');
        expect(params.has('q')).toBe(false);
        expect(params.has('modalidades')).toBe(false);
    });

    test('pontuação envia os editais por POST com o token e os filtros', async () => {
        process.env.RADAR_API_URL = 'https://radar.example.com';
        process.env.RADAR_API_TOKEN = 'x'.repeat(40);
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ count: 1, opportunities: [{ id: '1' }] }) });

        const items = [{ description: 'Papel A4', uf: 'SP' }];
        await radar.pontuarOportunidades({ items, totalPncp: 10, filtros: { ufs: ['SP'], q: 'papel', modalidades: ['dispensa'], daysAhead: 30 } });
        const [url, options] = global.fetch.mock.calls[0];
        expect(String(url)).toBe('https://radar.example.com/api/opportunities/score');
        expect(options.method).toBe('POST');
        expect(options.headers.Authorization).toBe(`Bearer ${'x'.repeat(40)}`);
        expect(JSON.parse(options.body)).toEqual({ items, totalPncp: 10, filters: { ufs: ['SP'], q: 'papel', modalidades: ['dispensa'], daysAhead: 30 } });
    });

    test('pontuação falha fechada sem integração configurada', async () => {
        delete process.env.RADAR_API_URL;
        await expect(radar.pontuarOportunidades({ items: [], filtros: { ufs: [], q: '', modalidades: [], daysAhead: 30 } }))
            .rejects.toMatchObject({ statusCode: 503 });
    });
});
