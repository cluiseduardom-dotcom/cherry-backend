jest.mock('../../src/services/radarPainelService', () => ({
    consultarOportunidades: jest.fn().mockResolvedValue({ count: 0, opportunities: [] })
}));

const radar = require('../../src/services/radarPainelService');
const controller = require('../../src/controllers/radarPainelController');

describe('radarPainelController', () => {
    beforeEach(() => jest.clearAllMocks());
    function criarResposta() {
        return {
            set: jest.fn(),
            json: jest.fn().mockReturnThis()
        };
    }

    test.each(['SP', 'sp', 'RJ', 'DF'])('aceita UF brasileira %s', async (uf) => {
        const req = { query: { uf } };
        const res = criarResposta();
        const next = jest.fn();

        await controller.oportunidades(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(radar.consultarOportunidades).toHaveBeenCalledWith(
            expect.objectContaining({ ufs: [uf.toUpperCase()] })
        );
    });

    test.each(['ZZ', 'XX', 'BR', 'São Paulo'])('rejeita UF inválida %s', async (uf) => {
        const req = { query: { uf } };
        const res = criarResposta();
        const next = jest.fn();

        await controller.oportunidades(req, res, next);

        expect(radar.consultarOportunidades).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    async function chamar(query) {
        const res = criarResposta();
        const next = jest.fn();
        await controller.oportunidades({ query }, res, next);
        return { next, args: radar.consultarOportunidades.mock.calls[0]?.[0] };
    }

    test('aceita vários estados, texto e modalidade', async () => {
        const { next, args } = await chamar({ ufs: 'sp, RJ,SP', q: '  lâmpada  led ', modalidades: 'Dispensa' });
        expect(next).not.toHaveBeenCalled();
        expect(args).toMatchObject({ ufs: ['SP', 'RJ'], q: 'lâmpada led', modalidades: ['dispensa'] });
    });

    test('"todos" vira lista vazia de estados', async () => {
        const { args } = await chamar({ ufs: 'todos' });
        expect(args.ufs).toEqual([]);
    });

    test('sem estado informado mantém SP como padrão e as duas modalidades', async () => {
        const { args } = await chamar({});
        expect(args.ufs).toEqual(['SP']);
        expect(args.modalidades).toEqual(['pregao', 'dispensa']);
    });

    test('aceita as novas categorias', async () => {
        const { next, args } = await chamar({ category: 'eletrico' });
        expect(next).not.toHaveBeenCalled();
        expect(args.category).toBe('eletrico');
    });

    test.each([
        { ufs: 'SP,XX' },
        { modalidades: 'concorrencia' },
        { q: 'a'.repeat(101) },
        { category: 'armas' }
    ])('rejeita filtro inválido %o', async (query) => {
        const { next } = await chamar(query);
        expect(radar.consultarOportunidades).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });
});
