const crypto = require('node:crypto');
const AppError = require('../../errors/AppError');

// Idempotência por `Idempotency-Key` (mesma tabela e convenção de POST /vendas: idempotency_keys, única por
// empresa + chave + endpoint). Tudo dentro da transação de quem chama: se a operação falha, a chave some junto
// (ROLLBACK) e o retry vale; se a operação já foi gravada, o retry devolve o mesmo recurso, sem duplicar.
// Duas requisições simultâneas com a mesma chave se serializam no índice único: a segunda espera a primeira
// terminar e então reconhece a chave.
//
// O corpo entra no resumo: a mesma chave com conteúdo diferente é erro de quem chama (422), nunca um replay silencioso.

function resumirCorpo(corpo) {
    return crypto.createHash('sha256').update(JSON.stringify(corpo ?? {})).digest('hex');
}

// Sem chave (cliente antigo): não faz nada e o fluxo segue como sempre. Com chave: { repetida, recurso_id } ou reserva.
async function reservar(client, { empresa_id, usuario_id, chave, endpoint, corpo }) {
    if (!chave) return null;

    const resumo = resumirCorpo(corpo);
    const { rows } = await client.query(
        `INSERT INTO idempotency_keys (empresa_id, usuario_id, chave, endpoint, resposta)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (empresa_id, chave, endpoint) DO NOTHING
         RETURNING id`,
        [empresa_id, usuario_id, chave, endpoint, JSON.stringify({ resumo })]
    );

    if (rows.length) return { repetida: false, empresa_id, chave, endpoint, resumo };

    const { rows: [existente] } = await client.query(
        'SELECT recurso_id, resposta FROM idempotency_keys WHERE empresa_id = $1 AND chave = $2 AND endpoint = $3',
        [empresa_id, chave, endpoint]
    );

    if (!existente || existente.resposta?.resumo !== resumo) {
        throw new AppError('Esta Idempotency-Key já foi usada com outro conteúdo. Gere uma chave nova para uma nova operação.', 422);
    }
    if (!existente.recurso_id) {
        throw new AppError('Esta operação ainda está em processamento. Tente de novo em instantes.', 409);
    }

    return { repetida: true, recurso_id: existente.recurso_id };
}

async function registrar(client, reserva, recurso_id) {
    if (!reserva) return;
    await client.query(
        'UPDATE idempotency_keys SET recurso_id = $4 WHERE empresa_id = $1 AND chave = $2 AND endpoint = $3',
        [reserva.empresa_id, reserva.chave, reserva.endpoint, recurso_id]
    );
}

module.exports = { reservar, registrar, resumirCorpo };
