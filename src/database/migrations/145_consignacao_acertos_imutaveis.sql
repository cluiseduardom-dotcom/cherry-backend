-- 145: consignação entre empresas — acerto não se reescreve no banco. Só acrescenta; idempotente.
--
-- Até aqui a proteção do acerto confirmado estava só no código. Este trigger a leva para o banco:
--   * o valor e a fotografia do acerto (total, quantidade, corte, vencimento, último evento, partes, criação) nunca mudam;
--   * o status só anda pelo fluxo: pendente → confirmado | contestado | cancelado; contestado → cancelado; confirmado → recebido;
--     cancelado e recebido são finais;
--   * a conta a pagar do acerto só é preenchida uma vez (na confirmação) e nunca trocada;
--   * acerto não é apagado (corrige-se cancelando, com motivo).
-- A limpeza dos testes passa pelo parâmetro de sempre (vertumno.limpeza_teste).
--
-- Reversão manual (não executada pelo runner):
--   DROP TRIGGER IF EXISTS trg_acertos_consignacao_guarda ON acertos_consignacao; DROP FUNCTION IF EXISTS acertos_consignacao_guarda();

CREATE OR REPLACE FUNCTION acertos_consignacao_guarda() RETURNS trigger AS $$
BEGIN
    IF current_setting('vertumno.limpeza_teste', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'acertos_consignacao não é apagado (cancele o acerto com motivo)' USING ERRCODE = 'restrict_violation';
    END IF;

    IF (NEW.empresa_id, NEW.vinculo_id, NEW.empresa_consignataria_id, NEW.data_corte, NEW.data_vencimento,
        NEW.ultimo_evento_id, NEW.quantidade_eventos, NEW.total, NEW.criado_por, NEW.criado_em)
       IS DISTINCT FROM
       (OLD.empresa_id, OLD.vinculo_id, OLD.empresa_consignataria_id, OLD.data_corte, OLD.data_vencimento,
        OLD.ultimo_evento_id, OLD.quantidade_eventos, OLD.total, OLD.criado_por, OLD.criado_em)
       OR NEW.observacao IS DISTINCT FROM OLD.observacao THEN
        RAISE EXCEPTION 'acertos_consignacao: valor e dados do fechamento são imutáveis' USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD.conta_pagar_id IS NOT NULL AND NEW.conta_pagar_id IS DISTINCT FROM OLD.conta_pagar_id THEN
        RAISE EXCEPTION 'acertos_consignacao: a conta a pagar do acerto não pode ser trocada' USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
        (OLD.status = 'pendente' AND NEW.status IN ('confirmado', 'contestado', 'cancelado'))
        OR (OLD.status = 'contestado' AND NEW.status = 'cancelado')
        OR (OLD.status = 'confirmado' AND NEW.status = 'recebido')
    ) THEN
        RAISE EXCEPTION 'acertos_consignacao: transição de status inválida (% → %)', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
    END IF;

    -- Resolução e recebimento, uma vez gravados, ficam como estão.
    IF OLD.resolvido_em IS NOT NULL AND (NEW.resolvido_por, NEW.resolvido_por_empresa_id, NEW.resolvido_em)
       IS DISTINCT FROM (OLD.resolvido_por, OLD.resolvido_por_empresa_id, OLD.resolvido_em)
       AND NOT (OLD.status = 'contestado' AND NEW.status = 'cancelado') THEN
        RAISE EXCEPTION 'acertos_consignacao: resolução já registrada' USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD.status = 'recebido' AND (NEW.data_recebimento, NEW.recebido_por, NEW.recebido_em)
       IS DISTINCT FROM (OLD.data_recebimento, OLD.recebido_por, OLD.recebido_em) THEN
        RAISE EXCEPTION 'acertos_consignacao: recebimento já registrado' USING ERRCODE = 'restrict_violation';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_acertos_consignacao_guarda ON acertos_consignacao;
CREATE TRIGGER trg_acertos_consignacao_guarda
    BEFORE UPDATE OR DELETE ON acertos_consignacao
    FOR EACH ROW EXECUTE FUNCTION acertos_consignacao_guarda();
