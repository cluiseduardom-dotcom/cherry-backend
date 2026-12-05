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

const idPositivo = (rotulo) => z.number({ error: `${rotulo} inválido` }).int(`${rotulo} inválido`).positive(`${rotulo} inválido`);

// Preço de referência: valor em reais com até 2 casas, > 0. Ausente = preço vigente da consignante (o mais recente).
const precoReferencia = z.number({ error: 'Preço de referência inválido' })
    .positive('Preço de referência deve ser maior que zero')
    .max(99999999.99, 'Preço de referência muito alto')
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, 'Preço de referência com no máximo 2 casas decimais');

const criarRemessaSchema = z.object({
    origem_local_id: idPositivo('Local de origem'),
    itens: z.array(z.object({
        produto_id: idPositivo('Produto'),
        quantidade: idPositivo('Quantidade').max(1000000, 'Quantidade muito alta'),
        preco_referencia: precoReferencia.optional()
    }).strict(), { error: 'Informe os itens' })
        .min(1, 'Informe ao menos um item')
        .max(LIMITES.REMESSA_MAX_ITENS, `Máximo de ${LIMITES.REMESSA_MAX_ITENS} itens por remessa`),
    observacao: z.string().trim().max(500, 'Observação muito longa').optional()
}).strict().refine((d) => new Set(d.itens.map((i) => i.produto_id)).size === d.itens.length, {
    message: 'Produto repetido nos itens', path: ['itens']
});

const listarRemessasSchema = z.object({
    status: z.enum(['pendente', 'aceita', 'recusada', 'cancelada'], { error: 'Status inválido' }).optional(),
    vinculo_id: z.coerce.number({ error: 'Vínculo inválido' }).int('Vínculo inválido').positive('Vínculo inválido').optional()
});

const listarEventosSchema = z.object({
    tipo: z.enum(['venda', 'estorno', 'perda'], { error: 'Tipo inválido' }).optional(),
    vinculo_id: z.coerce.number({ error: 'Vínculo inválido' }).int('Vínculo inválido').positive('Vínculo inválido').optional()
});

const dataIso = (rotulo) => z.string({ error: `${rotulo} inválida` }).regex(/^\d{4}-\d{2}-\d{2}$/, `${rotulo} inválida (use AAAA-MM-DD)`)
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, `${rotulo} inválida`);

const fecharAcertoSchema = z.object({
    data_corte: dataIso('Data de corte').optional(),
    data_vencimento: dataIso('Data de vencimento').optional(),
    observacao: z.string().trim().max(500, 'Observação muito longa').optional()
}).strict();

const receberAcertoSchema = z.object({ data_recebimento: dataIso('Data de recebimento').optional() }).strict();

const listarAcertosSchema = z.object({
    status: z.enum(['pendente', 'confirmado', 'contestado', 'cancelado', 'recebido'], { error: 'Status inválido' }).optional(),
    vinculo_id: z.coerce.number({ error: 'Vínculo inválido' }).int('Vínculo inválido').positive('Vínculo inválido').optional()
});

const criarDevolucaoSchema = z.object({
    origem_local_id: idPositivo('Local de origem').optional(),
    itens: z.array(z.object({
        produto_id: idPositivo('Produto'),
        quantidade: idPositivo('Quantidade').max(1000000, 'Quantidade muito alta')
    }).strict(), { error: 'Informe os itens' })
        .min(1, 'Informe ao menos um item')
        .max(LIMITES.REMESSA_MAX_ITENS, `Máximo de ${LIMITES.REMESSA_MAX_ITENS} itens por devolução`),
    observacao: z.string().trim().max(500, 'Observação muito longa').optional()
}).strict().refine((d) => new Set(d.itens.map((i) => i.produto_id)).size === d.itens.length, {
    message: 'Produto repetido nos itens', path: ['itens']
});

const receberDevolucaoSchema = z.object({
    destino_local_id: idPositivo('Local de destino').optional(),
    // Quanto chegou de cada peça (0..devolvida). Sem `itens`, recebe tudo; parcial exige `motivo`.
    itens: z.array(z.object({
        produto_id: idPositivo('Produto'),
        quantidade: z.number({ error: 'Quantidade inválida' }).int('Quantidade inválida').min(0, 'Quantidade inválida').max(1000000, 'Quantidade muito alta')
    }).strict()).min(1, 'Informe ao menos um item').max(LIMITES.REMESSA_MAX_ITENS).optional(),
    motivo: z.string().trim().max(300, 'Motivo muito longo').optional()
}).strict().refine((d) => !d.itens || new Set(d.itens.map((i) => i.produto_id)).size === d.itens.length, {
    message: 'Produto repetido nos itens', path: ['itens']
});

const listarDevolucoesSchema = z.object({
    status: z.enum(['pendente', 'recebida', 'recusada', 'cancelada'], { error: 'Status inválido' }).optional(),
    vinculo_id: z.coerce.number({ error: 'Vínculo inválido' }).int('Vínculo inválido').positive('Vínculo inválido').optional()
});

const listarVinculosSchema = z.object({
    status: z.enum(['pendente', 'ativo', 'cancelado', 'encerrado'], { error: 'Status inválido' }).optional()
});

module.exports = {
    criarVinculoSchema, consultarConviteSchema, aceitarConviteSchema, motivoSchema, semCorpoSchema, listarVinculosSchema,
    criarRemessaSchema, listarRemessasSchema, listarEventosSchema, fecharAcertoSchema, receberAcertoSchema, listarAcertosSchema,
    criarDevolucaoSchema, receberDevolucaoSchema, listarDevolucoesSchema
};
