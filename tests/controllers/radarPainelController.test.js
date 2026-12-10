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
            expect.objectContaining({ uf: uf.toUpperCase() })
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
});
