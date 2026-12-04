const { z } = require('zod');
const { PERIODICIDADES_ACERTO, LIMITES } = require('../constants/consignacao');

const motivo = z.string({ error: 'Motivo é obrigatório' }).trim().min(3, 'Motivo deve ter ao menos 3 caracteres').max(300, 'Motivo muito longo');

const prazoDevolucao = z.number({ error: 'Prazo de devolução inválido' })
    .int('Prazo de devolução deve ser em dias inteiros')
    .min(0, 'Prazo de devolução inválido')
    .max(LIMITES.PRAZO_DEVOLUCAO_MAX_DIAS, `Prazo de devolução máximo: ${LIMITES.PRAZO_DEVOLUCAO_MAX_DIAS} dias`);

// Percentual com até 2 casas, 0 ≤ p < 100 (100% de comissão não deixaria repasse algum).
const comissaoPct = z.number({ error: 'Comissão é obrigatória' })
    .min(0, 'Comissão inválida')
    .lt(100, 'Comissão deve ser menor que 100%')
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, 'Comissão com no máximo 2 casas decimais');

const criarVinculoSchema = z.object({
    comissao_pct: comissaoPct,
    prazo_devolucao_dias: prazoDevolucao.optional(),
    periodicidade_acerto: z.enum(PERIODICIDADES_ACERTO, { error: 'Periodicidade de acerto inválida (semanal, quinzenal ou mensal)' }).optional(),
    compartilha_preco_venda: z.boolean({ error: 'compartilha_preco_venda deve ser verdadeiro ou falso' }).optional(),
    local_id: z.number({ error: 'Local inválido' }).int('Local inválido').positive('Local inválido').optional(),
    observacao: z.string().trim().max(500, 'Observação muito longa').optional()
}).strict();

const codigo = z.string({ error: 'Informe o código do convite' }).trim().min(1, 'Informe o código do convite').max(20, 'Código inválido');

const consultarConviteSchema = z.object({ codigo }).strict();

// A consignatária pode ajustar o prazo de devolução à política dela no aceite (padrão: o proposto).
const aceitarConviteSchema = z.object({ codigo, prazo_devolucao_dias: prazoDevolucao.optional() }).strict();

const motivoSchema = z.object({ motivo }).strict();

const semCorpoSchema = z.object({}).strict();

const listarVinculosSchema = z.object({
    status: z.enum(['pendente', 'ativo', 'cancelado', 'encerrado'], { error: 'Status inválido' }).optional()
});

module.exports = {
    criarVinculoSchema, consultarConviteSchema, aceitarConviteSchema, motivoSchema, semCorpoSchema, listarVinculosSchema
};
