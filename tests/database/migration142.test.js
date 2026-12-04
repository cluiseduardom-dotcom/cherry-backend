const fs = require('node:fs');
const path = require('node:path');
const { listarMigrations } = require('../../src/database/migrate');

const SQL = fs.readFileSync(path.join(__dirname, '../../src/database/migrations/142_consignacao_eventos.sql'), 'utf8');
const EXECUTAVEL = SQL.replace(/--.*$/gm, '');

describe('migration 142 — eventos de consignação (esquema)', () => {
    test('está no runner', async () => {
        expect((await listarMigrations()).map((m) => m.versao)).toContain(142);
    });

    test('só acrescenta e é idempotente', () => {
        expect(EXECUTAVEL).not.toMatch(/\b(DROP TABLE|TRUNCATE|DELETE FROM|UPDATE\s+\w+\s+SET|DROP COLUMN|ALTER COLUMN)\b/i);
        expect(EXECUTAVEL.match(/CREATE TABLE IF NOT EXISTS/g)).toHaveLength(1);
        expect(EXECUTAVEL.match(/CREATE TABLE/g)).toHaveLength(1);
        expect(EXECUTAVEL).toMatch(/ALTER TABLE remessa_consignacao_itens ADD COLUMN IF NOT EXISTS quantidade_baixada INTEGER NOT NULL DEFAULT 0/);
        expect(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX/g).length).toBe(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/g).length);
    });

    test('o banco confere o valor devido de cada tipo e a origem do evento', () => {
        expect(EXECUTAVEL).toMatch(/tipo = 'venda'\s+AND valor_devido = valor_repasse \* quantidade/);
        expect(EXECUTAVEL).toMatch(/tipo = 'estorno' AND valor_devido = -\(valor_repasse \* quantidade\)/);
        expect(EXECUTAVEL).toMatch(/tipo = 'perda'\s+AND valor_devido = preco_referencia \* quantidade/);
        expect(EXECUTAVEL).toMatch(/quantidade_baixada >= 0 AND quantidade_baixada <= quantidade/);
    });

    test('referências compostas por empresa e idempotência por item de venda, estorno e movimentação', () => {
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(vinculo_id, empresa_id\) REFERENCES vinculos_consignacao \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(remessa_item_id, empresa_id\) REFERENCES remessa_consignacao_itens \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(produto_consignatario_id, empresa_consignataria_id\) REFERENCES produtos \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(venda_id, empresa_consignataria_id\) REFERENCES vendas \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/uq_consignacao_eventos_venda ON consignacao_eventos \(item_venda_id, remessa_item_id\) WHERE tipo = 'venda'/);
        expect(EXECUTAVEL).toMatch(/uq_consignacao_eventos_estorno ON consignacao_eventos \(evento_estornado_id\) WHERE tipo = 'estorno'/);
        expect(EXECUTAVEL).toMatch(/uq_consignacao_eventos_perda ON consignacao_eventos \(movimentacao_id, remessa_item_id\) WHERE tipo = 'perda'/);
    });

    test('insert-only: só acerto_id pode ser preenchido, uma vez; limpeza de teste liberada', () => {
        expect(EXECUTAVEL).toMatch(/BEFORE UPDATE OR DELETE ON consignacao_eventos/);
        expect(EXECUTAVEL).toMatch(/OLD\.acerto_id IS NULL AND NEW\.acerto_id IS NOT NULL/);
        expect(EXECUTAVEL).toMatch(/vertumno\.limpeza_teste/);
    });
});
