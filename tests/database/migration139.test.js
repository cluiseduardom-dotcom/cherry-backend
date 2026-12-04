const fs = require('node:fs');
const path = require('node:path');
const { listarMigrations } = require('../../src/database/migrate');
const { FUNCIONALIDADES } = require('../../src/constants/funcionalidades');
const { PERIODICIDADES_ACERTO, LIMITES } = require('../../src/constants/consignacao');

const SQL = fs.readFileSync(path.join(__dirname, '../../src/database/migrations/139_consignacao_vinculos.sql'), 'utf8');
const EXECUTAVEL = SQL.replace(/--.*$/gm, '');

describe('migration 139 — vínculo de consignação entre empresas (esquema)', () => {
    test('está no runner', async () => {
        expect((await listarMigrations()).map((m) => m.versao)).toContain(139);
    });

    test('só acrescenta e é idempotente: nenhuma tabela existente é alterada nem apagada', () => {
        expect(EXECUTAVEL).not.toMatch(/\b(DROP TABLE|TRUNCATE|ALTER TABLE|DELETE FROM|UPDATE\s+\w+\s+SET)\b/i);
        expect(EXECUTAVEL).not.toMatch(/schema_migrations/i);
        expect(EXECUTAVEL.match(/CREATE TABLE/g)).toHaveLength(2);
        expect(EXECUTAVEL.match(/CREATE TABLE IF NOT EXISTS/g)).toHaveLength(2);
        expect(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX/g).length).toBe(EXECUTAVEL.match(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/g).length);
        expect(EXECUTAVEL).toMatch(/INSERT INTO funcionalidades \(codigo, nome, tipo, vendavel\) VALUES\s+\('consignacao', '([^']*)', 'modulo', true\)\s+ON CONFLICT \(codigo\) DO NOTHING/);
    });

    test('o nome da funcionalidade coincide com o catálogo em src/constants', () => {
        const nome = EXECUTAVEL.match(/\('consignacao', '([^']*)', 'modulo', true\)/)[1];
        expect(FUNCIONALIDADES.find((f) => f.codigo === 'consignacao')).toEqual({ codigo: 'consignacao', tipo: 'modulo', nome, vendavel: true });
    });

    test('dono da linha é a consignante (empresa_id) e as referências a tabelas de tenant são compostas', () => {
        expect(EXECUTAVEL.match(/^\s+empresa_id\s+INTEGER\s+NOT NULL REFERENCES empresas\(id\)/gm)).toHaveLength(2);
        expect(EXECUTAVEL).toMatch(/CONSTRAINT vinculos_consignacao_local_fk FOREIGN KEY \(local_id, empresa_id\) REFERENCES locais_estoque \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/CONSTRAINT vinculos_consignacao_criado_por_fk FOREIGN KEY \(criado_por, empresa_id\) REFERENCES usuarios \(id, empresa_id\)/);
        // Quem aceita é da consignatária; quem encerra pode ser de qualquer ponta: o par (usuário, empresa) é sempre conferido.
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(aceito_por, empresa_consignataria_id\) REFERENCES usuarios \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(encerrado_por, encerrado_por_empresa_id\) REFERENCES usuarios \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(vinculo_id, empresa_id\) REFERENCES vinculos_consignacao \(id, empresa_id\)/);
        expect(EXECUTAVEL).toMatch(/FOREIGN KEY \(executado_por, executado_empresa_id\) REFERENCES usuarios \(id, empresa_id\)/);
    });

    test('regras no banco: partes distintas, comissão < 100%, base fixa no preço de referência, convite só em pendente', () => {
        expect(EXECUTAVEL).toMatch(/empresa_consignataria_id IS NULL OR empresa_consignataria_id <> empresa_id/);
        expect(EXECUTAVEL).toMatch(/comissao_pct >= 0 AND comissao_pct < 100/);
        expect(EXECUTAVEL).toMatch(/base_comissao IN \('referencia'\)/);
        expect(EXECUTAVEL).toMatch(new RegExp(`prazo_devolucao_dias BETWEEN 0 AND ${LIMITES.PRAZO_DEVOLUCAO_MAX_DIAS}`));
        expect(EXECUTAVEL).toMatch(new RegExp(`periodicidade_acerto IN \\(${PERIODICIDADES_ACERTO.map((p) => `'${p}'`).join(', ')}\\)`));
        expect(EXECUTAVEL).toMatch(/codigo_convite_hash CHAR\(64\)/);
    });

    test('unicidade: um ativo por par, um vínculo vivo por local, código só de convite pendente', () => {
        expect(EXECUTAVEL).toMatch(/uq_vinculos_consignacao_par_ativo ON vinculos_consignacao \(empresa_id, empresa_consignataria_id\) WHERE status = 'ativo'/);
        expect(EXECUTAVEL).toMatch(/uq_vinculos_consignacao_local_vivo ON vinculos_consignacao \(empresa_id, local_id\) WHERE local_id IS NOT NULL AND status IN \('pendente', 'ativo'\)/);
        expect(EXECUTAVEL).toMatch(/uq_vinculos_consignacao_convite ON vinculos_consignacao \(codigo_convite_hash\) WHERE codigo_convite_hash IS NOT NULL/);
    });

    test('trilha insert-only, liberada só na limpeza de teste', () => {
        expect(EXECUTAVEL).toMatch(/BEFORE UPDATE OR DELETE ON vinculos_consignacao_eventos/);
        expect(EXECUTAVEL).toMatch(/vertumno\.limpeza_teste/);
    });
});
