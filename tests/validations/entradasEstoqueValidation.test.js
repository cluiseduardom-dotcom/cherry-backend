const { listarEntradasSchema, ORIGENS_ENTRADA } = require('../../src/validations/entradasEstoqueValidation');

describe('listarEntradasSchema', () => {
  test('aceita sem filtros', () => {
    expect(listarEntradasSchema.safeParse({}).success).toBe(true);
  });

  test('aceita todos os filtros, convertendo fornecedor_id para número', () => {
    const r = listarEntradasSchema.safeParse({ data_de: '2026-11-01', data_ate: '2026-11-30', origem: 'compra', fornecedor_id: '7' });
    expect(r.success).toBe(true);
    expect(r.data.fornecedor_id).toBe(7);
  });

  test.each(ORIGENS_ENTRADA)('aceita a origem %s', (origem) => {
    expect(listarEntradasSchema.safeParse({ origem }).success).toBe(true);
  });

  test.each(['venda', 'transferencia', 'perda', ''])('recusa a origem %p', (origem) => {
    const r = listarEntradasSchema.safeParse({ origem });
    expect(r.success).toBe(false);
    expect(r.error.issues[0].message).toBe('Origem da entrada inválida');
  });

  test.each(['2026-13-01', '30/11/2026', 'abc'])('recusa data inválida %p', (data_de) => {
    expect(listarEntradasSchema.safeParse({ data_de }).success).toBe(false);
  });

  test('recusa data inicial depois da final', () => {
    const r = listarEntradasSchema.safeParse({ data_de: '2026-12-01', data_ate: '2026-11-01' });
    expect(r.success).toBe(false);
    expect(r.error.issues[0].message).toBe('Data inicial não pode ser depois da data final');
  });

  test.each([0, -1, 'abc', 1.5])('recusa fornecedor_id %p', (fornecedor_id) => {
    expect(listarEntradasSchema.safeParse({ fornecedor_id }).success).toBe(false);
  });
});
