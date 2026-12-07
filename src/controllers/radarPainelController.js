const { z } = require('zod');
const AppError = require('../errors/AppError');
const radar = require('../services/radarPainelService');

const querySchema = z.object({
    uf: z.string().trim().length(2).default('SP').transform((v) => v.toUpperCase()),
    daysAhead: z.coerce.number().int().min(1).max(90).default(30),
    category: z.enum(['escritorio', 'embalagens', 'informatica', 'outros', 'todas']).default('todas'),
    minScore: z.coerce.number().min(0).max(100).default(0)
});

async function oportunidades(req, res, next) {
    try {
        const parsed = querySchema.safeParse(req.query);
        if (!parsed.success) {
            throw new AppError('Filtros do Radar inválidos.', 400);
        }
        const data = await radar.consultarOportunidades(parsed.data);
        res.set('Cache-Control', 'no-store');
        return res.json({ success: true, data });
    } catch (error) {
        return next(error);
    }
}

module.exports = { oportunidades };
