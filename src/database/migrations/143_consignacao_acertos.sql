-- 143: consignação entre empresas, fatia 4: acerto do período. Só acrescenta; idempotente.
--
-- Fluxo (docs/CONSIGNACAO.md):
--   1. A consignante FECHA o acerto até uma data de corte: soma os eventos em aberto (venda, estorno, perda) até o fim
--      daquele dia em São Paulo, guarda o total e o último evento considerado, e o acerto fica 'pendente'.
--   2. A consignatária CONFIRMA: os eventos ganham acerto_id (única escrita permitida em consignacao_eventos) e nasce a
--      conta a pagar DELA, no valor do acerto. Ou CONTESTA, com motivo: nada é marcado e a consignante fecha de novo.
--   3. A consignante registra o RECEBIMENTO quando o dinheiro chega ('recebido').
-- A consignante pode cancelar um acerto pendente ou contestado. Na consignante o recebimento fica no próprio acerto:
-- contas_receber exige venda_id e não serve para um valor que não nasce de venda dela.
--
-- Reversão manual (não executada pelo runner; só sem acertos):
--   ALTER TABLE consignacao_eventos DROP CONSTRAINT IF EXISTS consignacao_eventos_acerto_fk;
--   DROP TABLE IF EXISTS acertos_consignacao;

CREATE TABLE IF NOT EXISTS acertos_consignacao (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    vinculo_id INTEGER NOT NULL,
    empresa_consignataria_id INTEGER NOT NULL REFERENCES empresas(id),
    status VARCHAR(12) NOT NULL DEFAULT 'pendente',
    data_corte DATE NOT NULL,
    data_vencimento DATE NOT NULL,
    ultimo_evento_id INTEGER NOT NULL,
    quantidade_eventos INTEGER NOT NULL,
    total NUMERIC(12,2) NOT NULL,
    observacao TEXT,
    conta_pagar_id INTEGER REFERENCES contas_pagar(id),
    data_recebimento DATE,
    criado_por INTEGER NOT NULL,
    criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
    resolvido_por INTEGER,
    resolvido_por_empresa_id INTEGER,
    resolvido_em TIMESTAMP,
    motivo TEXT,
    recebido_por INTEGER,
    recebido_em TIMESTAMP,
    CONSTRAINT acertos_consignacao_status_chk CHECK (status IN ('pendente', 'confirmado', 'contestado', 'cancelado', 'recebido')),
    CONSTRAINT acertos_consignacao_total_chk CHECK (total > 0),
    CONSTRAINT acertos_consignacao_eventos_chk CHECK (quantidade_eventos > 0),
    CONSTRAINT acertos_consignacao_partes_chk CHECK (empresa_consignataria_id <> empresa_id),
    CONSTRAINT acertos_consignacao_vencimento_chk CHECK (data_vencimento >= data_corte),
    CONSTRAINT acertos_consignacao_confirmado_chk CHECK (status NOT IN ('confirmado', 'recebido') OR conta_pagar_id IS NOT NULL),
    CONSTRAINT acertos_consignacao_recebido_chk CHECK (
        (status = 'recebido') = (data_recebimento IS NOT NULL AND recebido_por IS NOT NULL AND recebido_em IS NOT NULL)
    ),
    CONSTRAINT acertos_consignacao_resolucao_chk CHECK (
        status = 'pendente' OR (resolvido_por IS NOT NULL AND resolvido_por_empresa_id IS NOT NULL AND resolvido_em IS NOT NULL)
    ),
    CONSTRAINT acertos_consignacao_motivo_chk CHECK (
        status NOT IN ('contestado', 'cancelado') OR (motivo IS NOT NULL AND length(btrim(motivo)) >= 3)
    ),
    CONSTRAINT acertos_consignacao_vinculo_fk FOREIGN KEY (vinculo_id, empresa_id) REFERENCES vinculos_consignacao (id, empresa_id),
    CONSTRAINT acertos_consignacao_criado_por_fk FOREIGN KEY (criado_por, empresa_id) REFERENCES usuarios (id, empresa_id),
    CONSTRAINT acertos_consignacao_recebido_por_fk FOREIGN KEY (recebido_por, empresa_id) REFERENCES usuarios (id, empresa_id),
    CONSTRAINT acertos_consignacao_resolvido_por_fk FOREIGN KEY (resolvido_por, resolvido_por_empresa_id) REFERENCES usuarios (id, empresa_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_acertos_consignacao_id_empresa ON acertos_consignacao (id, empresa_id);
-- No máximo um acerto aguardando a consignatária por vínculo.
CREATE UNIQUE INDEX IF NOT EXISTS uq_acertos_consignacao_pendente ON acertos_consignacao (empresa_id, vinculo_id) WHERE status = 'pendente';
CREATE UNIQUE INDEX IF NOT EXISTS uq_acertos_consignacao_conta_pagar ON acertos_consignacao (conta_pagar_id) WHERE conta_pagar_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_acertos_consignacao_vinculo ON acertos_consignacao (empresa_id, vinculo_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_acertos_consignacao_consignataria ON acertos_consignacao (empresa_consignataria_id, id DESC);
-- Eventos em aberto de um vínculo (o que entra no próximo acerto).
CREATE INDEX IF NOT EXISTS idx_consignacao_eventos_abertos ON consignacao_eventos (empresa_id, vinculo_id, id) WHERE acerto_id IS NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consignacao_eventos_acerto_fk') THEN
        ALTER TABLE consignacao_eventos
            ADD CONSTRAINT consignacao_eventos_acerto_fk FOREIGN KEY (acerto_id, empresa_id) REFERENCES acertos_consignacao (id, empresa_id);
    END IF;
END $$;
