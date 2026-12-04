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

## Próximas fatias
2. **Remessa** — transferência da consignante para o local do vínculo, com preço de referência e repasse congelados por item;
   o aceite cria o produto "de terceiro" na consignatária (sem custo de aquisição, sem lote).
3. **Eventos de venda** — venda, estorno e perda na consignatária geram eventos idempotentes, com baixa FIFO na consignante e a visão em tempo real.
4. **Acerto** — fechamento periódico, conta a pagar na consignatária e conta a receber na consignante.
