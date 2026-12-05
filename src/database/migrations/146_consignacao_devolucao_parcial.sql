-- 146: consignação entre empresas — recebimento parcial da devolução. Só acrescenta; idempotente.
--
-- A consignante pode receber só parte das peças devolvidas (o resto não chegou, veio errado ou danificado): o recebido
-- entra no local escolhido e o não recebido volta ao estoque da consignatária e aos itens de remessa (FIFO), como numa
-- recusa. Cada linha de devolucao_consignacao_itens guarda quanto foi de fato recebido; NULL = devolução ainda não resolvida
-- (ou recusada/cancelada: nada foi recebido). Devolução recebida por inteiro tem quantidade_recebida = quantidade.
--
-- Reversão manual (não executada pelo runner; só se nenhuma devolução tiver sido recebida parcialmente):
--   ALTER TABLE devolucao_consignacao_itens DROP CONSTRAINT IF EXISTS devolucao_consignacao_itens_recebida_chk;
--   ALTER TABLE devolucao_consignacao_itens DROP COLUMN IF EXISTS quantidade_recebida;

ALTER TABLE devolucao_consignacao_itens ADD COLUMN IF NOT EXISTS quantidade_recebida INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'devolucao_consignacao_itens_recebida_chk') THEN
        ALTER TABLE devolucao_consignacao_itens
            ADD CONSTRAINT devolucao_consignacao_itens_recebida_chk
            CHECK (quantidade_recebida IS NULL OR (quantidade_recebida >= 0 AND quantidade_recebida <= quantidade));
    END IF;
END $$;

-- Devoluções já recebidas antes desta migration foram recebidas por inteiro.
UPDATE devolucao_consignacao_itens i
   SET quantidade_recebida = i.quantidade
  FROM devolucoes_consignacao d
 WHERE d.id = i.devolucao_id AND d.empresa_id = i.empresa_id AND d.status = 'recebida' AND i.quantidade_recebida IS NULL;
