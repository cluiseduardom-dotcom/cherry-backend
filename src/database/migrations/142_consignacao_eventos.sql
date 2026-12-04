-- 142: consignação entre empresas, fatia 3: eventos de venda, estorno e perda. Só acrescenta; idempotente.
--
-- Cada peça consignada que sai do estoque da consignatária vira um EVENTO, gravado na mesma transação da saída:
--   venda    a consignatária vendeu (PDV ou loja). Devido = repasse × quantidade.
--   estorno  a venda foi cancelada DENTRO do prazo de devolução do vínculo. Devido = −(repasse × quantidade).
--            Fora do prazo o cancelamento é recusado: o repasse continua devido (regra do vínculo).
--   perda    qualquer outra saída (perda, avaria, brinde, ajuste para menos, conferência). Devido = referência cheia.
-- Na consignante, o evento baixa (ou devolve, no estorno) o local consignado do vínculo, na mesma transação.
--
-- FIFO: cada evento consome a remessa mais antiga ainda com peças (remessa_consignacao_itens.quantidade_baixada), e
-- congela referência e repasse DAQUELE item. Uma venda que atravessa duas remessas gera dois eventos.
--
-- Dono do evento (empresa_id) = consignante, como vínculo e remessa. Insert-only; o acerto (fatia 4) só preenche acerto_id.
--
-- Reversão manual (não executada pelo runner; só sem eventos):
--   DROP TABLE IF EXISTS consignacao_eventos; DROP FUNCTION IF EXISTS consignacao_eventos_guarda();
--   ALTER TABLE remessa_consignacao_itens DROP CONSTRAINT IF EXISTS remessa_consignacao_itens_baixada_chk, DROP COLUMN IF EXISTS quantidade_baixada;

ALTER TABLE remessa_consignacao_itens ADD COLUMN IF NOT EXISTS quantidade_baixada INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'remessa_consignacao_itens_baixada_chk') THEN
        ALTER TABLE remessa_consignacao_itens
            ADD CONSTRAINT remessa_consignacao_itens_baixada_chk CHECK (quantidade_baixada >= 0 AND quantidade_baixada <= quantidade);
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_remessa_consignacao_itens_id_empresa ON remessa_consignacao_itens (id, empresa_id);
-- FIFO da consignatária: itens aceitos de um produto dela, da remessa mais antiga para a mais nova.
CREATE INDEX IF NOT EXISTS idx_remessa_consignacao_itens_fifo
    ON remessa_consignacao_itens (empresa_consignataria_id, produto_consignatario_id, remessa_id, id)
    WHERE produto_consignatario_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS consignacao_eventos (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    vinculo_id INTEGER NOT NULL,
    remessa_item_id INTEGER NOT NULL,
    tipo VARCHAR(8) NOT NULL,
    quantidade INTEGER NOT NULL,
    preco_referencia NUMERIC(10,2) NOT NULL,
    valor_repasse NUMERIC(10,2) NOT NULL,
    preco_praticado NUMERIC(14,6),
    valor_devido NUMERIC(12,2) NOT NULL,
    empresa_consignataria_id INTEGER NOT NULL REFERENCES empresas(id),
    produto_consignatario_id INTEGER NOT NULL,
    venda_id INTEGER,
    item_venda_id INTEGER,
    movimentacao_id INTEGER,
    evento_estornado_id INTEGER,
    acerto_id INTEGER,
    criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
    CONSTRAINT consignacao_eventos_tipo_chk CHECK (tipo IN ('venda', 'estorno', 'perda')),
    CONSTRAINT consignacao_eventos_quantidade_chk CHECK (quantidade > 0),
    CONSTRAINT consignacao_eventos_partes_chk CHECK (empresa_consignataria_id <> empresa_id),
    CONSTRAINT consignacao_eventos_devido_chk CHECK (
        (tipo = 'venda'   AND valor_devido = valor_repasse * quantidade)
        OR (tipo = 'estorno' AND valor_devido = -(valor_repasse * quantidade))
        OR (tipo = 'perda'   AND valor_devido = preco_referencia * quantidade)
    ),
    CONSTRAINT consignacao_eventos_origem_chk CHECK (
        (tipo = 'venda'   AND venda_id IS NOT NULL AND item_venda_id IS NOT NULL AND preco_praticado IS NOT NULL AND evento_estornado_id IS NULL)
        OR (tipo = 'estorno' AND venda_id IS NOT NULL AND item_venda_id IS NOT NULL AND evento_estornado_id IS NOT NULL)
        OR (tipo = 'perda'   AND movimentacao_id IS NOT NULL AND venda_id IS NULL AND evento_estornado_id IS NULL)
    ),
    CONSTRAINT consignacao_eventos_vinculo_fk FOREIGN KEY (vinculo_id, empresa_id) REFERENCES vinculos_consignacao (id, empresa_id),
    CONSTRAINT consignacao_eventos_remessa_item_fk FOREIGN KEY (remessa_item_id, empresa_id) REFERENCES remessa_consignacao_itens (id, empresa_id),
    CONSTRAINT consignacao_eventos_produto_fk FOREIGN KEY (produto_consignatario_id, empresa_consignataria_id) REFERENCES produtos (id, empresa_id),
    CONSTRAINT consignacao_eventos_venda_fk FOREIGN KEY (venda_id, empresa_consignataria_id) REFERENCES vendas (id, empresa_id),
    CONSTRAINT consignacao_eventos_estornado_fk FOREIGN KEY (evento_estornado_id) REFERENCES consignacao_eventos (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_consignacao_eventos_id_empresa ON consignacao_eventos (id, empresa_id);
-- Idempotência: um item de venda gera no máximo um evento por item de remessa; um evento de venda é estornado uma vez.
CREATE UNIQUE INDEX IF NOT EXISTS uq_consignacao_eventos_venda ON consignacao_eventos (item_venda_id, remessa_item_id) WHERE tipo = 'venda';
CREATE UNIQUE INDEX IF NOT EXISTS uq_consignacao_eventos_estorno ON consignacao_eventos (evento_estornado_id) WHERE tipo = 'estorno';
CREATE UNIQUE INDEX IF NOT EXISTS uq_consignacao_eventos_perda ON consignacao_eventos (movimentacao_id, remessa_item_id) WHERE tipo = 'perda';
CREATE INDEX IF NOT EXISTS idx_consignacao_eventos_vinculo ON consignacao_eventos (empresa_id, vinculo_id, criado_em DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_consignacao_eventos_venda_consignataria ON consignacao_eventos (empresa_consignataria_id, venda_id) WHERE venda_id IS NOT NULL;

-- Insert-only, exceto preencher acerto_id uma única vez (fatia 4). A limpeza dos testes passa pelo parâmetro de sempre.
CREATE OR REPLACE FUNCTION consignacao_eventos_guarda() RETURNS trigger AS $$
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' AND OLD.acerto_id IS NULL AND NEW.acerto_id IS NOT NULL
       AND (to_jsonb(NEW) - 'acerto_id') = (to_jsonb(OLD) - 'acerto_id') THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'consignacao_eventos é imutável (% recusado)', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_consignacao_eventos_guarda ON consignacao_eventos;
CREATE TRIGGER trg_consignacao_eventos_guarda
    BEFORE UPDATE OR DELETE ON consignacao_eventos
    FOR EACH ROW EXECUTE FUNCTION consignacao_eventos_guarda();
