-- 147: análise de viabilidade de licitações (Radar PNCP no Painel GiroNex). Só acrescenta; idempotente.
--
-- Quem analisa é uma EMPRESA (empresa_id), não o operador. O operador do painel não tem empresa no login,
-- então o vínculo operador → empresa fica no servidor (plataforma_operador_empresas) e as rotas leem
-- empresa_id dali, nunca do corpo/consulta. Inicialmente: a empresa "GiroNex Comercial".
--
-- Integridade no banco (não só no código):
--   * toda referência entre tabelas carrega empresa_id na chave estrangeira composta (não há como apontar
--     para registro de outra empresa, nem com id correto);
--   * a cotação escolhida de um item precisa ser cotação DAQUELE item (FK composta);
--   * análise finalizada é imutável (o snapshot e o hash não mudam; itens e cotações dela também não);
--   * cotação nunca é alterada nem apagada: "atualizar" = registrar cotação nova;
--   * nada do histórico financeiro é apagado (análise se cancela; resultado de disputa se corrige com trilha).
-- Dinheiro em NUMERIC(14,2); quantidade NUMERIC(18,4); preço unitário NUMERIC(18,4); percentual NUMERIC(7,4).
-- A limpeza dos testes de integração passa pelo parâmetro de sempre (vertumno.limpeza_teste).
--
-- Reversão manual (não executada pelo runner), na ordem:
--   DROP TABLE IF EXISTS licitacao_resultados, licitacao_simulacoes;
--   ALTER TABLE licitacao_analise_itens DROP CONSTRAINT IF EXISTS licitacao_itens_cotacao_escolhida_fk;
--   DROP TABLE IF EXISTS licitacao_cotacoes, licitacao_analise_itens, licitacao_analises, licitacao_oportunidades,
--       plataforma_operador_empresas;
--   DROP FUNCTION IF EXISTS licitacao_bloqueia_apagar(), licitacao_oportunidades_guarda(), licitacao_analises_guarda(),
--       licitacao_filho_de_rascunho(), licitacao_cotacoes_guarda(), licitacao_resultados_guarda();
--   ALTER TABLE fornecedores DROP COLUMN IF EXISTS razao_social, DROP COLUMN IF EXISTS nome_fantasia, DROP COLUMN IF EXISTS site,
--       DROP COLUMN IF EXISTS condicoes_pagamento, DROP COLUMN IF EXISTS prazo_medio_entrega_dias;

-- ---------------------------------------------------------------- vínculo operador → empresa
CREATE TABLE IF NOT EXISTS plataforma_operador_empresas (
    operador_id INTEGER PRIMARY KEY REFERENCES plataforma_operadores (id),
    empresa_id INTEGER NOT NULL REFERENCES empresas (id),
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    criado_por VARCHAR(160) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plataforma_operador_empresas_empresa ON plataforma_operador_empresas (empresa_id);

-- ---------------------------------------------------------------- fornecedores: campos do cadastro reutilizável
ALTER TABLE fornecedores ADD COLUMN IF NOT EXISTS razao_social VARCHAR(255);
ALTER TABLE fornecedores ADD COLUMN IF NOT EXISTS nome_fantasia VARCHAR(255);
ALTER TABLE fornecedores ADD COLUMN IF NOT EXISTS site VARCHAR(255);
ALTER TABLE fornecedores ADD COLUMN IF NOT EXISTS condicoes_pagamento VARCHAR(255);
ALTER TABLE fornecedores ADD COLUMN IF NOT EXISTS prazo_medio_entrega_dias INTEGER;
DO $$ BEGIN
    ALTER TABLE fornecedores ADD CONSTRAINT fornecedores_prazo_medio_entrega_chk
        CHECK (prazo_medio_entrega_dias IS NULL OR prazo_medio_entrega_dias BETWEEN 0 AND 3650);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------- função comum: nada se apaga
CREATE OR REPLACE FUNCTION licitacao_bloqueia_apagar() RETURNS trigger AS $$
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN RETURN OLD; END IF;
    RAISE EXCEPTION '% não é apagado (histórico de licitações)', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------- oportunidade (uma por edital e empresa)
CREATE TABLE IF NOT EXISTS licitacao_oportunidades (
    id BIGSERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas (id),
    numero_controle_pncp VARCHAR(60) NOT NULL,
    orgao_cnpj VARCHAR(14),
    ano_compra SMALLINT,
    sequencial_compra INTEGER,
    -- Primeira importação, como chegou (só campos aceitos pela API). Não muda: reimportações vão para a análise.
    dados_importados JSONB NOT NULL,
    origem_dados VARCHAR(20) NOT NULL,
    hash_importacao CHAR(64) NOT NULL,
    importado_por INTEGER REFERENCES plataforma_operadores (id),
    importado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT licitacao_oportunidades_origem_chk CHECK (origem_dados IN ('pncp_navegador', 'pncp_servidor', 'manual')),
    CONSTRAINT licitacao_oportunidades_controle_chk CHECK (numero_controle_pncp ~ '^[0-9A-Za-z./-]{5,60}$'),
    CONSTRAINT licitacao_oportunidades_cnpj_chk CHECK (orgao_cnpj IS NULL OR orgao_cnpj ~ '^[0-9]{14}$'),
    CONSTRAINT licitacao_oportunidades_hash_chk CHECK (hash_importacao ~ '^[0-9a-f]{64}$'),
    CONSTRAINT uq_licitacao_oportunidades_controle UNIQUE (empresa_id, numero_controle_pncp),
    CONSTRAINT uq_licitacao_oportunidades_id_empresa UNIQUE (id, empresa_id)
);

CREATE OR REPLACE FUNCTION licitacao_oportunidades_guarda() RETURNS trigger AS $$
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN RETURN NEW; END IF;
    IF (NEW.empresa_id, NEW.numero_controle_pncp, NEW.dados_importados, NEW.origem_dados, NEW.hash_importacao,
        NEW.importado_por, NEW.importado_em)
       IS DISTINCT FROM
       (OLD.empresa_id, OLD.numero_controle_pncp, OLD.dados_importados, OLD.origem_dados, OLD.hash_importacao,
        OLD.importado_por, OLD.importado_em) THEN
        RAISE EXCEPTION 'licitacao_oportunidades: a importação original é imutável' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_licitacao_oportunidades_guarda ON licitacao_oportunidades;
CREATE TRIGGER trg_licitacao_oportunidades_guarda BEFORE UPDATE ON licitacao_oportunidades
    FOR EACH ROW EXECUTE FUNCTION licitacao_oportunidades_guarda();
DROP TRIGGER IF EXISTS trg_licitacao_oportunidades_apagar ON licitacao_oportunidades;
CREATE TRIGGER trg_licitacao_oportunidades_apagar BEFORE DELETE ON licitacao_oportunidades
    FOR EACH ROW EXECUTE FUNCTION licitacao_bloqueia_apagar();

-- ---------------------------------------------------------------- análise (versões por oportunidade)
CREATE TABLE IF NOT EXISTS licitacao_analises (
    id BIGSERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas (id),
    oportunidade_id BIGINT NOT NULL,
    versao INTEGER NOT NULL,
    analise_origem_id BIGINT,
    status VARCHAR(12) NOT NULL DEFAULT 'rascunho',
    -- Seção A: cada campo como {"valor": ..., "origem": "importado"|"manual"}.
    dados_licitacao JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- O que o PNCP dizia quando ESTA análise foi criada (reimportação = nova análise).
    dados_importados_snapshot JSONB,
    faturamento NUMERIC(14,2),
    valor_estimado_total NUMERIC(14,2),
    regime_tributario VARCHAR(20),
    aliquota_impostos_pct NUMERIC(7,4),
    aliquota_origem VARCHAR(255),
    aliquota_validada BOOLEAN NOT NULL DEFAULT false,
    aliquota_validada_por VARCHAR(160),
    despesas_variaveis_pct NUMERIC(7,4),
    despesas_fixas NUMERIC(14,2),
    frete_compra_adicional NUMERIC(14,2),
    frete_entrega NUMERIC(14,2),
    embalagem NUMERIC(14,2),
    seguro NUMERIC(14,2),
    outras_despesas NUMERIC(14,2),
    margem_desejada_pct NUMERIC(7,4),
    margem_minima_pct NUMERIC(7,4) NOT NULL DEFAULT 0,
    capital_disponivel NUMERIC(14,2),
    prazo_pagamento_fornecedor_dias INTEGER,
    prazo_recebimento_orgao_dias INTEGER,
    requisitos JSONB NOT NULL DEFAULT '[]'::jsonb,
    justificativa TEXT,
    -- Último cálculo do backend (o painel nunca grava resultado).
    resultado JSONB,
    classificacao VARCHAR(10),
    snapshot_final JSONB,
    snapshot_hash CHAR(64),
    versao_registro INTEGER NOT NULL DEFAULT 1,
    criado_por INTEGER REFERENCES plataforma_operadores (id),
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finalizada_por INTEGER REFERENCES plataforma_operadores (id),
    finalizada_em TIMESTAMPTZ,
    cancelada_motivo VARCHAR(500),
    CONSTRAINT licitacao_analises_oportunidade_fk FOREIGN KEY (oportunidade_id, empresa_id)
        REFERENCES licitacao_oportunidades (id, empresa_id),
    CONSTRAINT uq_licitacao_analises_versao UNIQUE (oportunidade_id, versao),
    CONSTRAINT uq_licitacao_analises_id_empresa UNIQUE (id, empresa_id),
    CONSTRAINT licitacao_analises_origem_fk FOREIGN KEY (analise_origem_id, empresa_id)
        REFERENCES licitacao_analises (id, empresa_id),
    CONSTRAINT licitacao_analises_versao_chk CHECK (versao >= 1),
    CONSTRAINT licitacao_analises_status_chk CHECK (status IN ('rascunho', 'finalizada', 'cancelada')),
    CONSTRAINT licitacao_analises_classificacao_chk CHECK (classificacao IS NULL OR classificacao IN ('viavel', 'atencao', 'inviavel')),
    CONSTRAINT licitacao_analises_regime_chk CHECK (regime_tributario IS NULL OR regime_tributario IN
        ('mei', 'simples_nacional', 'lucro_presumido', 'lucro_real', 'outro')),
    CONSTRAINT licitacao_analises_pct_chk CHECK (
        (aliquota_impostos_pct IS NULL OR aliquota_impostos_pct BETWEEN 0 AND 100)
        AND (despesas_variaveis_pct IS NULL OR despesas_variaveis_pct BETWEEN 0 AND 100)
        AND (margem_desejada_pct IS NULL OR margem_desejada_pct BETWEEN -100 AND 100)
        AND margem_minima_pct BETWEEN -100 AND 100),
    CONSTRAINT licitacao_analises_valores_chk CHECK (
        (faturamento IS NULL OR faturamento >= 0) AND (valor_estimado_total IS NULL OR valor_estimado_total >= 0)
        AND (despesas_fixas IS NULL OR despesas_fixas >= 0) AND (frete_compra_adicional IS NULL OR frete_compra_adicional >= 0)
        AND (frete_entrega IS NULL OR frete_entrega >= 0) AND (embalagem IS NULL OR embalagem >= 0)
        AND (seguro IS NULL OR seguro >= 0) AND (outras_despesas IS NULL OR outras_despesas >= 0)
        AND (capital_disponivel IS NULL OR capital_disponivel >= 0)),
    CONSTRAINT licitacao_analises_prazos_chk CHECK (
        (prazo_pagamento_fornecedor_dias IS NULL OR prazo_pagamento_fornecedor_dias BETWEEN 0 AND 3650)
        AND (prazo_recebimento_orgao_dias IS NULL OR prazo_recebimento_orgao_dias BETWEEN 0 AND 3650)),
    CONSTRAINT licitacao_analises_requisitos_chk CHECK (jsonb_typeof(requisitos) = 'array'),
    CONSTRAINT licitacao_analises_finalizada_chk CHECK (status <> 'finalizada' OR (
        snapshot_final IS NOT NULL AND snapshot_hash ~ '^[0-9a-f]{64}$' AND finalizada_em IS NOT NULL
        AND classificacao IS NOT NULL AND resultado IS NOT NULL)),
    CONSTRAINT licitacao_analises_cancelada_chk CHECK (status <> 'cancelada' OR cancelada_motivo IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_licitacao_analises_historico ON licitacao_analises (empresa_id, criado_em DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_licitacao_analises_oportunidade ON licitacao_analises (empresa_id, oportunidade_id, versao DESC);
CREATE INDEX IF NOT EXISTS idx_licitacao_analises_status ON licitacao_analises (empresa_id, status, classificacao);

-- Rascunho muda à vontade; finalizada e cancelada não mudam mais (nem voltam a rascunho).
CREATE OR REPLACE FUNCTION licitacao_analises_guarda() RETURNS trigger AS $$
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN RETURN NEW; END IF;
    IF NEW.empresa_id IS DISTINCT FROM OLD.empresa_id OR NEW.oportunidade_id IS DISTINCT FROM OLD.oportunidade_id
       OR NEW.versao IS DISTINCT FROM OLD.versao OR NEW.criado_em IS DISTINCT FROM OLD.criado_em
       OR NEW.criado_por IS DISTINCT FROM OLD.criado_por OR NEW.analise_origem_id IS DISTINCT FROM OLD.analise_origem_id
       OR NEW.dados_importados_snapshot IS DISTINCT FROM OLD.dados_importados_snapshot THEN
        RAISE EXCEPTION 'licitacao_analises: identidade e importação da análise são imutáveis' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.status <> 'rascunho' THEN
        RAISE EXCEPTION 'licitacao_analises: análise % está %, não pode ser alterada (duplique para nova versão)',
            OLD.id, OLD.status USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_licitacao_analises_guarda ON licitacao_analises;
CREATE TRIGGER trg_licitacao_analises_guarda BEFORE UPDATE ON licitacao_analises
    FOR EACH ROW EXECUTE FUNCTION licitacao_analises_guarda();
DROP TRIGGER IF EXISTS trg_licitacao_analises_apagar ON licitacao_analises;
CREATE TRIGGER trg_licitacao_analises_apagar BEFORE DELETE ON licitacao_analises
    FOR EACH ROW EXECUTE FUNCTION licitacao_bloqueia_apagar();

-- ---------------------------------------------------------------- itens da análise
CREATE TABLE IF NOT EXISTS licitacao_analise_itens (
    id BIGSERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas (id),
    analise_id BIGINT NOT NULL,
    numero_item INTEGER NOT NULL,
    participa BOOLEAN NOT NULL DEFAULT true,
    codigo_catalogo VARCHAR(30),
    descricao TEXT NOT NULL,
    marca_referencia VARCHAR(255),
    quantidade NUMERIC(18,4) NOT NULL,
    unidade VARCHAR(40),
    valor_unitario_estimado NUMERIC(18,4),
    valor_total_estimado NUMERIC(14,2),
    origem VARCHAR(10) NOT NULL,
    dados_importados JSONB,
    cotacao_escolhida_id BIGINT,
    observacoes TEXT,
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT licitacao_itens_analise_fk FOREIGN KEY (analise_id, empresa_id) REFERENCES licitacao_analises (id, empresa_id),
    CONSTRAINT uq_licitacao_itens_numero UNIQUE (analise_id, numero_item),
    CONSTRAINT uq_licitacao_itens_id_empresa UNIQUE (id, empresa_id),
    CONSTRAINT licitacao_itens_numero_chk CHECK (numero_item > 0),
    CONSTRAINT licitacao_itens_quantidade_chk CHECK (quantidade > 0),
    CONSTRAINT licitacao_itens_valores_chk CHECK ((valor_unitario_estimado IS NULL OR valor_unitario_estimado >= 0)
        AND (valor_total_estimado IS NULL OR valor_total_estimado >= 0)),
    CONSTRAINT licitacao_itens_origem_chk CHECK (origem IN ('importado', 'manual')),
    CONSTRAINT licitacao_itens_descricao_chk CHECK (length(btrim(descricao)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_licitacao_itens_analise ON licitacao_analise_itens (empresa_id, analise_id, numero_item);

-- ---------------------------------------------------------------- cotações (só inserção)
CREATE TABLE IF NOT EXISTS licitacao_cotacoes (
    id BIGSERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas (id),
    analise_item_id BIGINT NOT NULL,
    fornecedor_id INTEGER NOT NULL,
    descricao_produto TEXT NOT NULL,
    codigo_catalogo VARCHAR(30),
    marca VARCHAR(255),
    preco_unitario NUMERIC(18,4) NOT NULL,
    frete_aquisicao NUMERIC(14,2) NOT NULL DEFAULT 0,
    prazo_entrega_dias INTEGER,
    validade DATE,
    garantia VARCHAR(255),
    condicoes_pagamento VARCHAR(255),
    emite_nota_fiscal BOOLEAN,
    observacoes TEXT,
    cotada_em DATE NOT NULL,
    cotacao_origem_id BIGINT,
    criado_por INTEGER REFERENCES plataforma_operadores (id),
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT licitacao_cotacoes_item_fk FOREIGN KEY (analise_item_id, empresa_id) REFERENCES licitacao_analise_itens (id, empresa_id),
    CONSTRAINT licitacao_cotacoes_fornecedor_fk FOREIGN KEY (fornecedor_id, empresa_id) REFERENCES fornecedores (id, empresa_id),
    CONSTRAINT uq_licitacao_cotacoes_id_empresa UNIQUE (id, empresa_id),
    CONSTRAINT uq_licitacao_cotacoes_id_item UNIQUE (id, analise_item_id, empresa_id),
    CONSTRAINT licitacao_cotacoes_origem_fk FOREIGN KEY (cotacao_origem_id, empresa_id) REFERENCES licitacao_cotacoes (id, empresa_id),
    CONSTRAINT licitacao_cotacoes_valores_chk CHECK (preco_unitario >= 0 AND frete_aquisicao >= 0),
    CONSTRAINT licitacao_cotacoes_prazo_chk CHECK (prazo_entrega_dias IS NULL OR prazo_entrega_dias BETWEEN 0 AND 3650),
    CONSTRAINT licitacao_cotacoes_validade_chk CHECK (validade IS NULL OR validade >= cotada_em),
    CONSTRAINT licitacao_cotacoes_descricao_chk CHECK (length(btrim(descricao_produto)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_licitacao_cotacoes_item ON licitacao_cotacoes (empresa_id, analise_item_id, criado_em DESC);
CREATE INDEX IF NOT EXISTS idx_licitacao_cotacoes_fornecedor ON licitacao_cotacoes (empresa_id, fornecedor_id, cotada_em DESC);
CREATE INDEX IF NOT EXISTS idx_licitacao_cotacoes_catalogo ON licitacao_cotacoes (empresa_id, codigo_catalogo, cotada_em DESC)
    WHERE codigo_catalogo IS NOT NULL;

-- A cotação escolhida de um item é, obrigatoriamente, uma cotação daquele item e da mesma empresa.
-- (SET NULL só da coluna: cotação não se apaga fora da limpeza de testes; isso desfaz o ciclo item ↔ cotação.)
DO $$ BEGIN
    ALTER TABLE licitacao_analise_itens ADD CONSTRAINT licitacao_itens_cotacao_escolhida_fk
        FOREIGN KEY (cotacao_escolhida_id, id, empresa_id) REFERENCES licitacao_cotacoes (id, analise_item_id, empresa_id)
        ON DELETE SET NULL (cotacao_escolhida_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Itens e cotações só mudam enquanto a análise é rascunho.
CREATE OR REPLACE FUNCTION licitacao_filho_de_rascunho() RETURNS trigger AS $$
DECLARE
    v_status VARCHAR(12);
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME = 'licitacao_analise_itens' THEN
        SELECT status INTO v_status FROM licitacao_analises
         WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.analise_id ELSE NEW.analise_id END;
        IF TG_OP = 'UPDATE' AND (NEW.analise_id IS DISTINCT FROM OLD.analise_id OR NEW.empresa_id IS DISTINCT FROM OLD.empresa_id
            OR NEW.origem IS DISTINCT FROM OLD.origem OR NEW.dados_importados IS DISTINCT FROM OLD.dados_importados) THEN
            RAISE EXCEPTION 'licitacao_analise_itens: análise, origem e dados importados do item são imutáveis' USING ERRCODE = 'restrict_violation';
        END IF;
    ELSE
        SELECT a.status INTO v_status FROM licitacao_analise_itens i JOIN licitacao_analises a ON a.id = i.analise_id
         WHERE i.id = NEW.analise_item_id;
    END IF;
    IF v_status IS DISTINCT FROM 'rascunho' THEN
        RAISE EXCEPTION '%: análise não está em rascunho (%)', TG_TABLE_NAME, v_status USING ERRCODE = 'restrict_violation';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_licitacao_itens_rascunho ON licitacao_analise_itens;
CREATE TRIGGER trg_licitacao_itens_rascunho BEFORE INSERT OR UPDATE OR DELETE ON licitacao_analise_itens
    FOR EACH ROW EXECUTE FUNCTION licitacao_filho_de_rascunho();
DROP TRIGGER IF EXISTS trg_licitacao_cotacoes_rascunho ON licitacao_cotacoes;
CREATE TRIGGER trg_licitacao_cotacoes_rascunho BEFORE INSERT ON licitacao_cotacoes
    FOR EACH ROW EXECUTE FUNCTION licitacao_filho_de_rascunho();

CREATE OR REPLACE FUNCTION licitacao_cotacoes_guarda() RETURNS trigger AS $$
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'licitacao_cotacoes: cotação registrada não muda nem se apaga (registre uma nova)' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_licitacao_cotacoes_guarda ON licitacao_cotacoes;
CREATE TRIGGER trg_licitacao_cotacoes_guarda BEFORE UPDATE OR DELETE ON licitacao_cotacoes
    FOR EACH ROW EXECUTE FUNCTION licitacao_cotacoes_guarda();

-- ---------------------------------------------------------------- simulações de lance (só inserção)
CREATE TABLE IF NOT EXISTS licitacao_simulacoes (
    id BIGSERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas (id),
    analise_id BIGINT NOT NULL,
    faturamento NUMERIC(14,2) NOT NULL,
    resultado JSONB NOT NULL,
    criado_por INTEGER REFERENCES plataforma_operadores (id),
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT licitacao_simulacoes_analise_fk FOREIGN KEY (analise_id, empresa_id) REFERENCES licitacao_analises (id, empresa_id),
    CONSTRAINT licitacao_simulacoes_faturamento_chk CHECK (faturamento >= 0)
);
CREATE INDEX IF NOT EXISTS idx_licitacao_simulacoes_analise ON licitacao_simulacoes (empresa_id, analise_id, criado_em DESC);

DROP TRIGGER IF EXISTS trg_licitacao_simulacoes_guarda ON licitacao_simulacoes;
CREATE TRIGGER trg_licitacao_simulacoes_guarda BEFORE UPDATE OR DELETE ON licitacao_simulacoes
    FOR EACH ROW EXECUTE FUNCTION licitacao_cotacoes_guarda();

-- ---------------------------------------------------------------- resultado da disputa (um por análise finalizada)
CREATE TABLE IF NOT EXISTS licitacao_resultados (
    id BIGSERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas (id),
    analise_id BIGINT NOT NULL,
    participou BOOLEAN NOT NULL,
    data_disputa DATE,
    lance_inicial NUMERIC(14,2),
    lance_final NUMERIC(14,2),
    posicao_final INTEGER,
    resultado VARCHAR(16),
    motivo_desclassificacao VARCHAR(1000),
    valor_contratado NUMERIC(14,2),
    data_contratacao DATE,
    custo_efetivo_aquisicao NUMERIC(14,2),
    lucro_realizado NUMERIC(14,2),
    observacoes TEXT,
    versao_registro INTEGER NOT NULL DEFAULT 1,
    registrado_por INTEGER REFERENCES plataforma_operadores (id),
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT licitacao_resultados_analise_fk FOREIGN KEY (analise_id, empresa_id) REFERENCES licitacao_analises (id, empresa_id),
    CONSTRAINT uq_licitacao_resultados_analise UNIQUE (analise_id),
    CONSTRAINT licitacao_resultados_resultado_chk CHECK (resultado IS NULL OR resultado IN
        ('venceu', 'perdeu', 'cancelada', 'fracassada', 'desclassificada')),
    CONSTRAINT licitacao_resultados_motivo_chk CHECK (resultado IS DISTINCT FROM 'desclassificada' OR motivo_desclassificacao IS NOT NULL),
    CONSTRAINT licitacao_resultados_participou_chk CHECK (participou OR (lance_inicial IS NULL AND lance_final IS NULL
        AND posicao_final IS NULL AND (resultado IS NULL OR resultado IN ('cancelada', 'fracassada')))),
    CONSTRAINT licitacao_resultados_contrato_chk CHECK ((valor_contratado IS NULL AND data_contratacao IS NULL) OR resultado = 'venceu'),
    CONSTRAINT licitacao_resultados_valores_chk CHECK ((lance_inicial IS NULL OR lance_inicial >= 0)
        AND (lance_final IS NULL OR lance_final >= 0) AND (valor_contratado IS NULL OR valor_contratado >= 0)
        AND (custo_efetivo_aquisicao IS NULL OR custo_efetivo_aquisicao >= 0) AND (posicao_final IS NULL OR posicao_final > 0))
);
CREATE INDEX IF NOT EXISTS idx_licitacao_resultados_empresa ON licitacao_resultados (empresa_id, resultado, data_disputa DESC);

-- Só se registra disputa de análise finalizada (é o previsto que se compara ao realizado).
CREATE OR REPLACE FUNCTION licitacao_resultados_guarda() RETURNS trigger AS $$
DECLARE
    v_status VARCHAR(12);
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND (NEW.analise_id IS DISTINCT FROM OLD.analise_id OR NEW.empresa_id IS DISTINCT FROM OLD.empresa_id
        OR NEW.criado_em IS DISTINCT FROM OLD.criado_em) THEN
        RAISE EXCEPTION 'licitacao_resultados: análise do resultado é imutável' USING ERRCODE = 'restrict_violation';
    END IF;
    SELECT status INTO v_status FROM licitacao_analises WHERE id = NEW.analise_id;
    IF v_status IS DISTINCT FROM 'finalizada' THEN
        RAISE EXCEPTION 'licitacao_resultados: a análise precisa estar finalizada (está %)', v_status USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_licitacao_resultados_guarda ON licitacao_resultados;
CREATE TRIGGER trg_licitacao_resultados_guarda BEFORE INSERT OR UPDATE ON licitacao_resultados
    FOR EACH ROW EXECUTE FUNCTION licitacao_resultados_guarda();
DROP TRIGGER IF EXISTS trg_licitacao_resultados_apagar ON licitacao_resultados;
CREATE TRIGGER trg_licitacao_resultados_apagar BEFORE DELETE ON licitacao_resultados
    FOR EACH ROW EXECUTE FUNCTION licitacao_bloqueia_apagar();
