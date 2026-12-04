const { gerarCodigo, normalizarCodigo, hashCodigo } = require('../../src/utils/conviteConsignacao');
const { ALFABETO_CONVITE } = require('../../src/constants/consignacao');
const { aceitarConviteSchema, criarVinculoSchema } = require('../../src/validations/consignacaoValidation');

describe('código de convite de consignação', () => {
    test('formato XXXXX-XXXXX, só com o alfabeto sem caracteres ambíguos', () => {
        for (let i = 0; i < 200; i += 1) {
            const c = gerarCodigo();
            expect(c).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
            for (const ch of c.replace('-', '')) expect(ALFABETO_CONVITE).toContain(ch);
            expect(c).not.toMatch(/[01OIL]/);
        }
    });

    test('códigos não se repetem em sequência (sorteio criptográfico)', () => {
        const vistos = new Set(Array.from({ length: 500 }, gerarCodigo));
        expect(vistos.size).toBe(500);
    });

    test('normaliza como a pessoa digita e recusa o que não tem o formato', () => {
        expect(normalizarCodigo(' abcde-fghjk ')).toBe('ABCDEFGHJK');
        expect(normalizarCodigo('ABCDE FGHJK')).toBe('ABCDEFGHJK');
        expect(normalizarCodigo('ABCDE-FGHJ')).toBeNull();
        expect(normalizarCodigo('ABCDE-FGHJ0')).toBeNull();
        expect(normalizarCodigo('ABCDE-FGHJKL')).toBeNull();
        expect(normalizarCodigo(12345)).toBeNull();
        expect(normalizarCodigo(undefined)).toBeNull();
    });

    test('o hash é SHA-256 em hex, estável e diferente do código', () => {
        const h = hashCodigo('ABCDEFGHJK');
        expect(h).toMatch(/^[0-9a-f]{64}$/);
        expect(hashCodigo('ABCDEFGHJK')).toBe(h);
        expect(h).not.toContain('ABCDEFGHJK');
    });
});

describe('validação do vínculo', () => {
    test('comissão: 0 ≤ p < 100, até 2 casas', () => {
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15 }).success).toBe(true);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 12.5 }).success).toBe(true);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 0.07 }).success).toBe(true);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 100 }).success).toBe(false);
        expect(criarVinculoSchema.safeParse({ comissao_pct: -1 }).success).toBe(false);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15.555 }).success).toBe(false);
        expect(criarVinculoSchema.safeParse({ comissao_pct: '15' }).success).toBe(false);
        expect(criarVinculoSchema.safeParse({}).success).toBe(false);
    });

    test('campos fechados: empresa nunca vem do corpo', () => {
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15, empresa_id: 2 }).success).toBe(false);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15, empresa_consignataria_id: 2 }).success).toBe(false);
        expect(aceitarConviteSchema.safeParse({ codigo: 'ABCDE-FGHJK', empresa_id: 2 }).success).toBe(false);
    });

    test('prazo de devolução e periodicidade', () => {
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15, prazo_devolucao_dias: 7, periodicidade_acerto: 'mensal' }).success).toBe(true);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15, prazo_devolucao_dias: 91 }).success).toBe(false);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15, prazo_devolucao_dias: 2.5 }).success).toBe(false);
        expect(criarVinculoSchema.safeParse({ comissao_pct: 15, periodicidade_acerto: 'anual' }).success).toBe(false);
        expect(aceitarConviteSchema.safeParse({ codigo: 'X', prazo_devolucao_dias: 10 }).success).toBe(true);
    });
});
