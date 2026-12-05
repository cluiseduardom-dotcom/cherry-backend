# Consignação entre empresas — contrato

Duas empresas do VERTUMNO: a **consignante** é dona das peças (ex.: Cherry) e a **consignatária** as vende (ex.: um salão).
Cada uma opera no próprio tenant. O **vínculo** é o contrato entre elas e a única ponte entre os dois tenants.

Funcionalidade `consignacao` (vendável, avulsa): a GiroNex liga nas **duas** empresas. Todas as rotas exigem **admin**.

## Regra comercial
- A consignante define um **preço de referência** por peça.
- A comissão da consignatária é `comissao_pct` **sobre o preço de referência** (`base_comissao = 'referencia'`), nunca sobre o preço praticado por ela.
- **Repasse** por peça vendida = `referência × (1 − comissao_pct / 100)`, qualquer que seja o preço de venda da consignatária.

Exemplo (custo 40, referência 120, comissão 15%): repasse = 120 × 0,85 = **102**.

| Consignatária vende por | Repasse à consignante | Fica com a consignatária |
|---|---|---|
| 150 | 102 | 48 (18 + 30) |
| 120 | 102 | 18 |
| 110 | 102 | 8 (18 − 10) |
| 100 | 102 | −2 |

Regras das próximas fatias, já combinadas: peça perdida = consignatária paga a **referência cheia**; devolução do cliente
final dentro de `prazo_devolucao_dias` volta ao consignado e estorna a venda nas duas pontas; acerto na `periodicidade_acerto`.

## Fatia 1 — vínculo (migration `139`)

### Fluxo
1. **Convite** — a consignante cria o vínculo (`pendente`) e recebe um **código de uso único** (`XXXXX-XXXXX`, válido por 7 dias).
   Só o hash SHA-256 fica no banco; o código aparece apenas na resposta. A consignante o envia por fora (WhatsApp).
2. **Consulta** — o admin da consignatária digita o código e vê o nome da consignante e as condições (sem ids).
3. **Aceite** — o vínculo fica `ativo`; a consignatária pode ajustar `prazo_devolucao_dias` à política dela.
   Se a consignante não escolheu um local na criação, o aceite cria na consignante um local `consignado` chamado
   `Consignado - <nome da consignatária>`. Esse é o local para onde as peças serão transferidas.
4. **Cancelar** (consignante, só `pendente`) ou **encerrar** (qualquer ponta, só `ativo`, sem peças no local nem transferência pendente).

### Regras
- No máximo **um vínculo ativo por par** de empresas e **um vínculo vivo** (pendente/ativo) por local consignado.
- Uma empresa não aceita o próprio convite (409). Código errado, malformado, vencido ou já usado = 404 genérico.
- Consultar/aceitar convite: até 20 tentativas por hora **por empresa** (429 além disso).
- Renovar o convite gera código novo e invalida o anterior.
- Visibilidade: cada ponta vê só o **nome** da outra e as condições. A consignante vê também o local dela.
  A trilha mostra o lado de cada ação; o nome do usuário só aparece para a própria empresa.
- `vinculos_consignacao_eventos` é insert-only.

### Rotas (`/consignacao`, admin + funcionalidade `consignacao`)
| Método e rota | Quem | Corpo |
|---|---|---|
| `POST /vinculos` | consignante | `{ comissao_pct, prazo_devolucao_dias?, periodicidade_acerto?, compartilha_preco_venda?, local_id?, observacao? }` → `{ vinculo, codigo }` |
| `GET /vinculos?status=&page=&pageSize=` | as duas | lista com `papel` (`consignante`/`consignataria`) |
| `GET /vinculos/:id` | as duas | vínculo + `eventos` |
| `POST /vinculos/:id/convite` | consignante, pendente | sem corpo → `{ vinculo, codigo }` |
| `POST /vinculos/:id/cancelar` | consignante, pendente | `{ motivo }` |
| `POST /vinculos/:id/encerrar` | as duas, ativo | `{ motivo }` |
| `POST /convites/consultar` | consignatária | `{ codigo }` |
| `POST /convites/aceitar` | consignatária | `{ codigo, prazo_devolucao_dias? }` |

Valores: `comissao_pct` 0 ≤ p < 100 (até 2 casas); `prazo_devolucao_dias` 0–90 (padrão 7); `periodicidade_acerto` `semanal` | `quinzenal` | `mensal` (padrão).

## Fatia 2 — remessa (migration `141`)

### Fluxo
1. **Criar** (consignante): `POST /vinculos/:id/remessas`. Por baixo é uma **transferência pendente** da origem (Central ou
   maleta) para o local consignado do vínculo: as peças vão para "Em trânsito" na consignante. Cada item congela
   `preco_referencia`, `comissao_pct` (a do vínculo) e `valor_repasse = round(referência × (100 − comissão) / 100, 2)`.
   Sem `preco_referencia` no item, vale o **preço vigente mais recente** da consignante (qualquer canal); sem preço = 409.
2. **Aceitar** (consignatária): na mesma transação
   - a transferência é concluída na consignante (peças no consignado);
   - cada peça vira, ou reforça, um **produto de terceiro** na consignatária (`produtos.origem = 'consignado'`, ligado ao
     vínculo e ao produto de origem): custo = repasse, SKU `CONS<vínculo>-<produto>`, preço inicial = referência em todo
     canal ativo, código de barras da etiqueta da consignante copiado (se não colidir com um código da consignatária);
   - entrada no Central da consignatária, com `origem = 'consignacao'` (aparece em `/estoque/entradas`).
   Na reposição do mesmo produto o produto do salão é reaproveitado: o custo passa a ser o repasse novo e **o preço dele não muda**.
   A resposta traz `avisos` (código de barras não copiado, SKU ocupado, empresa sem canal ativo).
3. **Recusar** (consignatária, `{ motivo }`) ou **cancelar** (consignante, `{ motivo }`): a transferência volta à origem.

### Regras
- A transferência de uma remessa só é resolvida pela remessa (pela tela de Transferências = 409).
- Um local de **vínculo ativo** não entra em transferência manual (409): as peças entram pela remessa e saem pela venda e pelo acerto.
- Produto com rastreio por unidade (IMEI/série), insumo ou produto consignado de terceiros não entra em remessa.
- A consignatária nunca recebe custo de aquisição, SKU, local de origem nem ids da consignante.
- Na consignante, a perna resolvida pela consignatária fica em nome de quem criou a remessa (a FK exige usuário da
  consignante); quem respondeu de verdade fica na remessa (`resolvido_por` + `resolvido_por_empresa_id`).

### Rotas (`/consignacao`, admin + funcionalidade `consignacao`)
| Método e rota | Quem | Corpo |
|---|---|---|
| `POST /vinculos/:id/remessas` | consignante | `{ origem_local_id, itens: [{ produto_id, quantidade, preco_referencia? }], observacao? }` (até 200 itens) |
| `GET /remessas?vinculo_id=&status=&page=&pageSize=` | as duas | lista com `papel` e `totais` |
| `GET /remessas/:id` | as duas | remessa com `itens` e `totais` |
| `POST /remessas/:id/aceitar` | consignatária | sem corpo → remessa + `avisos` |
| `POST /remessas/:id/recusar` | consignatária | `{ motivo }` |
| `POST /remessas/:id/cancelar` | consignante | `{ motivo }` |

## Fatia 3 — vendas, estornos e perdas em tempo real (migration `142`)

Cada peça consignada que sai do estoque da consignatária vira um **evento**, gravado na mesma transação da saída, que
baixa (ou devolve) o local consignado da consignante também na mesma transação: as duas visões andam juntas ou nada é gravado.

| Evento | Quando | Devido |
|---|---|---|
| `venda` | venda no PDV ou na loja da consignatária | repasse × quantidade |
| `estorno` | cancelamento da venda **dentro** do prazo de devolução do vínculo | −(repasse × quantidade) |
| `perda` | qualquer outra saída: perda, avaria, brinde, ajuste ou conferência para menos | **referência cheia** × quantidade |

- **FIFO por remessa:** o evento consome o item de remessa mais antigo ainda com peças e congela a referência e o repasse dele (cada peça tem o seu). Uma venda que atravessa duas remessas gera dois eventos.
- **Fora do prazo** de devolução, o cancelamento da venda é **recusado** (409): o repasse das peças continua devido.
- **Divergência:** se a consignante não tiver a peça no consignado, a operação da consignatária é recusada (409) e nada é gravado.
- **Peça consignada não entra** por entrada avulsa, compra, recebimento ou ajuste para mais (409): só pela remessa.
- **Local consignado de vínculo ativo:** na consignante, ninguém o movimenta à mão (movimentação avulsa, conferência com ajuste); só por remessa e por evento.
- Preço praticado = preço unitário do item da venda (antes do desconto geral da venda). A consignante só o vê se o vínculo compartilha (`compartilha_preco_venda`).
- Na consignante, a venda do parceiro **não** entra no faturamento nem no Dashboard: fica na visão de consignação; o valor a receber nasce no acerto.

Função central: `estoqueRepository.criarMovimentacao` recebe `consignacao` ('venda', 'estorno_venda', 'remessa', 'interno', 'evento') de cada fluxo; sem ele, uma saída de peça consignada é perda e uma entrada é recusada.

### Rotas (`/consignacao`, admin + funcionalidade `consignacao`)
| Método e rota | Quem | Resposta |
|---|---|---|
| `GET /eventos?vinculo_id=&tipo=&page=&pageSize=` | as duas | eventos com peça, quantidade, referência, repasse, preço praticado, devido e `acertado`; a consignatária vê também o nº da venda |
| `GET /vinculos/:id/resumo` | as duas | `pecas_com_parceiro`, `valor_repasse_com_parceiro`, `pecas_vendidas`, `pecas_perdidas`, `devido_em_aberto` |

## Fatia 4 — acerto (migration 143)
Fecha os eventos em aberto de um período e transforma o saldo em dinheiro a pagar pela consignatária.

| Status | Quem leva até ele | O que acontece |
|---|---|---|
| `pendente` | consignante (`POST /vinculos/:id/acertos`) | congela `data_corte`, `ultimo_evento_id`, `quantidade_eventos` e `total` (soma dos `valor_devido` em aberto até o fim do dia de corte, horário de São Paulo). Nada é marcado ainda. |
| `contestado` | consignatária, com motivo | o acerto fica parado; a consignante cancela e fecha de novo |
| `cancelado` | consignante, com motivo (de `pendente` ou `contestado`) | libera para fechar outro |
| `confirmado` | consignatária | na mesma transação: confere que os eventos ainda somam o que foi fechado (senão 409), grava `acerto_id` neles e cria a **conta a pagar da consignatária** (fornecedor = consignante, categoria `Consignação`, vencimento do acerto) |
| `recebido` | consignante, com `data_recebimento` | registro do dinheiro recebido; a consignante não tem conta a receber no ERP (`contas_receber` exige venda), o acerto é o próprio recebível |

- **Um acerto pendente por vínculo** (índice único parcial). Contestado/cancelado não bloqueiam.
- **Padrões:** `data_corte` = hoje (SP), nunca futura; `data_vencimento` = corte + 5 dias, nunca antes do corte.
- **Saldo zero ou negativo** (só créditos de estornos) não fecha acerto: os créditos ficam abertos e abatem o próximo.
- **Venda depois do fechamento** fica fora do acerto (eventos com id maior que `ultimo_evento_id`) e entra no próximo.
- **Evento acertado é imutável:** o trigger de `consignacao_eventos` deixa preencher `acerto_id` uma única vez. Estorno de venda já acertada vira crédito no próximo acerto.
- **Encerrar o vínculo** também exige zero eventos em aberto e nenhum acerto `pendente`/`contestado` (além de zero peças no consignado).
- A consignante vê o status do pagamento da conta da consignatária (`pagamento_parceiro`), não o id dela; a consignatária vê o nº da venda de cada evento.

### Rotas
| Método e rota | Quem |
|---|---|
| `POST /vinculos/:id/acertos` `{ data_corte?, data_vencimento?, observacao? }` | consignante |
| `GET /acertos?vinculo_id=&status=&page=&pageSize=` | as duas |
| `GET /acertos/:id` (com `eventos`) | as duas |
| `POST /acertos/:id/confirmar` · `POST /acertos/:id/contestar` `{ motivo }` | consignatária |
| `POST /acertos/:id/cancelar` `{ motivo }` · `POST /acertos/:id/receber` `{ data_recebimento? }` | consignante |

## Fatia 5 — devolução de peças não vendidas (migration 144)
Como na remessa, **quem envia cria e quem recebe aceita**. Devolução não é dinheiro: não gera evento nem entra no acerto.

| Status | Quem | O que acontece |
|---|---|---|
| `pendente` | consignatária (`POST /vinculos/:id/devolucoes`) | as peças **saem do estoque dela na hora** (não podem mais ser vendidas) e os itens de remessa são baixados em FIFO (cada item da devolução congela a referência e o repasse da remessa de onde veio). Na consignante, as peças continuam no local consignado. |
| `recebida` | consignante, com `destino_local_id?` (Central ou maleta; padrão Central) | na mesma transação: saída do local consignado do vínculo e entrada no destino |
| `recusada` | consignante, com motivo (ex.: as peças não chegaram) | as peças voltam ao local de onde saíram na consignatária e aos itens de remessa |
| `cancelada` | consignatária, com motivo | idem |

- Só peças consignadas **deste** vínculo, com saldo no local de origem (padrão: Central da consignatária).
- Resumo do vínculo ganha `pecas_em_devolucao` (pendentes); `pecas_com_parceiro` já não conta as que estão voltando.
- Encerrar o vínculo continua exigindo o consignado zerado: devolução pendente segura o encerramento até ser recebida.
- A consignante não vê o local nem o produto da consignatária; a consignatária não vê o destino.

### Rotas
| Método e rota | Quem |
|---|---|
| `POST /vinculos/:id/devolucoes` `{ itens: [{ produto_id, quantidade }], origem_local_id?, observacao? }` | consignatária (`produto_id` = o produto consignado dela) |
| `GET /vinculos/:id/pecas` (peças deste vínculo com saldo, para montar a devolução) | consignatária |
| `GET /devolucoes?vinculo_id=&status=&page=&pageSize=` · `GET /devolucoes/:id` | as duas |
| `POST /devolucoes/:id/receber` `{ destino_local_id?, itens?: [{ produto_id, quantidade }], motivo? }` (ver abaixo) · `POST /devolucoes/:id/recusar` `{ motivo }` | consignante |
| `POST /devolucoes/:id/cancelar` `{ motivo }` | consignatária |

### Devolução parcial e pela Maleta (migration 146)
- **Origem**: `origem_local_id` aceita só Central ou maleta ativas da própria consignatária (400 nos demais, incluindo o local consignado). `GET /vinculos/:id/pecas` devolve, por peça, `saldo_central` e `locais: [{ local_id, nome, tipo, saldo }]`.
- **Recebimento por item**: `itens` informa quanto chegou de cada peça da **consignante** (0..devolvido); todas as peças da devolução devem constar. Sem `itens`, recebe tudo. Zero em tudo → 400 (use a recusa).
- **Parcial** (algum item < devolvido) exige `motivo` (≥ 3 caracteres) e fica gravado na devolução. O recebido sai do local consignado e entra no destino; o **não recebido volta ao local de origem da consignatária e aos itens de remessa** (`quantidade_baixada` diminui), como numa recusa. Status final: `recebida`; cada linha guarda `quantidade_recebida`.
- A quantidade recebida é distribuída nas linhas FIFO da devolução da mais antiga (menor `remessa_item_id`) para a mais nova. Invariante: saldo do salão no produto = Σ(`quantidade` − `quantidade_baixada`) dos itens de remessa.
- Sem efeito financeiro: parcial continua não gerando evento nem entrando no acerto.

## Valor de estoque e repasse: os conceitos separados
Nos relatórios de estoque (`/relatorios/inventario`: `totais`, `por_local`, `items`; `sem_venda` de `/relatorios/produtos`), só com permissão de custo:

| Campo | O que é | Quem vê valor |
|---|---|---|
| `valor_custo` | **Patrimônio próprio**: peças próprias × custo, em qualquer local (inclui as que estão no parceiro). Peça consignada (`origem = 'consignado'`) vale 0 aqui. | os dois |
| `valor_no_parceiro` | **Capital próprio imobilizado**: parte do `valor_custo` parada em local `consignado`. Não soma ao patrimônio, só mostra quanto dele está fora de casa. | consignante |
| `valor_terceiros` | **Estoque de terceiros**: peça consignada em mãos × `produtos.custo` (= repasse). É do parceiro; nunca soma ao patrimônio. | consignatária |

- **Custo econômico da mercadoria vendida**: `itens_venda.custo_unitario` = repasse FIFO (ver "Custo do item vendido"); `/relatorios/produtos` marca `consignado: true` e a margem (`lucro_bruto`) é preço − repasse.
- **Repasse devido** (`GET /consignacao/vinculos/:id/resumo`): `devido_em_aberto` (eventos ainda sem acerto confirmado) + `devido_em_acerto` (acerto **confirmado** e não recebido) = `devido_total`. Acerto pendente ou contestado não soma: os eventos dele seguem em aberto.
- Sinais do resumo para a Central: `acertos_pendentes` (pendente + contestado), `acertos_a_receber` (confirmado) e `pecas_paradas` (saldo com o parceiro de itens de remessa aceita há mais de 30 dias sem venda nos últimos 30 dias).
- Vendedor não recebe nenhum desses valores. A margem da consignante sobre o que o parceiro vendeu (repasse − custo da peça dela) fica fora: o custo histórico da peça dela não é congelado no evento.

## Ordem de locks (concorrência)

- O vínculo é só a "porteira" de remessa, devolução e fechamento de acerto: trava-se com `executarComLockPorteira`
  (`FOR NO KEY UPDATE`), nunca com `FOR UPDATE`. Motivo: a venda do salão trava o produto dele e depois insere
  `consignacao_eventos`, o que pede `KEY SHARE` na linha do vínculo; com `FOR UPDATE` na devolução (vínculo → produto)
  as duas transações se cruzavam e o Postgres abortava uma delas (deadlock, HTTP 500).
- Ordem dentro dos fluxos de estoque: produto do salão → item de remessa (FIFO) → produto da consignante.
- Regressão: `tests/routes/consignacaoConcorrencia.integration.test.js`.

## Integridade (migration 145 e travas de edição)

- **Acerto**: trigger `acertos_consignacao_guarda`. Total, quantidade, corte, vencimento, último evento, partes e observação
  nunca mudam; status só anda `pendente → confirmado|contestado|cancelado`, `contestado → cancelado`, `confirmado → recebido`;
  a conta a pagar é preenchida uma vez; recebimento e resolução gravados não mudam; DELETE é barrado.
- **Produto consignado no salão** (`origem = 'consignado'`): nome, código, unidade, custo (= repasse), situação e rastreio só
  mudam por remessa/reposição da consignante; `PUT`/`DELETE /produtos/:id` devolvem 409. Preço, categoria e loja seguem do salão.
- **Conta a pagar do acerto**: só pode ser paga. `PUT`/`DELETE /contas-pagar/:id` devolvem 409. Se estiver errada, o caminho é
  a consignante cancelar o acerto antes da confirmação.
- **Saída/ajuste para menos em peça consignada** (vira perda a pagar): só administrador. Estoquista segue com as peças próprias.

## Custo do item vendido (margem do salão)

- Venda de peça consignada: `itens_venda.custo_unitario` passa a ser o **repasse FIFO** — média ponderada (em centavos) do
  `valor_repasse` dos itens de remessa que a venda consumiu — e não o `produtos.custo`. Assim, custo × quantidade do item
  = soma dos repasses dos eventos `venda` daquela venda, e a margem do salão bate com o que ele deve à consignante.
- `produtos.custo` do produto consignado segue sendo o repasse da última reposição: é só referência (preço sugerido, tela).
  Não entra mais em margem nem em repasse.
- Cancelamento dentro do prazo estorna os eventos; o custo congelado do item não muda (histórico). Vendas anteriores a esta
  mudança ficam como estavam (sem recálculo retroativo).

## Idempotência (header `Idempotency-Key`)

- `POST /consignacao/vinculos/:id/remessas`, `/devolucoes` e `/acertos` aceitam `Idempotency-Key` (8 a 80 caracteres
  `A-Za-z0-9_-`, o mesmo formato do caixa). Sem o header o comportamento é o de sempre.
- Mesma chave + mesmo conteúdo: devolve o mesmo recurso (201) sem repetir efeito; simultâneas se serializam e só uma cria.
  Mesma chave + conteúdo diferente: 422. Operação que falhou não consome a chave (rollback junto).
- Tabela `idempotency_keys` (migration 021), única por empresa + chave + endpoint; o endpoint inclui o id do vínculo.
  Ações de transição (aceitar, confirmar, receber, recusar, cancelar) já são idempotentes pelo status e pelo lock.
- O frontend deve gerar uma chave por tentativa de envio do formulário e reaproveitá-la em retry/duplo clique.
