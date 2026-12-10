'use strict';

// Motor financeiro da análise de viabilidade de licitações. Puro: não lê banco, relógio nem rede.
// É a única fonte do resultado oficial; o painel pode pré-visualizar, mas o backend recalcula e grava.
//
// Convenções:
//  - Dinheiro sai como string com 2 casas ("-44.95"), como o NUMERIC do PostgreSQL; null = não calculável.
//  - Percentuais entram em pontos percentuais (6 = 6%).
//  - Cada linha monetária é arredondada a centavos (meio para longe do zero) ANTES de somar, como numa nota
//    fiscal; por isso o caso USP dá lucro -44,95 (sem arredondar as linhas daria -44,9441).
//  - Mínimos (preço mínimo, lance mínimo) arredondam para cima; o teto de compra arredonda para baixo.
//    Assim nenhum dos três promete uma margem que o centavo arredondado não entrega.
//
// Fretes (não somar duas vezes): `frete_aquisicao` de cada item vem da cotação do fornecedor daquele item;
// `frete_compra_adicional` é frete de compra que NÃO está em nenhuma cotação (ex.: coleta única de vários
// fornecedores). `frete_entrega` é o envio ao órgão. São três valores distintos, cada um somado uma vez.
//
// Capital de giro: o que sai do caixa antes de o órgão pagar. Mercadorias e fretes de compra entram se o
// fornecedor for pago antes do recebimento do órgão (ou se os prazos não forem informados — premissa
// conservadora). Custos operacionais (entrega, embalagem, seguro, outras, despesas fixas) entram sempre.
// Impostos e despesas variáveis não entram: são tratados como pagos após o faturamento (limitação conhecida).

const D = require('./decimalFixo');

class EntradaViabilidadeInvalida extends Error {
    constructor(campo, mensagem) {
        super(`${campo}: ${mensagem}`);
        this.name = 'EntradaViabilidadeInvalida';
        this.campo = campo;
    }
}

const presente = (v) => v !== undefined && v !== null && v !== '';

function lerDecimal(valor, campo, { min, max, minExclusivo = false } = {}) {
    if (!presente(valor)) return null;
    let v;
    try {
        v = D.dec(valor);
    } catch {
        throw new EntradaViabilidadeInvalida(campo, 'valor numérico inválido');
    }
    if (min !== undefined) {
        const m = D.dec(min);
        if (minExclusivo ? v <= m : v < m) throw new EntradaViabilidadeInvalida(campo, `deve ser ${minExclusivo ? 'maior que' : 'no mínimo'} ${min}`);
    }
    if (max !== undefined && v > D.dec(max)) throw new EntradaViabilidadeInvalida(campo, `deve ser no máximo ${max}`);
    return v;
}

function lerDias(valor, campo) {
    if (!presente(valor)) return null;
    const n = Number(valor);
    if (!Number.isInteger(n) || n < 0 || n > 3650) throw new EntradaViabilidadeInvalida(campo, 'dias inválidos (inteiro de 0 a 3650)');
    return n;
}

function lerData(valor, campo) {
    if (!presente(valor)) return null;
    if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor) || Number.isNaN(Date.parse(`${valor}T00:00:00Z`))) {
        throw new EntradaViabilidadeInvalida(campo, 'data inválida (AAAA-MM-DD)');
    }
    return valor;
}

const texto = (v) => (v === null ? null : D.paraTexto(v, 2));
// "R$ 1.332,91" (milhar com ponto, decimal com vírgula), só para as mensagens dos motivos.
function moeda(v) {
    const [inteiro, centavos] = D.paraTexto(v, 2).split('.');
    const negativo = inteiro.startsWith('-');
    const milhar = (negativo ? inteiro.slice(1) : inteiro).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return `${negativo ? '-' : ''}R$ ${milhar},${centavos}`;
}

const PREMISSAS_ESSENCIAIS = {
    aliquota_impostos_pct: 'Alíquota efetiva de impostos não informada.',
    despesas_variaveis_pct: 'Percentual de despesas variáveis não informado.',
    margem_desejada_pct: 'Margem líquida desejada não informada.'
};

const PREMISSAS_OPCIONAIS = ['despesas_fixas', 'frete_compra_adicional', 'frete_entrega', 'embalagem', 'seguro', 'outras_despesas'];

function normalizar(entrada) {
    if (!entrada || typeof entrada !== 'object') throw new EntradaViabilidadeInvalida('entrada', 'ausente');
    const p = entrada.premissas || {};
    const itensBrutos = Array.isArray(entrada.itens) ? entrada.itens : null;
    if (!itensBrutos) throw new EntradaViabilidadeInvalida('itens', 'lista obrigatória');
    if (itensBrutos.length > 5000) throw new EntradaViabilidadeInvalida('itens', 'no máximo 5000 itens');

    const itens = itensBrutos.map((item, i) => {
        const base = `itens[${i}]`;
        const quantidade = lerDecimal(item?.quantidade, `${base}.quantidade`, { min: 0, minExclusivo: true });
        if (quantidade === null) throw new EntradaViabilidadeInvalida(`${base}.quantidade`, 'obrigatória');
        return {
            numero_item: item.numero_item ?? i + 1,
            quantidade,
            valor_unitario_estimado: lerDecimal(item.valor_unitario_estimado, `${base}.valor_unitario_estimado`, { min: 0 }),
            preco_compra_unitario: lerDecimal(item.preco_compra_unitario, `${base}.preco_compra_unitario`, { min: 0 }),
            frete_aquisicao: lerDecimal(item.frete_aquisicao, `${base}.frete_aquisicao`, { min: 0 }),
            cotacao_validade: lerData(item.cotacao_validade, `${base}.cotacao_validade`)
        };
    });

    const premissas = {
        aliquota_impostos_pct: lerDecimal(p.aliquota_impostos_pct, 'aliquota_impostos_pct', { min: 0, max: 100 }),
        aliquota_validada: p.aliquota_validada === true,
        despesas_variaveis_pct: lerDecimal(p.despesas_variaveis_pct, 'despesas_variaveis_pct', { min: 0, max: 100 }),
        margem_desejada_pct: lerDecimal(p.margem_desejada_pct, 'margem_desejada_pct', { min: -100, max: 100 }),
        margem_minima_pct: lerDecimal(presente(p.margem_minima_pct) ? p.margem_minima_pct : 0, 'margem_minima_pct', { min: -100, max: 100 }),
        capital_disponivel: lerDecimal(p.capital_disponivel, 'capital_disponivel', { min: 0 }),
        prazo_pagamento_fornecedor_dias: lerDias(p.prazo_pagamento_fornecedor_dias, 'prazo_pagamento_fornecedor_dias'),
        prazo_recebimento_orgao_dias: lerDias(p.prazo_recebimento_orgao_dias, 'prazo_recebimento_orgao_dias')
    };
    for (const campo of PREMISSAS_OPCIONAIS) premissas[campo] = lerDecimal(p[campo], campo, { min: 0 });

    const requisitos = (Array.isArray(entrada.requisitos) ? entrada.requisitos : []).map((r, i) => {
        if (!r || typeof r.descricao !== 'string' || !r.descricao.trim()) throw new EntradaViabilidadeInvalida(`requisitos[${i}].descricao`, 'obrigatória');
        if (![true, false, null, undefined].includes(r.atendido)) throw new EntradaViabilidadeInvalida(`requisitos[${i}].atendido`, 'deve ser verdadeiro, falso ou nulo');
        return { descricao: r.descricao.trim(), atendido: r.atendido ?? null };
    });

    return {
        faturamento: lerDecimal(entrada.faturamento, 'faturamento', { min: 0 }),
        valor_estimado_total: lerDecimal(entrada.valor_estimado_total, 'valor_estimado_total', { min: 0 }),
        data_referencia: lerData(entrada.data_referencia, 'data_referencia'),
        itens, premissas, requisitos
    };
}

function calcularViabilidade(entrada) {
    const e = normalizar(entrada);
    const p = e.premissas;
    const pendencias = [];
    const atencao = [];
    const inviavel = [];
    const assumidos = PREMISSAS_OPCIONAIS.filter((campo) => p[campo] === null);
    const v = (x) => (x === null ? D.ZERO : x);

    // Valor estimado do edital: o informado, ou a soma dos itens quando todos têm valor unitário.
    let valorEstimado = e.valor_estimado_total;
    if (valorEstimado === null && e.itens.length && e.itens.every((i) => i.valor_unitario_estimado !== null)) {
        valorEstimado = D.soma(...e.itens.map((i) => D.arredondar(D.mul(i.quantidade, i.valor_unitario_estimado))));
    }
    const faturamento = e.faturamento ?? valorEstimado;

    // Itens: custo de mercadoria por linha, arredondado a centavos.
    const itens = e.itens.map((i) => {
        const custo = i.preco_compra_unitario === null ? null : D.arredondar(D.mul(i.quantidade, i.preco_compra_unitario));
        const vencida = i.cotacao_validade !== null && e.data_referencia !== null && i.cotacao_validade < e.data_referencia;
        if (i.preco_compra_unitario === null) pendencias.push(`Item ${i.numero_item}: sem preço de compra (cotação).`);
        else if (i.cotacao_validade === null) pendencias.push(`Item ${i.numero_item}: validade da cotação não informada.`);
        else if (vencida) pendencias.push(`Item ${i.numero_item}: cotação vencida em ${i.cotacao_validade}.`);
        return {
            numero_item: i.numero_item,
            quantidade: D.paraTexto(i.quantidade, 4),
            custo_mercadoria: texto(custo),
            frete_aquisicao: texto(D.arredondar(v(i.frete_aquisicao))),
            cotacao_vencida: vencida,
            _custo: custo
        };
    });
    if (!e.itens.length) pendencias.push('Nenhum item na análise.');

    for (const [campo, mensagem] of Object.entries(PREMISSAS_ESSENCIAIS)) if (p[campo] === null) pendencias.push(mensagem);
    if (faturamento === null) pendencias.push('Lance/faturamento não informado e valor estimado do edital indisponível.');
    else if (faturamento === D.ZERO) pendencias.push('Faturamento igual a zero: margem não calculável.');
    if (p.aliquota_impostos_pct !== null && !p.aliquota_validada) atencao.push('Alíquota de impostos ainda não validada pelo contador.');

    const mercadorias = D.soma(...itens.map((i) => v(i._custo)));
    const fretesCompra = D.arredondar(D.soma(...e.itens.map((i) => v(i.frete_aquisicao)), v(p.frete_compra_adicional)));
    const custosOperacionais = D.arredondar(D.soma(
        v(p.despesas_fixas), v(p.frete_entrega), v(p.embalagem), v(p.seguro), v(p.outras_despesas)
    ));
    const custoDireto = D.soma(mercadorias, fretesCompra, custosOperacionais);
    const aliq = D.pct(v(p.aliquota_impostos_pct));
    const variaveis = D.pct(v(p.despesas_variaveis_pct));

    let impostos = null; let despesasVariaveis = null; let custoTotal = null; let lucro = null; let margem = null;
    if (faturamento !== null) {
        impostos = D.arredondar(D.mul(faturamento, aliq));
        despesasVariaveis = D.arredondar(D.mul(faturamento, variaveis));
        custoTotal = D.soma(custoDireto, impostos, despesasVariaveis);
        lucro = D.sub(faturamento, custoTotal);
        if (faturamento > D.ZERO) margem = D.arredondar(D.mul(D.div(lucro, faturamento), D.CEM));
    }

    // Preço que cobre o custo direto e ainda deixa `margemPct` depois de impostos e variáveis.
    function precoParaMargem(margemPct, rotulo) {
        if (margemPct === null) return null;
        const fator = D.sub(D.sub(D.sub(D.UM, aliq), variaveis), D.pct(margemPct));
        if (fator <= D.ZERO) {
            atencao.push(`${rotulo} não calculável: impostos, despesas variáveis e margem somam 100% ou mais.`);
            return null;
        }
        return D.teto(D.div(custoDireto, fator));
    }
    const precoMinimo = precoParaMargem(p.margem_desejada_pct, 'Preço mínimo de venda');
    const lanceMinimo = precoParaMargem(p.margem_minima_pct, 'Lance mínimo aceitável');

    let tetoCompra = null;
    if (faturamento !== null && p.margem_desejada_pct !== null) {
        const fator = D.sub(D.sub(D.sub(D.UM, aliq), variaveis), D.pct(p.margem_desejada_pct));
        tetoCompra = D.piso(D.sub(D.mul(faturamento, fator), D.sub(custoDireto, mercadorias)));
    }

    const fornecedorFinancia = p.prazo_pagamento_fornecedor_dias !== null && p.prazo_recebimento_orgao_dias !== null
        && p.prazo_pagamento_fornecedor_dias >= p.prazo_recebimento_orgao_dias;
    if (p.prazo_pagamento_fornecedor_dias === null || p.prazo_recebimento_orgao_dias === null) {
        atencao.push('Prazos de pagamento ao fornecedor e de recebimento do órgão não informados: capital calculado como pagamento à vista.');
    }
    const capitalNecessario = D.soma(fornecedorFinancia ? D.ZERO : D.soma(mercadorias, fretesCompra), custosOperacionais);
    let capitalAdicional = null;
    if (p.capital_disponivel === null) atencao.push('Capital disponível não informado.');
    else capitalAdicional = D.max(D.ZERO, D.sub(capitalNecessario, p.capital_disponivel));

    // Classificação. Custos desconhecidos só podem piorar o lucro: prejuízo com dados parciais já é inviável.
    if (lucro !== null && lucro < D.ZERO) inviavel.push(`Prejuízo estimado de ${moeda(-lucro)}.`);
    else if (lucro !== null && lanceMinimo !== null && faturamento < lanceMinimo) {
        inviavel.push(`Lance abaixo do mínimo aceitável (${moeda(lanceMinimo)}).`);
    }
    if (margem !== null && p.margem_desejada_pct !== null && lucro >= D.ZERO && margem < p.margem_desejada_pct) {
        atencao.push(`Margem de ${D.paraTexto(margem, 2)}% abaixo da desejada (${D.paraTexto(p.margem_desejada_pct, 2)}%).`);
    }
    if (capitalAdicional !== null && capitalAdicional > D.ZERO) atencao.push(`Necessita ${moeda(capitalAdicional)} de capital adicional.`);
    for (const r of e.requisitos) {
        if (r.atendido === false) inviavel.push(`Requisito obrigatório não atendido: ${r.descricao}.`);
        else if (r.atendido === null) atencao.push(`Requisito obrigatório não confirmado: ${r.descricao}.`);
    }

    let classificacao = 'viavel';
    if (inviavel.length) classificacao = 'inviavel';
    else if (pendencias.length || atencao.length) classificacao = 'atencao';

    return {
        classificacao,
        motivos: [
            ...inviavel.map((mensagem) => ({ tipo: 'inviavel', mensagem })),
            ...pendencias.map((mensagem) => ({ tipo: 'pendencia', mensagem })),
            ...atencao.map((mensagem) => ({ tipo: 'atencao', mensagem }))
        ],
        premissas_assumidas_zero: assumidos,
        valor_estimado_total: texto(valorEstimado),
        faturamento: texto(faturamento),
        mercadorias: texto(mercadorias),
        fretes_compra: texto(fretesCompra),
        custos_operacionais: texto(custosOperacionais),
        custo_direto: texto(custoDireto),
        impostos: texto(impostos),
        despesas_variaveis: texto(despesasVariaveis),
        custo_total: texto(custoTotal),
        lucro: texto(lucro),
        margem_pct: texto(margem),
        preco_minimo_venda: texto(precoMinimo),
        lance_minimo_aceitavel: texto(lanceMinimo),
        teto_compra_mercadorias: texto(tetoCompra),
        capital_necessario: texto(capitalNecessario),
        capital_adicional: texto(capitalAdicional),
        itens: itens.map(({ _custo, ...resto }) => resto)
    };
}

// Mesmo cálculo para vários lances (o resto da entrada fica igual).
function simularLances(entrada, lances) {
    if (!Array.isArray(lances) || !lances.length || lances.length > 50) {
        throw new EntradaViabilidadeInvalida('lances', 'informe de 1 a 50 lances');
    }
    return lances.map((lance) => {
        const r = calcularViabilidade({ ...entrada, faturamento: lance });
        return { lance: r.faturamento, lucro: r.lucro, margem_pct: r.margem_pct, classificacao: r.classificacao, motivos: r.motivos };
    });
}

module.exports = { calcularViabilidade, simularLances, EntradaViabilidadeInvalida };
