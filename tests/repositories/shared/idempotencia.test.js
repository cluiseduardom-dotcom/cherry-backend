const idempotencia = require('../../../src/repositories/shared/idempotencia');

const base = { empresa_id: 1, usuario_id: 2, chave: 'chave-12345', endpoint: 'POST /x', corpo: { a: 1 } };

describe('idempotencia', () => {
    test('sem chave não faz nada e não toca no banco', async () => {
        const client = { query: jest.fn() };
        expect(await idempotencia.reservar(client, { ...base, chave: null })).toBeNull();
        expect(client.query).not.toHaveBeenCalled();
        await idempotencia.registrar(client, null, 5);
        expect(client.query).not.toHaveBeenCalled();
    });

    test('chave nova reserva e guarda o resumo do corpo', async () => {
        const client = { query: jest.fn().mockResolvedValue({ rows: [{ id: 1 }] }) };
        const reserva = await idempotencia.reservar(client, base);
        expect(reserva).toMatchObject({ repetida: false, chave: 'chave-12345', resumo: idempotencia.resumirCorpo({ a: 1 }) });
        expect(client.query.mock.calls[0][0]).toContain('ON CONFLICT (empresa_id, chave, endpoint) DO NOTHING');
    });

    test('chave repetida com o mesmo corpo devolve o recurso; com outro corpo, 422; sem recurso ainda, 409', async () => {
        const resumo = idempotencia.resumirCorpo({ a: 1 });
        const client = { query: jest.fn() };

        client.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ recurso_id: 7, resposta: { resumo } }] });
        expect(await idempotencia.reservar(client, base)).toEqual({ repetida: true, recurso_id: 7 });

        client.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ recurso_id: 7, resposta: { resumo: 'outro' } }] });
        await expect(idempotencia.reservar(client, base)).rejects.toMatchObject({ statusCode: 422 });

        client.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ recurso_id: null, resposta: { resumo } }] });
        await expect(idempotencia.reservar(client, base)).rejects.toMatchObject({ statusCode: 409 });
    });
});
