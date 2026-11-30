-- 137: compras a prazo podem ter o prazo em MESES (além de dias). Só acrescenta; idempotente; nenhuma linha existente é alterada.
--
-- Por que coluna nova e não converter meses em dias: 1 mês a partir de 27/11 vence em 27/12 (e 31/01 + 1 mês = 28/02), o que
-- "30 dias" não reproduz. O vencimento da conta a pagar é calculado no repository com somarMeses (utils/dataSaoPaulo).
--
-- Contrato: compra a prazo tem dias_prazo OU meses_prazo (nunca os dois). As compras já gravadas ficam com dias_prazo e
-- meses_prazo NULL, e continuam sendo exibidas como "N dias".
--
-- Reversão manual (não executada pelo runner):
--   ALTER TABLE compras DROP CONSTRAINT IF EXISTS ck_compras_prazo_exclusivo;
--   ALTER TABLE compras DROP CONSTRAINT IF EXISTS ck_compras_meses_prazo_faixa;
--   ALTER TABLE compras DROP COLUMN IF EXISTS meses_prazo;

ALTER TABLE compras ADD COLUMN IF NOT EXISTS meses_prazo INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_compras_meses_prazo_faixa') THEN
        ALTER TABLE compras ADD CONSTRAINT ck_compras_meses_prazo_faixa
            CHECK (meses_prazo IS NULL OR meses_prazo BETWEEN 1 AND 12);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_compras_prazo_exclusivo') THEN
        ALTER TABLE compras ADD CONSTRAINT ck_compras_prazo_exclusivo
            CHECK (dias_prazo IS NULL OR meses_prazo IS NULL);
    END IF;
END $$;
