const fs = require('node:fs');
const path = require('node:path');
const { listarMigrations } = require('../../src/database/migrate');

const SQL = fs.readFileSync(path.join(__dirname, '../../src/database/migrations/143_consignacao_acertos.sql'), 'utf8');
const EXECUTAVEL = SQL.replace(/--.*$/gm, '');

describe('migration 143 — acertos de consignação (esquema)', () => {
    test('está no runner', async () => {
        expect((await listarMigrations()).map((m) => m.versao)).toContain(143);
    });

    test('só acrescenta e é idempotente', () => {
        expect(EXECUTAVEL).not.toMatch(/\b(DROP TABLE|TRUNCATE|DELETE FROM|UPDATE\s+\w+\s+SET|DROP COLUMN|ALTER COLUMN)\b/i);
        expect(EXECUTAVEL.match(/CREATE TABLE/g)).toHaveLength(1);
        expect(EXECUTAVEL).toMatch(/CREATE TABLE IF NOT EXISTS acertos_consignacao/);
        expect(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX/g).length).toBe(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/g).length);
        // A FK nova em consignacao_eventos só é criada se ainda não existir.
        expect(EXECUTAVEL).toMatch(/conname = 'consignacao_eventos_acerto_fk'/);
    });

    test('um acerto pendente por vínculo e uma conta a pagar por acerto', () => {
        expect(EXECUTAVEL).toMatch(/uq_acertos_consignacao_pendente ON acertos_consignacao \(empresa_id, vinculo_id\) WHERE status = 'pendente'/);
        expect(EXECUTAVEL).toMatch(/uq_acertos_consignacao_conta_pagar ON acertos_consignacao \(conta_pagar_id\)/);
    });

    test('referências compostas por empresa (vínculo, usuários e eventos)', () => {
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(vinculo_id, empresa_id\) REFERENCES vinculos_consignacao \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(criado_por, empresa_id\) REFERENCES usuarios \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(acerto_id, empresa_id\) REFERENCES acertos_consignacao \(id, empresa_id\)/);
    });

    test('o banco confere status, total positivo e a coerência de confirmação e recebimento', () => {
        expect(EXECUTAVEL).toMatch(/status IN \('pendente', 'confirmado', 'contestado', 'cancelado', 'recebido'\)/);
        expect(EXECUTAVEL).toMatch(/total > 0/);
        expect(EXECUTAVEL).toMatch(/data_vencimento >= data_corte/);
        expect(EXECUTAVEL).toMatch(/status NOT IN \('confirmado', 'recebido'\) OR conta_pagar_id IS NOT NULL/);
    });
});
