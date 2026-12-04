-- 140: tema visual `vivaz` (Vivaz Barbearia): verde-oliva da marca (60%), branco (30%) e preto (10%).
--
-- O conjunto de temas é fechado (CHECK) e acompanha o cherry-frontend (src/theme/themes.js). Nenhuma empresa existente muda: só
-- passa a ser aceito o valor 'vivaz' em `empresas.tema_visual`. Quem aplica o tema à empresa é a GiroNex (Painel). Idempotente.

ALTER TABLE empresas DROP CONSTRAINT IF EXISTS empresas_tema_visual_chk;
ALTER TABLE empresas
    ADD CONSTRAINT empresas_tema_visual_chk CHECK (tema_visual IN ('vertumno', 'cherry', 'valvazori', 'emilly', 'vivaz'));

-- Reversão manual (não executada pelo runner; antes, nenhuma empresa pode usar o tema 'vivaz'):
--   ALTER TABLE empresas DROP CONSTRAINT IF EXISTS empresas_tema_visual_chk;
--   ALTER TABLE empresas ADD CONSTRAINT empresas_tema_visual_chk CHECK (tema_visual IN ('vertumno', 'cherry', 'valvazori', 'emilly'));
