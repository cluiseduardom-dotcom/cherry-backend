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
- Na consignante, a venda do parceiro **não** entra no faturamento nem no Dashboard: fica na visão de consignação; a conta a receber nasce no acerto (fatia 4).

Função central: `estoqueRepository.criarMovimentacao` recebe `consignacao` ('venda', 'estorno_venda', 'remessa', 'interno', 'evento') de cada fluxo; sem ele, uma saída de peça consignada é perda e uma entrada é recusada.

### Rotas (`/consignacao`, admin + funcionalidade `consignacao`)
| Método e rota | Quem | Resposta |
|---|---|---|
| `GET /eventos?vinculo_id=&tipo=&page=&pageSize=` | as duas | eventos com peça, quantidade, referência, repasse, preço praticado, devido e `acertado`; a consignatária vê também o nº da venda |
| `GET /vinculos/:id/resumo` | as duas | `pecas_com_parceiro`, `valor_repasse_com_parceiro`, `pecas_vendidas`, `pecas_perdidas`, `devido_em_aberto` |

## Próxima fatia
4. **Acerto** — fechamento periódico dos eventos em aberto, conta a pagar na consignatária e conta a receber na consignante.
