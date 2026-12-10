'use strict';

// Os valores esperados foram calculados à parte (à mão e conferidos com Python Decimal), não pelo motor.

const { calcularViabilidade, simularLances, EntradaViabilidadeInvalida } = require('../../src/utils/viabilidadeLicitacao');
const D = require('../../src/utils/decimalFixo');

const premissasUsp = {
    aliquota_impostos_pct: 6,
    aliquota_validada: true,
    despesas_variaveis_pct: 5,
    frete_compra_adicional: 20,
    margem_desejada_pct: 10,
    capital_disponivel: 600
};

const casoUsp = (extra = {}) => ({
    faturamento: '2121.31',
    data_referencia: '2026-12-10',
    itens: [
        { numero_item: 1, quantidade: 1, preco_compra_unitario: '505.91', cotacao_validade: '2026-12-31' }, // cilindro DR-2340
        { numero_item: 2, quantidade: 3, preco_compra_unitario: '469.00', cotacao_validade: '2026-12-31' } // toner TN-2370
    ],
    premissas: { ...premissasUsp },
    ...extra
});

describe('decimalFixo', () => {
    test('soma sem erro de ponto flutuante (0,1 + 0,2)', () => {
        expect(D.paraTexto(D.soma(D.dec(0.1), D.dec(0.2)))).toBe('0.30');
        expect(D.soma(D.dec('0.1'), D.dec('0.2'))).toBe(D.dec('0.3'));
    });
    test('arredondamento meio para longe do zero, teto e piso', () => {
        expect(D.paraTexto(D.arredondar(D.dec('127.2786')))).toBe('127.28');
        expect(D.paraTexto(D.arredondar(D.dec('-44.945')))).toBe('-44.95');
        expect(D.paraTexto(D.teto(D.dec('2446.7215')))).toBe('2446.73');
        expect(D.paraTexto(D.teto(D.dec('-1.001')))).toBe('-1.00');
        expect(D.paraTexto(D.piso(D.dec('1655.8349')))).toBe('1655.83');
        expect(D.paraTexto(D.piso(D.dec('-1.001')))).toBe('-1.01');
    });
    test('divisão por zero e entradas inválidas', () => {
        expect(() => D.div(D.UM, D.ZERO)).toThrow(RangeError);
        expect(() => D.dec('1,5')).toThrow(D.ValorDecimalInvalido);
        expect(() => D.dec(Number.NaN)).toThrow(D.ValorDecimalInvalido);
        expect(() => D.dec(undefined)).toThrow(D.ValorDecimalInvalido);
    });
});

describe('caso USP (cilindro DR-2340 + 3 toners TN-2370)', () => {
    const r = calcularViabilidade(casoUsp());

    test('valores esperados da especificação', () => {
        expect(r.mercadorias).toBe('1912.91'); // 505,91 + 3 × 469,00
        expect(r.fretes_compra).toBe('20.00');
        expect(r.custo_direto).toBe('1932.91'); // desembolso de compra e frete
        expect(r.impostos).toBe('127.28'); // 2121,31 × 6% = 127,2786
        expect(r.despesas_variaveis).toBe('106.07'); // 2121,31 × 5% = 106,0655
        expect(r.lucro).toBe('-44.95'); // 2121,31 − 1932,91 − 127,28 − 106,07
        expect(r.margem_pct).toBe('-2.12'); // −44,95 / 2121,31 = −2,119%
        expect(r.capital_necessario).toBe('1932.91');
        expect(r.capital_adicional).toBe('1332.91'); // 1932,91 − 600
        expect(r.teto_compra_mercadorias).toBe('1655.83'); // 2121,31 × 0,79 − 20 = 1655,8349 (piso)
    });

    test('indicadores distintos: preço mínimo (margem 10%) e lance mínimo (margem 0%)', () => {
        expect(r.preco_minimo_venda).toBe('2446.73'); // 1932,91 / 0,79 = 2446,7215 (teto)
        expect(r.lance_minimo_aceitavel).toBe('2171.81'); // 1932,91 / 0,89 = 2171,8090 (teto)
        expect(r.valor_estimado_total).toBe(null); // não informado e itens sem valor estimado
    });

    test('é inviável e explica o motivo', () => {
        expect(r.classificacao).toBe('inviavel');
        expect(r.motivos).toContainEqual({ tipo: 'inviavel', mensagem: 'Prejuízo estimado de R$ 44,95.' });
        expect(r.motivos).toContainEqual({ tipo: 'atencao', mensagem: 'Necessita R$ 1.332,91 de capital adicional.' });
    });

    test('lance no preço mínimo atinge a margem desejada', () => {
        const no = calcularViabilidade(casoUsp({ faturamento: r.preco_minimo_venda }));
        expect(Number(no.margem_pct)).toBeGreaterThanOrEqual(10);
        const abaixo = calcularViabilidade(casoUsp({ faturamento: '2446.72' }));
        expect(Number(abaixo.margem_pct)).toBeLessThanOrEqual(10);
    });

    test('comprar exatamente no teto entrega a margem desejada (sem ultrapassar)', () => {
        const noTeto = calcularViabilidade(casoUsp({
            itens: [{ numero_item: 1, quantidade: 1, preco_compra_unitario: r.teto_compra_mercadorias, cotacao_validade: '2026-12-31' }]
        }));
        expect(Number(noTeto.margem_pct)).toBeGreaterThanOrEqual(10);
    });
});

describe('bordas', () => {
    const base = (premissas, extra = {}) => ({
        data_referencia: '2026-12-10',
        itens: [{ quantidade: 1, preco_compra_unitario: '890.00', cotacao_validade: '2027-01-31' }],
        premissas: {
            aliquota_impostos_pct: 6, aliquota_validada: true, despesas_variaveis_pct: 5, margem_desejada_pct: 0,
            capital_disponivel: 5000, prazo_pagamento_fornecedor_dias: 0, prazo_recebimento_orgao_dias: 30, ...premissas
        },
        ...extra
    });

    test('margem zero exata: lucro 0, não é prejuízo', () => {
        const r = calcularViabilidade(base({}, { faturamento: 1000 })); // 1000 − 890 − 60 − 50 = 0
        expect(r.lucro).toBe('0.00');
        expect(r.margem_pct).toBe('0.00');
        expect(r.lance_minimo_aceitavel).toBe('1000.00');
        expect(r.classificacao).toBe('viavel');
    });

    test('margem negativa abaixo do lance mínimo é inviável; margem positiva abaixo da desejada é atenção', () => {
        expect(calcularViabilidade(base({}, { faturamento: 999 })).classificacao).toBe('inviavel');
        const r = calcularViabilidade(base({ margem_desejada_pct: 10 }, { faturamento: 1050 }));
        expect(Number(r.lucro)).toBeGreaterThan(0);
        expect(r.classificacao).toBe('atencao');
        expect(r.motivos.some((m) => m.mensagem.startsWith('Margem de'))).toBe(true);
    });

    test('margem mínima acima de zero eleva o lance mínimo e torna inviável o lance com lucro pequeno', () => {
        const r = calcularViabilidade(base({ margem_minima_pct: 5 }, { faturamento: 1010 }));
        expect(r.lance_minimo_aceitavel).toBe('1059.53'); // 890 / 0,84 = 1059,5238
        expect(Number(r.lucro)).toBeGreaterThan(0);
        expect(r.classificacao).toBe('inviavel');
    });

    test('faturamento zero: sem divisão por zero, margem não calculável', () => {
        const r = calcularViabilidade(base({}, { faturamento: 0 }));
        expect(r.margem_pct).toBe(null);
        expect(r.lucro).toBe('-890.00');
        expect(r.classificacao).toBe('inviavel');
    });

    test('percentuais somando 100%: preço mínimo não calculável, sem exceção', () => {
        const r = calcularViabilidade(base({ aliquota_impostos_pct: 50, despesas_variaveis_pct: 30, margem_desejada_pct: 20 }, { faturamento: 1000 }));
        expect(r.preco_minimo_venda).toBe(null);
        expect(r.motivos.some((m) => m.mensagem.startsWith('Preço mínimo de venda não calculável'))).toBe(true);
    });

    test('frete zero e premissas opcionais ausentes ficam listadas como assumidas zero', () => {
        const r = calcularViabilidade(base({}, { faturamento: 1000 }));
        expect(r.fretes_compra).toBe('0.00');
        expect(r.premissas_assumidas_zero).toEqual(expect.arrayContaining(['frete_compra_adicional', 'frete_entrega', 'despesas_fixas']));
    });

    test('vários produtos, quantidades fracionárias e preços com muitas casas: arredonda por linha', () => {
        const r = calcularViabilidade({
            faturamento: '100.00',
            data_referencia: '2026-12-10',
            itens: [
                { quantidade: '2.5', preco_compra_unitario: '3.3333', frete_aquisicao: '1.10', cotacao_validade: '2026-12-31' }, // 8,33325 → 8,33
                { quantidade: '0.125', preco_compra_unitario: '19.99', frete_aquisicao: '0.90', cotacao_validade: '2026-12-31' }, // 2,49875 → 2,50
                { quantidade: 7, preco_compra_unitario: '0.015', cotacao_validade: '2026-12-31' } // 0,105 → 0,11
            ],
            premissas: { ...premissasUsp, frete_compra_adicional: 0, margem_desejada_pct: 10 }
        });
        expect(r.itens.map((i) => i.custo_mercadoria)).toEqual(['8.33', '2.50', '0.11']);
        expect(r.mercadorias).toBe('10.94');
        expect(r.fretes_compra).toBe('2.00'); // 1,10 + 0,90, cada frete uma vez
        expect(r.lucro).toBe('76.06'); // 100 − 10,94 − 2,00 − 6,00 − 5,00
        expect(r.itens[0].quantidade).toBe('2.5000');
    });

    test('frete do item e frete adicional não se sobrepõem', () => {
        const r = calcularViabilidade(casoUsp({
            itens: [{ quantidade: 1, preco_compra_unitario: 100, frete_aquisicao: 15, cotacao_validade: '2026-12-31' }]
        }));
        expect(r.fretes_compra).toBe('35.00'); // 15 do item + 20 adicional
        expect(r.custo_direto).toBe('135.00');
    });

    test('dados incompletos: lucrativo mas com item sem cotação nunca é viável', () => {
        const r = calcularViabilidade(base({}, {
            faturamento: 5000,
            itens: [
                { quantidade: 1, preco_compra_unitario: 100, cotacao_validade: '2027-01-31' },
                { numero_item: 2, quantidade: 1 }
            ]
        }));
        expect(Number(r.lucro)).toBeGreaterThan(0);
        expect(r.classificacao).toBe('atencao');
        expect(r.motivos).toContainEqual({ tipo: 'pendencia', mensagem: 'Item 2: sem preço de compra (cotação).' });
    });

    test('premissa essencial ausente impede viável', () => {
        const r = calcularViabilidade(base({ aliquota_impostos_pct: null }, { faturamento: 5000 }));
        expect(r.classificacao).toBe('atencao');
        expect(r.motivos.some((m) => m.mensagem.startsWith('Alíquota efetiva'))).toBe(true);
    });

    test('cotação vencida ou sem validade não conta como confirmada', () => {
        const vencida = calcularViabilidade(base({}, {
            faturamento: 5000, itens: [{ numero_item: 7, quantidade: 1, preco_compra_unitario: 100, cotacao_validade: '2026-12-09' }]
        }));
        expect(vencida.classificacao).toBe('atencao');
        expect(vencida.itens[0].cotacao_vencida).toBe(true);
        expect(vencida.motivos).toContainEqual({ tipo: 'pendencia', mensagem: 'Item 7: cotação vencida em 2026-12-09.' });
        const semValidade = calcularViabilidade(base({}, { faturamento: 5000, itens: [{ quantidade: 1, preco_compra_unitario: 100 }] }));
        expect(semValidade.classificacao).toBe('atencao');
    });

    test('alíquota não validada pelo contador gera atenção', () => {
        const r = calcularViabilidade(base({ aliquota_validada: false }, { faturamento: 5000 }));
        expect(r.classificacao).toBe('atencao');
    });

    test('fornecedor com prazo maior que o do órgão não consome capital com mercadoria', () => {
        const r = calcularViabilidade(base({
            prazo_pagamento_fornecedor_dias: 45, prazo_recebimento_orgao_dias: 30, frete_entrega: 25, capital_disponivel: 0
        }, { faturamento: 2000 }));
        expect(r.capital_necessario).toBe('25.00');
        expect(r.capital_adicional).toBe('25.00');
    });

    test('valor estimado vem dos itens quando não informado e vira o faturamento padrão', () => {
        const r = calcularViabilidade(base({}, {
            itens: [{ quantidade: 4, valor_unitario_estimado: '250.005', preco_compra_unitario: 200, cotacao_validade: '2027-01-31' }]
        }));
        expect(r.valor_estimado_total).toBe('1000.02'); // 4 × 250,005 = 1000,02
        expect(r.faturamento).toBe('1000.02');
    });

    test('requisito obrigatório não atendido torna inviável; não confirmado gera atenção', () => {
        const ok = base({}, { faturamento: 5000 });
        expect(calcularViabilidade({ ...ok, requisitos: [{ descricao: 'Atestado de capacidade técnica', atendido: false }] }).classificacao).toBe('inviavel');
        expect(calcularViabilidade({ ...ok, requisitos: [{ descricao: 'Amostra', atendido: null }] }).classificacao).toBe('atencao');
        expect(calcularViabilidade({ ...ok, requisitos: [{ descricao: 'Amostra', atendido: true }] }).classificacao).toBe('viavel');
    });

    test('entradas inválidas são recusadas com o campo', () => {
        expect(() => calcularViabilidade({ itens: [{ quantidade: 0 }] })).toThrow(EntradaViabilidadeInvalida);
        expect(() => calcularViabilidade({ itens: [{ quantidade: -1 }] })).toThrow(/quantidade/);
        expect(() => calcularViabilidade({ itens: [{ quantidade: 1, preco_compra_unitario: -5 }] })).toThrow(/preco_compra_unitario/);
        expect(() => calcularViabilidade({ itens: [], premissas: { aliquota_impostos_pct: 101 } })).toThrow(/aliquota_impostos_pct/);
        expect(() => calcularViabilidade({ itens: [], premissas: { prazo_recebimento_orgao_dias: 1.5 } })).toThrow(/prazo/);
        expect(() => calcularViabilidade({ itens: [], data_referencia: '10/12/2026' })).toThrow(/data_referencia/);
        expect(() => calcularViabilidade({ itens: [], faturamento: 'abc' })).toThrow(/faturamento/);
        expect(() => calcularViabilidade({})).toThrow(/itens/);
    });
});

describe('simulação de lances', () => {
    test('lucro e margem por lance, com classificação', () => {
        const r = simularLances(casoUsp(), ['2121.31', '2171.81', '2446.73']);
        // 2171,81: 2171,81 − 1932,91 − 130,31 − 108,59 = 0,00
        // 2446,73: 2446,73 − 1932,91 − 146,80 − 122,34 = 244,68 (margem 10,0002%)
        expect(r.map((s) => s.lucro)).toEqual(['-44.95', '0.00', '244.68']);
        expect(r.map((s) => s.margem_pct)).toEqual(['-2.12', '0.00', '10.00']);
        expect(r[0].classificacao).toBe('inviavel');
        expect(r[1].classificacao).toBe('atencao');
    });
    test('limites da lista de lances', () => {
        expect(() => simularLances(casoUsp(), [])).toThrow(EntradaViabilidadeInvalida);
        expect(() => simularLances(casoUsp(), new Array(51).fill(1))).toThrow(EntradaViabilidadeInvalida);
    });
});
