-- 138: uma compra a prazo pode gerar VÁRIAS contas a pagar (entrada + parcelas). Só acrescenta/afrouxa; idempotente.
--
-- Até a 137, contas_pagar.compra_id era UNIQUE (migration 012): o banco só admitia 1 conta por compra. Esta migration:
--   1) acrescenta parcela_numero (0 = entrada; 1..N = parcelas) e parcela_total (N, sem contar a entrada). As contas já
--      existentes ficam 1 e 1, ou seja, "parcela 1 de 1", que é exatamente o que elas são;
--   2) troca a unicidade de (compra_id) por (compra_id, parcela_numero): continua impossível duplicar a mesma parcela de uma
--      compra (retry/concorrência), mas deixa de limitar a uma conta por compra.
-- Nenhuma linha existente é alterada além do valor padrão das duas colunas novas.
--
-- Reversão manual (não executada pelo runner; só é possível se nenhuma compra tiver mais de uma conta):
--   DROP INDEX IF EXISTS uq_contas_pagar_compra_parcela;
--   ALTER TABLE contas_pagar ADD CONSTRAINT contas_pagar_compra_id_key UNIQUE (compra_id);
--   ALTER TABLE contas_pagar DROP COLUMN IF EXISTS parcela_total, DROP COLUMN IF EXISTS parcela_numero;

ALTER TABLE contas_pagar ADD COLUMN IF NOT EXISTS parcela_numero INTEGER NOT NULL DEFAULT 1;
ALTER TABLE contas_pagar ADD COLUMN IF NOT EXISTS parcela_total INTEGER NOT NULL DEFAULT 1;

DO $$
DECLARE
    v_constraint TEXT;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_contas_pagar_parcela') THEN
        ALTER TABLE contas_pagar ADD CONSTRAINT ck_contas_pagar_parcela
            CHECK (parcela_numero >= 0 AND parcela_total >= 1 AND parcela_numero <= parcela_total);
    END IF;

    -- A UNIQUE de compra_id foi criada inline (ADD COLUMN ... UNIQUE) e o nome automático pode variar entre bancos:
    -- localiza pela definição (única, só a coluna compra_id) em vez de assumir o nome.
    FOR v_constraint IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.conrelid = 'contas_pagar'::regclass
          AND c.contype = 'u'
          AND array_length(c.conkey, 1) = 1
          AND a.attname = 'compra_id'
    LOOP
        EXECUTE format('ALTER TABLE contas_pagar DROP CONSTRAINT %I', v_constraint);
    END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_contas_pagar_compra_parcela
    ON contas_pagar (compra_id, parcela_numero)
    WHERE compra_id IS NOT NULL;
