-- 139: consignação entre empresas do VERTUMNO (fatia 1: o vínculo). Só acrescenta; idempotente.
--
-- Uma empresa CONSIGNANTE (dona da mercadoria, ex.: Cherry) deixa peças com uma empresa CONSIGNATÁRIA
-- (quem vende, ex.: um salão), e as duas usam o VERTUMNO. O vínculo é o contrato entre elas: guarda as
-- condições combinadas e é a ÚNICA ponte entre os dois tenants. As próximas fatias (remessa, eventos de
-- venda, acerto) só leem ou escrevem na outra empresa através de um vínculo ativo.
--
-- Regra comercial (fixada aqui para não ser reinterpretada depois):
--   * a consignante define um preço de referência por peça; a comissão da consignatária é um percentual
--     SOBRE ESSE PREÇO (base_comissao = 'referencia'), não sobre o preço praticado por ela;
--   * repasse devido por peça vendida = preço de referência × (1 − comissao_pct/100), qualquer que seja o
--     preço de venda da consignatária (vender mais caro é lucro dela; mais barato, prejuízo dela).
--
-- Dono da linha (empresa_id) = consignante, como em todo o ERP: a limpeza por empresa e as FKs compostas
-- seguem o padrão. A consignatária fica em empresa_consignataria_id e só é gravada no aceite.
--
-- Convite: a consignante gera um código de uso único (só o hash SHA-256 fica no banco) e o envia por fora
-- (WhatsApp). O admin da consignatária digita o código para aceitar. Assim ninguém descobre empresas por
-- nome/slug e o vínculo nasce com consentimento explícito dos dois lados.
--
-- vinculos_consignacao_eventos é insert-only (o banco recusa UPDATE/DELETE), no padrão de transferencias_eventos.
--
-- Reversão manual (não executada pelo runner; só se nenhuma fatia seguinte usar os vínculos):
--   DROP TABLE IF EXISTS vinculos_consignacao_eventos;
--   DROP FUNCTION IF EXISTS vinculos_consignacao_eventos_imutavel();
--   DROP TABLE IF EXISTS vinculos_consignacao;
--   DELETE FROM empresa_funcionalidades WHERE funcionalidade = 'consignacao';
--   DELETE FROM funcionalidades WHERE codigo = 'consignacao';

CREATE TABLE IF NOT EXISTS vinculos_consignacao (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    empresa_consignataria_id INTEGER REFERENCES empresas(id),
    local_id INTEGER,
    status VARCHAR(10) NOT NULL DEFAULT 'pendente',
    comissao_pct NUMERIC(5,2) NOT NULL,
    base_comissao VARCHAR(12) NOT NULL DEFAULT 'referencia',
    prazo_devolucao_dias SMALLINT NOT NULL DEFAULT 7,
    periodicidade_acerto VARCHAR(10) NOT NULL DEFAULT 'mensal',
    compartilha_preco_venda BOOLEAN NOT NULL DEFAULT true,
    codigo_convite_hash CHAR(64),
    convite_expira_em TIMESTAMP,
    observacao TEXT,
    criado_por INTEGER NOT NULL,
    criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
    aceito_por INTEGER,
    aceito_em TIMESTAMP,
    encerrado_por INTEGER,
    encerrado_por_empresa_id INTEGER,
    encerrado_em TIMESTAMP,
    motivo_encerramento TEXT,
    atualizado_em TIMESTAMP NOT NULL DEFAULT NOW(),
    CONSTRAINT vinculos_consignacao_status_chk CHECK (status IN ('pendente', 'ativo', 'cancelado', 'encerrado')),
    CONSTRAINT vinculos_consignacao_comissao_chk CHECK (comissao_pct >= 0 AND comissao_pct < 100),
    CONSTRAINT vinculos_consignacao_base_chk CHECK (base_comissao IN ('referencia')),
    CONSTRAINT vinculos_consignacao_prazo_chk CHECK (prazo_devolucao_dias BETWEEN 0 AND 90),
    CONSTRAINT vinculos_consignacao_periodicidade_chk CHECK (periodicidade_acerto IN ('semanal', 'quinzenal', 'mensal')),
    CONSTRAINT vinculos_consignacao_partes_chk CHECK (empresa_consignataria_id IS NULL OR empresa_consignataria_id <> empresa_id),
    CONSTRAINT vinculos_consignacao_pendente_chk CHECK (
        status <> 'pendente'
        OR (empresa_consignataria_id IS NULL AND aceito_por IS NULL AND codigo_convite_hash IS NOT NULL AND convite_expira_em IS NOT NULL)
    ),
    CONSTRAINT vinculos_consignacao_aceite_chk CHECK (
        status <> 'ativo'
        OR (empresa_consignataria_id IS NOT NULL AND local_id IS NOT NULL AND aceito_por IS NOT NULL AND aceito_em IS NOT NULL
            AND codigo_convite_hash IS NULL)
    ),
    CONSTRAINT vinculos_consignacao_fim_chk CHECK (
        status IN ('pendente', 'ativo')
        OR (encerrado_por IS NOT NULL AND encerrado_por_empresa_id IS NOT NULL AND encerrado_em IS NOT NULL
            AND codigo_convite_hash IS NULL
            AND motivo_encerramento IS NOT NULL AND length(btrim(motivo_encerramento)) >= 3)
    ),
    CONSTRAINT vinculos_consignacao_local_fk FOREIGN KEY (local_id, empresa_id) REFERENCES locais_estoque (id, empresa_id),
    CONSTRAINT vinculos_consignacao_criado_por_fk FOREIGN KEY (criado_por, empresa_id) REFERENCES usuarios (id, empresa_id),
    CONSTRAINT vinculos_consignacao_aceito_por_fk FOREIGN KEY (aceito_por, empresa_consignataria_id) REFERENCES usuarios (id, empresa_id),
    CONSTRAINT vinculos_consignacao_encerrado_por_fk FOREIGN KEY (encerrado_por, encerrado_por_empresa_id) REFERENCES usuarios (id, empresa_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_vinculos_consignacao_id_empresa ON vinculos_consignacao (id, empresa_id);
-- Um código só identifica um convite pendente.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vinculos_consignacao_convite ON vinculos_consignacao (codigo_convite_hash) WHERE codigo_convite_hash IS NOT NULL;
-- No máximo um vínculo ativo por par de empresas e um vínculo vivo (pendente ou ativo) por local consignado.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vinculos_consignacao_par_ativo ON vinculos_consignacao (empresa_id, empresa_consignataria_id) WHERE status = 'ativo';
CREATE UNIQUE INDEX IF NOT EXISTS uq_vinculos_consignacao_local_vivo ON vinculos_consignacao (empresa_id, local_id) WHERE local_id IS NOT NULL AND status IN ('pendente', 'ativo');
CREATE INDEX IF NOT EXISTS idx_vinculos_consignacao_consignataria ON vinculos_consignacao (empresa_consignataria_id) WHERE empresa_consignataria_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS vinculos_consignacao_eventos (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    vinculo_id INTEGER NOT NULL,
    acao VARCHAR(16) NOT NULL,
    executado_por INTEGER NOT NULL,
    executado_empresa_id INTEGER NOT NULL REFERENCES empresas(id),
    motivo TEXT,
    criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
    CONSTRAINT vinculos_consignacao_eventos_acao_chk CHECK (acao IN ('criar', 'renovar_convite', 'aceitar', 'cancelar', 'encerrar')),
    CONSTRAINT vinculos_consignacao_eventos_motivo_chk CHECK (
        acao IN ('criar', 'renovar_convite', 'aceitar') OR (motivo IS NOT NULL AND length(btrim(motivo)) >= 3)
    ),
    CONSTRAINT vinculos_consignacao_eventos_vinculo_fk FOREIGN KEY (vinculo_id, empresa_id) REFERENCES vinculos_consignacao (id, empresa_id),
    CONSTRAINT vinculos_consignacao_eventos_executor_fk FOREIGN KEY (executado_por, executado_empresa_id) REFERENCES usuarios (id, empresa_id)
);

CREATE INDEX IF NOT EXISTS idx_vinculos_consignacao_eventos_vinculo ON vinculos_consignacao_eventos (empresa_id, vinculo_id, id);

CREATE OR REPLACE FUNCTION vinculos_consignacao_eventos_imutavel() RETURNS trigger AS $$
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'vinculos_consignacao_eventos é imutável (% recusado)', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_vinculos_consignacao_eventos_imutavel ON vinculos_consignacao_eventos;
CREATE TRIGGER trg_vinculos_consignacao_eventos_imutavel
    BEFORE UPDATE OR DELETE ON vinculos_consignacao_eventos
    FOR EACH ROW EXECUTE FUNCTION vinculos_consignacao_eventos_imutavel();

-- Funcionalidade `consignacao` (vendável; nenhum plano a inclui, a GiroNex liga avulso nas duas empresas).
INSERT INTO funcionalidades (codigo, nome, tipo, vendavel) VALUES
    ('consignacao', 'Consignação entre empresas: vínculo, remessa, vendas em tempo real e acerto', 'modulo', true)
ON CONFLICT (codigo) DO NOTHING;
