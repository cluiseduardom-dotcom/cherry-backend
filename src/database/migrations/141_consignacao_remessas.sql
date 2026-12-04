-- 141: consignação entre empresas, fatia 2: remessa de peças da consignante para a consignatária. Só acrescenta; idempotente.
--
-- Fluxo (ver docs/CONSIGNACAO.md):
--   1. A consignante cria a remessa: uma transferência PENDENTE da origem (Central ou maleta) para o local consignado do
--      vínculo. A mercadoria fica "Em trânsito" na consignante, como em toda transferência.
--   2. A consignatária aceita: a transferência é concluída na consignante e, na MESMA transação, cada peça vira (ou reforça)
--      um produto "de terceiro" no estoque da consignatária, com custo = repasse. O custo de aquisição nunca atravessa.
--   3. A consignatária recusa ou a consignante cancela: a mercadoria volta à origem na consignante.
--
-- Cada item congela preço de referência, comissão e repasse no envio:
--   valor_repasse = round(preco_referencia × (100 − comissao_pct) / 100, 2)
-- O banco recusa um repasse que não bata com a conta.
--
-- Produto da consignatária: `produtos.origem` passa a distinguir 'proprio' (padrão de todos os existentes) de 'consignado',
-- ligado ao vínculo e ao produto de origem. Um produto consignado por (empresa, vínculo, produto de origem).
--
-- Reversão manual (não executada pelo runner; só se nenhuma remessa existir):
--   DROP INDEX IF EXISTS uq_produtos_consignado_origem;
--   ALTER TABLE produtos DROP CONSTRAINT IF EXISTS produtos_consignacao_vinculo_fk, DROP CONSTRAINT IF EXISTS produtos_origem_consignacao_chk,
--       DROP COLUMN IF EXISTS consignacao_produto_origem_id, DROP COLUMN IF EXISTS consignacao_vinculo_id, DROP COLUMN IF EXISTS origem;
--   DROP TABLE IF EXISTS remessa_consignacao_itens; DROP TABLE IF EXISTS remessas_consignacao;

CREATE TABLE IF NOT EXISTS remessas_consignacao (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    vinculo_id INTEGER NOT NULL,
    transferencia_id INTEGER NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'pendente',
    observacao TEXT,
    criado_por INTEGER NOT NULL,
    criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
    resolvido_por INTEGER,
    resolvido_por_empresa_id INTEGER,
    resolvido_em TIMESTAMP,
    motivo_resolucao TEXT,
    CONSTRAINT remessas_consignacao_status_chk CHECK (status IN ('pendente', 'aceita', 'recusada', 'cancelada')),
    CONSTRAINT remessas_consignacao_resolucao_chk CHECK (
        (status = 'pendente' AND resolvido_por IS NULL AND resolvido_por_empresa_id IS NULL AND resolvido_em IS NULL)
        OR (status <> 'pendente' AND resolvido_por IS NOT NULL AND resolvido_por_empresa_id IS NOT NULL AND resolvido_em IS NOT NULL)
    ),
    CONSTRAINT remessas_consignacao_motivo_chk CHECK (
        status IN ('pendente', 'aceita') OR (motivo_resolucao IS NOT NULL AND length(btrim(motivo_resolucao)) >= 3)
    ),
    CONSTRAINT remessas_consignacao_vinculo_fk FOREIGN KEY (vinculo_id, empresa_id) REFERENCES vinculos_consignacao (id, empresa_id),
    CONSTRAINT remessas_consignacao_transferencia_fk FOREIGN KEY (transferencia_id, empresa_id) REFERENCES transferencias_estoque (id, empresa_id),
    CONSTRAINT remessas_consignacao_criado_por_fk FOREIGN KEY (criado_por, empresa_id) REFERENCES usuarios (id, empresa_id),
    CONSTRAINT remessas_consignacao_resolvido_por_fk FOREIGN KEY (resolvido_por, resolvido_por_empresa_id) REFERENCES usuarios (id, empresa_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_remessas_consignacao_id_empresa ON remessas_consignacao (id, empresa_id);
-- Uma transferência pertence a no máximo uma remessa.
CREATE UNIQUE INDEX IF NOT EXISTS uq_remessas_consignacao_transferencia ON remessas_consignacao (empresa_id, transferencia_id);
CREATE INDEX IF NOT EXISTS idx_remessas_consignacao_vinculo ON remessas_consignacao (empresa_id, vinculo_id, id);

CREATE TABLE IF NOT EXISTS remessa_consignacao_itens (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    remessa_id INTEGER NOT NULL,
    produto_id INTEGER NOT NULL,
    quantidade INTEGER NOT NULL,
    preco_referencia NUMERIC(10,2) NOT NULL,
    comissao_pct NUMERIC(5,2) NOT NULL,
    valor_repasse NUMERIC(10,2) NOT NULL,
    empresa_consignataria_id INTEGER,
    produto_consignatario_id INTEGER,
    CONSTRAINT remessa_consignacao_itens_quantidade_chk CHECK (quantidade > 0),
    CONSTRAINT remessa_consignacao_itens_preco_chk CHECK (preco_referencia > 0),
    CONSTRAINT remessa_consignacao_itens_comissao_chk CHECK (comissao_pct >= 0 AND comissao_pct < 100),
    CONSTRAINT remessa_consignacao_itens_repasse_chk CHECK (valor_repasse = round(preco_referencia * (100 - comissao_pct) / 100, 2)),
    CONSTRAINT remessa_consignacao_itens_destino_chk CHECK ((empresa_consignataria_id IS NULL) = (produto_consignatario_id IS NULL)),
    CONSTRAINT remessa_consignacao_itens_remessa_fk FOREIGN KEY (remessa_id, empresa_id) REFERENCES remessas_consignacao (id, empresa_id),
    CONSTRAINT remessa_consignacao_itens_produto_fk FOREIGN KEY (produto_id, empresa_id) REFERENCES produtos (id, empresa_id),
    CONSTRAINT remessa_consignacao_itens_destino_fk FOREIGN KEY (produto_consignatario_id, empresa_consignataria_id) REFERENCES produtos (id, empresa_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_remessa_consignacao_itens_produto ON remessa_consignacao_itens (remessa_id, produto_id);
CREATE INDEX IF NOT EXISTS idx_remessa_consignacao_itens_remessa ON remessa_consignacao_itens (empresa_id, remessa_id);

-- Produto da consignatária: próprio (padrão) ou consignado por um vínculo.
ALTER TABLE produtos ADD COLUMN IF NOT EXISTS origem VARCHAR(12) NOT NULL DEFAULT 'proprio';
ALTER TABLE produtos ADD COLUMN IF NOT EXISTS consignacao_vinculo_id INTEGER;
ALTER TABLE produtos ADD COLUMN IF NOT EXISTS consignacao_produto_origem_id INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'produtos_origem_consignacao_chk' AND conrelid = 'produtos'::regclass) THEN
        ALTER TABLE produtos ADD CONSTRAINT produtos_origem_consignacao_chk CHECK (
            (origem = 'proprio' AND consignacao_vinculo_id IS NULL AND consignacao_produto_origem_id IS NULL)
            OR (origem = 'consignado' AND consignacao_vinculo_id IS NOT NULL AND consignacao_produto_origem_id IS NOT NULL)
        );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'produtos_consignacao_vinculo_fk' AND conrelid = 'produtos'::regclass) THEN
        ALTER TABLE produtos ADD CONSTRAINT produtos_consignacao_vinculo_fk FOREIGN KEY (consignacao_vinculo_id) REFERENCES vinculos_consignacao (id);
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_produtos_consignado_origem
    ON produtos (empresa_id, consignacao_vinculo_id, consignacao_produto_origem_id) WHERE origem = 'consignado';
