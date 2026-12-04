-- 144: consignação entre empresas, fatia 5: devolução de peças não vendidas à consignante. Só acrescenta; idempotente.
--
-- Fluxo (docs/CONSIGNACAO.md) — como na remessa, quem envia cria e quem recebe aceita:
--   1. A consignatária CRIA a devolução: as peças saem do estoque dela na hora (não podem mais ser vendidas) e os itens
--      de remessa de onde vieram são baixados em FIFO. Na consignante, as peças continuam no local consignado do vínculo.
--   2. A consignante RECEBE: na mesma transação, as peças saem do local consignado e entram no local escolhido por ela.
--   3. A consignante RECUSA (peças não chegaram) ou a consignatária CANCELA: as peças voltam ao estoque da consignatária e
--      os itens de remessa voltam a tê-las.
-- Devolução não é dinheiro: não gera evento de consignação nem entra no acerto.
--
-- Reversão manual (não executada pelo runner; só sem devoluções):
--   DROP TABLE IF EXISTS devolucao_consignacao_itens; DROP TABLE IF EXISTS devolucoes_consignacao;

CREATE TABLE IF NOT EXISTS devolucoes_consignacao (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    vinculo_id INTEGER NOT NULL,
    empresa_consignataria_id INTEGER NOT NULL REFERENCES empresas(id),
    origem_local_id INTEGER NOT NULL,
    destino_local_id INTEGER,
    status VARCHAR(10) NOT NULL DEFAULT 'pendente',
    observacao TEXT,
    criado_por INTEGER NOT NULL,
    criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
    resolvido_por INTEGER,
    resolvido_por_empresa_id INTEGER,
    resolvido_em TIMESTAMP,
    motivo TEXT,
    CONSTRAINT devolucoes_consignacao_status_chk CHECK (status IN ('pendente', 'recebida', 'recusada', 'cancelada')),
    CONSTRAINT devolucoes_consignacao_partes_chk CHECK (empresa_consignataria_id <> empresa_id),
    CONSTRAINT devolucoes_consignacao_destino_chk CHECK ((status = 'recebida') = (destino_local_id IS NOT NULL)),
    CONSTRAINT devolucoes_consignacao_resolucao_chk CHECK (
        (status = 'pendente' AND resolvido_por IS NULL AND resolvido_por_empresa_id IS NULL AND resolvido_em IS NULL)
        OR (status <> 'pendente' AND resolvido_por IS NOT NULL AND resolvido_por_empresa_id IS NOT NULL AND resolvido_em IS NOT NULL)
    ),
    CONSTRAINT devolucoes_consignacao_motivo_chk CHECK (
        status IN ('pendente', 'recebida') OR (motivo IS NOT NULL AND length(btrim(motivo)) >= 3)
    ),
    CONSTRAINT devolucoes_consignacao_vinculo_fk FOREIGN KEY (vinculo_id, empresa_id) REFERENCES vinculos_consignacao (id, empresa_id),
    CONSTRAINT devolucoes_consignacao_origem_fk FOREIGN KEY (origem_local_id, empresa_consignataria_id) REFERENCES locais_estoque (id, empresa_id),
    CONSTRAINT devolucoes_consignacao_destino_fk FOREIGN KEY (destino_local_id, empresa_id) REFERENCES locais_estoque (id, empresa_id),
    CONSTRAINT devolucoes_consignacao_criado_por_fk FOREIGN KEY (criado_por, empresa_consignataria_id) REFERENCES usuarios (id, empresa_id),
    CONSTRAINT devolucoes_consignacao_resolvido_por_fk FOREIGN KEY (resolvido_por, resolvido_por_empresa_id) REFERENCES usuarios (id, empresa_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_devolucoes_consignacao_id_empresa ON devolucoes_consignacao (id, empresa_id);
CREATE INDEX IF NOT EXISTS idx_devolucoes_consignacao_vinculo ON devolucoes_consignacao (empresa_id, vinculo_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_devolucoes_consignacao_consignataria ON devolucoes_consignacao (empresa_consignataria_id, id DESC);

-- Um item por item de remessa de onde as peças vieram (FIFO): congela referência e repasse daquele envio.
CREATE TABLE IF NOT EXISTS devolucao_consignacao_itens (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    devolucao_id INTEGER NOT NULL,
    remessa_item_id INTEGER NOT NULL,
    produto_id INTEGER NOT NULL,
    empresa_consignataria_id INTEGER NOT NULL,
    produto_consignatario_id INTEGER NOT NULL,
    quantidade INTEGER NOT NULL,
    preco_referencia NUMERIC(10,2) NOT NULL,
    valor_repasse NUMERIC(10,2) NOT NULL,
    CONSTRAINT devolucao_consignacao_itens_quantidade_chk CHECK (quantidade > 0),
    CONSTRAINT devolucao_consignacao_itens_devolucao_fk FOREIGN KEY (devolucao_id, empresa_id) REFERENCES devolucoes_consignacao (id, empresa_id),
    CONSTRAINT devolucao_consignacao_itens_remessa_item_fk FOREIGN KEY (remessa_item_id, empresa_id) REFERENCES remessa_consignacao_itens (id, empresa_id),
    CONSTRAINT devolucao_consignacao_itens_produto_fk FOREIGN KEY (produto_id, empresa_id) REFERENCES produtos (id, empresa_id),
    CONSTRAINT devolucao_consignacao_itens_destino_fk FOREIGN KEY (produto_consignatario_id, empresa_consignataria_id) REFERENCES produtos (id, empresa_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_devolucao_consignacao_itens_remessa_item ON devolucao_consignacao_itens (devolucao_id, remessa_item_id);
CREATE INDEX IF NOT EXISTS idx_devolucao_consignacao_itens_devolucao ON devolucao_consignacao_itens (empresa_id, devolucao_id);
