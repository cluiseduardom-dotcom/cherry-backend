const crypto = require('node:crypto');
const { ALFABETO_CONVITE, TAMANHO_CONVITE } = require('../constants/consignacao');

// Código legível para ditar ou mandar por WhatsApp: XXXXX-XXXXX. Sorteio sem viés (crypto.randomInt).
function gerarCodigo() {
    let codigo = '';
    for (let i = 0; i < TAMANHO_CONVITE; i += 1) {
        codigo += ALFABETO_CONVITE[crypto.randomInt(ALFABETO_CONVITE.length)];
    }
    return `${codigo.slice(0, 5)}-${codigo.slice(5)}`;
}

// Aceita o código como a pessoa digitar (minúsculas, espaços, hífen). Devolve null se não tiver o formato.
function normalizarCodigo(entrada) {
    if (typeof entrada !== 'string') return null;
    const limpo = entrada.toUpperCase().replace(/[\s-]/g, '');
    if (limpo.length !== TAMANHO_CONVITE) return null;
    for (const c of limpo) {
        if (!ALFABETO_CONVITE.includes(c)) return null;
    }
    return limpo;
}

// Só o hash vai para o banco: um vazamento da tabela não entrega convites utilizáveis.
function hashCodigo(codigoNormalizado) {
    return crypto.createHash('sha256').update(codigoNormalizado).digest('hex');
}

module.exports = { gerarCodigo, normalizarCodigo, hashCodigo };
