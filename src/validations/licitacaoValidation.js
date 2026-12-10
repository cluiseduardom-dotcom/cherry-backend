'use strict';

const { z } = require('zod');

// Decimal como número finito ou string "123.45" (até 4 casas). Sempre vira string: o banco grava NUMERIC sem passar por float.
const decimal = (casas = 4) => z.union([
    z.number().finite(),
    z.string().trim().regex(new RegExp(`^-?\\d{1,12}(\\.\\d{1,${casas}})?$`), 'Valor numérico inválido')
]).transform((v) => (typeof v === 'number' ? v.toFixed(casas).replace(/\.?0+$/, '') || '0' : v));

const naoNegativo = (casas) => decimal(casas).refine((v) => !v.startsWith('-'), 'Valor não pode ser negativo');
const percentual = (min, max) => decimal(4).refine((v) => Number(v) >= min && Number(v) <= max, `Percentual entre ${min} e ${max}`);
const dias = z.number().int().min(0).max(3650);
const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida (AAAA-MM-DD)')
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Data inválida');
const texto = (max) => z.string().trim().max(max);
const id = z.coerce.number().int().positive();
// Ids BIGSERIAL voltam do banco como string ("12"); o painel pode reenviá-los assim.
const idCampo = z.union([z.number().int().positive(), z.string().regex(/^\d{1,15}$/, 'Identificador inválido').transform(Number)]);

// Campo da seção A: valor + de onde veio. Só tipos simples, para nada executável/estruturado entrar.
const campoLicitacao = z.strictObject({
    valor: z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]),
    origem: z.enum(['importado', 'manual'])
});
const CAMPOS_LICITACAO = [
    'orgao', 'orgao_cnpj', 'numero_contratacao', 'numero_processo', 'modalidade', 'municipio', 'uf', 'objeto',
    'data_abertura', 'prazo_entrega', 'local_entrega', 'valor_estimado_total', 'link_pncp', 'link_edital'
];
const dadosLicitacao = z.strictObject(Object.fromEntries(CAMPOS_LICITACAO.map((c) => [c, campoLicitacao.optional()])));

const premissas = z.strictObject({
    faturamento: naoNegativo(2).nullable().optional(),
    valor_estimado_total: naoNegativo(2).nullable().optional(),
    regime_tributario: z.enum(['mei', 'simples_nacional', 'lucro_presumido', 'lucro_real', 'outro']).nullable().optional(),
    aliquota_impostos_pct: percentual(0, 100).nullable().optional(),
    aliquota_origem: texto(255).nullable().optional(),
    aliquota_validada: z.boolean().optional(),
    aliquota_validada_por: texto(160).nullable().optional(),
    despesas_variaveis_pct: percentual(0, 100).nullable().optional(),
    despesas_fixas: naoNegativo(2).nullable().optional(),
    frete_compra_adicional: naoNegativo(2).nullable().optional(),
    frete_entrega: naoNegativo(2).nullable().optional(),
    embalagem: naoNegativo(2).nullable().optional(),
    seguro: naoNegativo(2).nullable().optional(),
    outras_despesas: naoNegativo(2).nullable().optional(),
    margem_desejada_pct: percentual(-100, 100).nullable().optional(),
    margem_minima_pct: percentual(-100, 100).optional(),
    capital_disponivel: naoNegativo(2).nullable().optional(),
    prazo_pagamento_fornecedor_dias: dias.nullable().optional(),
    prazo_recebimento_orgao_dias: dias.nullable().optional()
});

const requisitos = z.array(z.strictObject({
    descricao: texto(300).min(1, 'Descreva o requisito'),
    atendido: z.boolean().nullable()
})).max(50);

const itemImportado = z.strictObject({
    numero_item: z.number().int().positive().max(100000),
    codigo_catalogo: texto(30).nullable().optional(),
    descricao: texto(4000).min(1, 'Item sem descrição'),
    marca_referencia: texto(255).nullable().optional(),
    quantidade: naoNegativo(4).refine((v) => Number(v) > 0, 'Quantidade deve ser maior que zero'),
    unidade: texto(40).nullable().optional(),
    valor_unitario_estimado: naoNegativo(4).nullable().optional(),
    valor_total_estimado: naoNegativo(2).nullable().optional(),
    origem: z.enum(['importado', 'manual']),
    dados_importados: z.record(z.string().max(60), z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()])).nullable().optional()
});

const importarSchema = z.strictObject({
    numero_controle_pncp: z.string().trim().regex(/^\d{14}-\d+-\d{1,6}\/\d{4}$/, 'Número de controle PNCP inválido'),
    origem_dados: z.enum(['pncp_navegador', 'manual']),
    // O que o painel recebeu do PNCP: só valores simples, sem aninhamento.
    dados_importados: z.record(z.string().max(60), z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()]))
        .refine((o) => Object.keys(o).length <= 80, 'Campos demais'),
    dados_licitacao: dadosLicitacao.default({}),
    itens: z.array(itemImportado).max(2000)
        .refine((l) => new Set(l.map((i) => i.numero_item)).size === l.length, 'Número de item repetido'),
    nova_versao: z.boolean().default(false)
});

const atualizarSchema = z.strictObject({
    versao_registro: z.number().int().positive(),
    premissas: premissas.optional(),
    dados_licitacao: dadosLicitacao.optional(),
    requisitos: requisitos.optional(),
    itens: z.array(z.strictObject({
        id: idCampo,
        participa: z.boolean().optional(),
        marca_referencia: texto(255).nullable().optional(),
        observacoes: texto(2000).nullable().optional()
    })).max(2000).optional()
});

const cotacaoSchema = z.strictObject({
    fornecedor_id: z.number().int().positive(),
    descricao_produto: texto(2000).min(1, 'Descreva o produto cotado'),
    codigo_catalogo: texto(30).nullable().optional(),
    marca: texto(255).nullable().optional(),
    preco_unitario: naoNegativo(4),
    frete_aquisicao: naoNegativo(2).default('0'),
    prazo_entrega_dias: dias.nullable().optional(),
    validade: data.nullable().optional(),
    garantia: texto(255).nullable().optional(),
    condicoes_pagamento: texto(255).nullable().optional(),
    emite_nota_fiscal: z.boolean().nullable().optional(),
    observacoes: texto(2000).nullable().optional(),
    cotada_em: data,
    cotacao_origem_id: idCampo.nullable().optional()
}).refine((c) => !c.validade || c.validade >= c.cotada_em, { message: 'Validade anterior à data da cotação', path: ['validade'] });

const escolherCotacaoSchema = z.strictObject({
    cotacao_id: idCampo.nullable(),
    versao_registro: z.number().int().positive()
});

const simularSchema = z.strictObject({ lances: z.array(naoNegativo(2)).min(1).max(50) });

const finalizarSchema = z.strictObject({
    versao_registro: z.number().int().positive(),
    justificativa: texto(4000).min(3, 'Informe a justificativa da decisão')
});

const cancelarSchema = z.strictObject({
    versao_registro: z.number().int().positive(),
    motivo: texto(500).min(3, 'Informe o motivo do cancelamento')
});

const disputaSchema = z.strictObject({
    versao_registro: z.number().int().positive().optional(),
    participou: z.boolean(),
    data_disputa: data.nullable().optional(),
    lance_inicial: naoNegativo(2).nullable().optional(),
    lance_final: naoNegativo(2).nullable().optional(),
    posicao_final: z.number().int().positive().max(10000).nullable().optional(),
    resultado: z.enum(['venceu', 'perdeu', 'cancelada', 'fracassada', 'desclassificada']).nullable().optional(),
    motivo_desclassificacao: texto(1000).nullable().optional(),
    valor_contratado: naoNegativo(2).nullable().optional(),
    data_contratacao: data.nullable().optional(),
    custo_efetivo_aquisicao: naoNegativo(2).nullable().optional(),
    lucro_realizado: decimal(2).nullable().optional(),
    observacoes: texto(2000).nullable().optional()
});

const listarSchema = z.object({
    status: z.enum(['rascunho', 'finalizada', 'cancelada']).optional(),
    classificacao: z.enum(['viavel', 'atencao', 'inviavel']).optional(),
    q: texto(100).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
    offset: z.coerce.number().int().min(0).default(0)
});

const fornecedorSchema = z.strictObject({
    nome: texto(255).min(2, 'Informe o nome do fornecedor'),
    razao_social: texto(255).nullable().optional(),
    nome_fantasia: texto(255).nullable().optional(),
    cnpj_cpf: z.string().trim().regex(/^\d{11}$|^\d{14}$/, 'CNPJ/CPF só com números (11 ou 14 dígitos)').nullable().optional(),
    contato: texto(255).nullable().optional(),
    email: z.string().trim().toLowerCase().email('E-mail inválido').max(255).nullable().optional(),
    telefone: z.string().trim().regex(/^\d{10,11}$/, 'Telefone com DDD, só números').nullable().optional(),
    site: z.string().trim().url('Site inválido').max(255).refine((u) => /^https?:\/\//i.test(u), 'Site deve começar com http(s)').nullable().optional(),
    condicoes_pagamento: texto(255).nullable().optional(),
    prazo_medio_entrega_dias: dias.nullable().optional(),
    observacoes: texto(2000).nullable().optional()
});

const buscaFornecedorSchema = z.object({
    q: texto(100).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50)
});

module.exports = {
    id, importarSchema, atualizarSchema, cotacaoSchema, escolherCotacaoSchema, simularSchema, finalizarSchema,
    cancelarSchema, disputaSchema, listarSchema, fornecedorSchema, buscaFornecedorSchema, CAMPOS_LICITACAO
};
