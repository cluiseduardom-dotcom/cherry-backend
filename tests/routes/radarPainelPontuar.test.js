const request = require('supertest');
const app = require('../../src/app');

// A rota de pontuação tem parser próprio (1 MB) aplicado depois da autenticação: sem sessão,
// um corpo grande é recusado por falta de credencial, sem o servidor ler o corpo inteiro.
describe('POST /painel/radar/oportunidades/pontuar', () => {
    test('exige sessão do painel antes de ler o corpo', async () => {
        const res = await request(app)
            .post('/painel/radar/oportunidades/pontuar')
            .set('Content-Type', 'application/json')
            .send(JSON.stringify({ items: [{ description: 'x'.repeat(500_000) }], filtros: {} }));
        expect(res.status).toBe(401);
    });

    test('outras rotas seguem com o limite padrão do parser global', async () => {
        const res = await request(app)
            .post('/painel/auth/login')
            .set('Content-Type', 'application/json')
            .send(JSON.stringify({ email: 'a@b.c', senha: 'x'.repeat(200_000) }));
        expect(res.status).toBe(413);
    });
});
