const fs = require('node:fs');
const path = require('node:path');
const { listarMigrations } = require('../../src/database/migrate');

const SQL = fs.readFileSync(path.join(__dirname, '../../src/database/migrations/144_consignacao_devolucoes.sql'), 'utf8');
const EXECUTAVEL = SQL.replace(/--.*$/gm, '');

describe('migration 144 — devolução de peças consignadas (esquema)', () => {
    test('está no runner', async () => {
        expect((await listarMigrations()).map((m) => m.versao)).toContain(144);
    });

    test('só acrescenta e é idempotente', () => {
        expect(EXECUTAVEL).not.toMatch(/\b(DROP TABLE|TRUNCATE|DELETE FROM|UPDATE\s+\w+\s+SET|DROP COLUMN|ALTER COLUMN|ALTER TABLE)\b/i);
        expect(EXECUTAVEL.match(/CREATE TABLE/g)).toHaveLength(2);
        expect(EXECUTAVEL.match(/CREATE TABLE IF NOT EXISTS/g)).toHaveLength(2);
        expect(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX/g).length).toBe(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/g).length);
    });

    test('status, destino só na recebida e motivo na recusa/cancelamento', () => {
        expect(EXECUTAVEL).toMatch(/status IN \('pendente', 'recebida', 'recusada', 'cancelada'\)/);
        expect(EXECUTAVEL).toMatch(/\(status = 'recebida'\) = \(destino_local_id IS NOT NULL\)/);
        expect(EXECUTAVEL).toMatch(/status IN \('pendente', 'recebida'\) OR \(motivo IS NOT NULL AND length\(btrim\(motivo\)\) >= 3\)/);
    });

    test('cada lado referenciado dentro da própria empresa', () => {
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(vinculo_id, empresa_id\) REFERENCES vinculos_consignacao \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(origem_local_id, empresa_consignataria_id\) REFERENCES locais_estoque \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(destino_local_id, empresa_id\) REFERENCES locais_estoque \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(criado_por, empresa_consignataria_id\) REFERENCES usuarios \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(remessa_item_id, empresa_id\) REFERENCES remessa_consignacao_itens \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(produto_consignatario_id, empresa_consignataria_id\) REFERENCES produtos \(id, empresa_id\)/);
    });
});
