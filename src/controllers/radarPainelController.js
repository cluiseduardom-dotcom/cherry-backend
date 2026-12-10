const { z } = require('zod');
const AppError = require('../errors/AppError');
const radar = require('../services/radarPainelService');

const UFS_BR = [
    'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS',
    'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC',
    'SP', 'SE', 'TO'
];

const MODALIDADES = ['pregao', 'dispensa'];
// Mesmo conjunto do Radar (gironex-radar-pncp, types/pncp.ts).
const CATEGORIAS = [
    'escritorio', 'embalagens', 'informatica', 'saude', 'construcao', 'eletrico',
    'limpeza', 'alimentacao', 'mobiliario', 'veiculos', 'vestuario', 'outros', 'todas'
];

// Lista separada por vírgula, sem repetição. "todos" (ou vazio, quando permitido) = sem filtro.
function lista(permitidos, { maiusculas }) {
    return z.string().trim().max(200).transform((valor, ctx) => {
        if (valor.toLowerCase() === 'todos') return [];
        const itens = [...new Set(valor.split(',').map((v) => v.trim()).filter(Boolean)
            .map((v) => (maiusculas ? v.toUpperCase() : v.toLowerCase())))];
        if (itens.some((v) => !permitidos.includes(v))) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'valor fora da lista' });
            return z.NEVER;
        }
        return itens;
    });
}

const querySchema = z.object({
    // `ufs` (lista ou "todos") substitui `uf`; `uf` segue aceito para o painel antigo.
    ufs: lista(UFS_BR, { maiusculas: true }).optional(),
    uf: z.string().trim().transform((v) => v.toUpperCase()).pipe(z.enum(UFS_BR)).optional(),
    // Texto livre: sem caracteres de controle; o Radar repassa ao PNCP como busca.
    q: z.string().max(100).transform((v) => v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()).default(''),
    modalidades: lista(MODALIDADES, { maiusculas: false }).optional(),
    daysAhead: z.coerce.number().int().min(1).max(90).default(30),
    category: z.enum(CATEGORIAS).default('todas'),
    minScore: z.coerce.number().min(0).max(100).default(0)
}).transform(({ ufs, uf, modalidades, ...resto }) => ({
    ...resto,
    ufs: ufs ?? (uf ? [uf] : ['SP']),
    modalidades: modalidades && modalidades.length ? modalidades : MODALIDADES
}));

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

// Editais da busca do PNCP feita no navegador. O corpo vem do cliente: só campos conhecidos,
// com tamanho limitado, seguem para o Radar.
const campo = z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]).optional();
const itemSchema = z.object({
    item_url: campo, numero_controle_pncp: campo, title: campo, description: campo,
    orgao_nome: campo, orgao_cnpj: campo, uf: campo, municipio_nome: campo,
    modalidade_licitacao_id: campo, modalidade_licitacao_nome: campo,
    valor_total_estimado: campo, valor_global: campo,
    data_fim_recebimento_propostas: campo, data_inicio_recebimento_propostas: campo, data_publicacao_pncp: campo
});

const corpoPontuarSchema = z.object({
    items: z.array(itemSchema).max(1000),
    totalPncp: z.number().int().min(0).nullable().optional(),
    filtros: z.object({
        ufs: z.array(z.enum(UFS_BR)).max(27).default([]),
        q: z.string().max(100).transform((v) => v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()).default(''),
        modalidades: z.array(z.enum(MODALIDADES)).max(2).default([]),
        daysAhead: z.number().int().min(1).max(90).default(30)
    })
});

async function pontuar(req, res, next) {
    try {
        const parsed = corpoPontuarSchema.safeParse(req.body);
        if (!parsed.success) {
            throw new AppError('Dados do Radar inválidos.', 400);
        }
        const data = await radar.pontuarOportunidades(parsed.data);
        res.set('Cache-Control', 'no-store');
        return res.json({ success: true, data });
    } catch (error) {
        return next(error);
    }
}

module.exports = { oportunidades, pontuar };
