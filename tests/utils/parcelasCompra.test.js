const { planejarContasPagar } = require('../../src/utils/parcelasCompra');

const base = { compraId: 4, dataCompra: '2026-11-27' };
const soma = (contas) => Math.round(contas.reduce((acc, c) => acc + c.valor * 100, 0)) / 100;

describe('planejarContasPagar', () => {
  test('sem entrada e 1 parcela: 1 conta, descrição simples, vencimento = data + prazo (comportamento de sempre)', () => {
    const contas = planejarContasPagar({ ...base, valorTotal: 647.15, diasPrazo: 30 });

    expect(contas).toEqual([{ numero: 1, total: 1, descricao: 'Compra #4', valor: 647.15, vencimento: '2026-12-27' }]);
  });

  test('2 parcelas iguais a cada 30 dias vencem em 30 e 60 dias', () => {
    const contas = planejarContasPagar({ ...base, valorTotal: 600, diasPrazo: 30, parcelas: 2 });

    expect(contas.map((c) => [c.numero, c.descricao, c.valor, c.vencimento])).toEqual([
      [1, 'Compra #4 — parcela 1/2', 300, '2026-12-27'],
      [2, 'Compra #4 — parcela 2/2', 300, '2027-01-26']
    ]);
  });

  test('a última parcela absorve os centavos que sobram e a soma fecha no total', () => {
    const contas = planejarContasPagar({ ...base, valorTotal: 647.15, diasPrazo: 30, parcelas: 2 });

    expect(contas.map((c) => c.valor)).toEqual([323.57, 323.58]);
    expect(soma(contas)).toBe(647.15);

    const tres = planejarContasPagar({ ...base, valorTotal: 100, diasPrazo: 30, parcelas: 3 });
    expect(tres.map((c) => c.valor)).toEqual([33.33, 33.33, 33.34]);
    expect(soma(tres)).toBe(100);
  });

  test('entrada vence na data da compra (conta 0) e o saldo é dividido nas parcelas', () => {
    const contas = planejarContasPagar({ ...base, valorTotal: 647.15, diasPrazo: 30, entrada: 200, parcelas: 2 });

    expect(contas.map((c) => [c.numero, c.total, c.descricao, c.valor, c.vencimento])).toEqual([
      [0, 2, 'Compra #4 — entrada', 200, '2026-11-27'],
      [1, 2, 'Compra #4 — parcela 1/2', 223.57, '2026-12-27'],
      [2, 2, 'Compra #4 — parcela 2/2', 223.58, '2027-01-26']
    ]);
    expect(soma(contas)).toBe(647.15);
  });

  test('entrada + saldo em 1 parcela (parcelas omitido)', () => {
    const contas = planejarContasPagar({ ...base, valorTotal: 500, diasPrazo: 30, entrada: 100 });

    expect(contas.map((c) => [c.numero, c.descricao, c.valor, c.vencimento])).toEqual([
      [0, 'Compra #4 — entrada', 100, '2026-11-27'],
      [1, 'Compra #4 — parcela 1/1', 400, '2026-12-27']
    ]);
  });

  test('prazo em meses: cada parcela vence por calendário a partir da data da compra (sem acumular clamp de fim de mês)', () => {
    const contas = planejarContasPagar({ compraId: 7, dataCompra: '2026-11-30', valorTotal: 300, mesesPrazo: 1, parcelas: 3 });

    expect(contas.map((c) => c.vencimento)).toEqual(['2026-12-30', '2027-01-30', '2027-02-28']);
  });

  test.each([100, 647.15, 1])('entrada igual ao total (%p) é recusada (400)', (entrada) => {
    expect(() => planejarContasPagar({ ...base, valorTotal: entrada === 1 ? 1 : entrada, diasPrazo: 30, entrada })).toThrow(
      expect.objectContaining({ statusCode: 400, message: 'A entrada deve ser menor que o total da compra' })
    );
  });

  test('entrada maior que o total é recusada (400)', () => {
    expect(() => planejarContasPagar({ ...base, valorTotal: 100, diasPrazo: 30, entrada: 150 })).toThrow(
      expect.objectContaining({ statusCode: 400, message: 'A entrada deve ser menor que o total da compra' })
    );
  });

  test('entrada com mais de 2 casas decimais é recusada (400)', () => {
    expect(() => planejarContasPagar({ ...base, valorTotal: 500, diasPrazo: 30, entrada: 10.005 })).toThrow(
      expect.objectContaining({ statusCode: 400 })
    );
  });

  test('saldo menor que 1 centavo por parcela é recusado (400)', () => {
    expect(() => planejarContasPagar({ ...base, valorTotal: 0.02, diasPrazo: 30, parcelas: 3 })).toThrow(
      expect.objectContaining({ statusCode: 400 })
    );
  });
});
