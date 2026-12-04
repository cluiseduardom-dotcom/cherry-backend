const fs = require('node:fs');
const path = require('node:path');
const { listarMigrations } = require('../../src/database/migrate');

const SQL = fs.readFileSync(path.join(__dirname, '../../src/database/migrations/141_consignacao_remessas.sql'), 'utf8');
const EXECUTAVEL = SQL.replace(/--.*$/gm, '');

describe('migration 141 — remessa de consignação (esquema)', () => {
    test('está no runner', async () => {
        expect((await listarMigrations()).map((m) => m.versao)).toContain(141);
    });

    test('só acrescenta e é idempotente: em produtos só colunas novas com padrão, nenhum dado é apagado ou reescrito', () => {
        expect(EXECUTAVEL).not.toMatch(/\b(DROP TABLE|TRUNCATE|DELETE FROM|UPDATE\s+\w+\s+SET|DROP COLUMN|ALTER COLUMN)\b/i);
        expect(EXECUTAVEL.match(/CREATE TABLE IF NOT EXISTS/g)).toHaveLength(2);
        expect(EXECUTAVEL.match(/CREATE TABLE/g)).toHaveLength(2);
        expect(EXECUTAVEL.match(/ALTER TABLE produtos ADD COLUMN IF NOT EXISTS/g)).toHaveLength(3);
        expect(EXECUTAVEL).toMatch(/ADD COLUMN IF NOT EXISTS origem VARCHAR\(12\) NOT NULL DEFAULT 'proprio'/);
        expect(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX/g).length).toBe(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/g).length);
    });

    test('dono da remessa e dos itens é a consignante; referências a tabelas de tenant são compostas', () => {
        expect(EXECUTAVEL.match(/^\s+empresa_id\s+INTEGER\s+NOT NULL REFERENCES empresas\(id\)/gm)).toHaveLength(2);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(vinculo_id, empresa_id\) REFERENCES vinculos_consignacao \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(transferencia_id, empresa_id\) REFERENCES transferencias_estoque \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(criado_por, empresa_id\) REFERENCES usuarios \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(resolvido_por, resolvido_por_empresa_id\) REFERENCES usuarios \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(produto_id, empresa_id\) REFERENCES produtos \(id, empresa_id\)/);
        // O produto criado na consignatária é conferido com a empresa dela.
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(produto_consignatario_id, empresa_consignataria_id\) REFERENCES produtos \(id, empresa_id\)/);
    });

    test('o banco confere a conta do repasse e congela os valores por item', () => {
        expect(EXECUTAVEL).toMatch(/valor_repasse = round\(preco_referencia \* \(100 - comissao_pct\) \/ 100, 2\)/);
        expect(EXECUTAVEL).toMatch(/preco_referencia > 0/);
        expect(EXECUTAVEL).toMatch(/comissao_pct >= 0 AND comissao_pct < 100/);
    });

    test('uma remessa por transferência e um produto consignado por (empresa, vínculo, produto de origem)', () => {
        expect(EXECUTAVEL).toMatch(/uq_remessas_consignacao_transferencia ON remessas_consignacao \(empresa_id, transferencia_id\)/);
        expect(EXECUTAVEL).toMatch(/uq_produtos_consignado_origem\s+ON produtos \(empresa_id, consignacao_vinculo_id, consignacao_produto_origem_id\) WHERE origem = 'consignado'/);
        expect(EXECUTAVEL).toMatch(/origem = 'proprio' AND consignacao_vinculo_id IS NULL AND consignacao_produto_origem_id IS NULL/);
    });
});
