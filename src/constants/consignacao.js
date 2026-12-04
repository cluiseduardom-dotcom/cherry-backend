// Consignação entre empresas (migration 139). Valores fechados aqui e repetidos nos CHECK do banco.

const PERIODICIDADES_ACERTO = ['semanal', 'quinzenal', 'mensal'];

const BASES_COMISSAO = ['referencia'];

const PADROES = Object.freeze({
    PRAZO_DEVOLUCAO_DIAS: 7,
    PERIODICIDADE_ACERTO: 'mensal',
    BASE_COMISSAO: 'referencia'
});

const LIMITES = Object.freeze({
    PRAZO_DEVOLUCAO_MAX_DIAS: 90,
    // Convite: código de uso único, válido por poucos dias; quem perdeu pede um novo (renovar).
    CONVITE_VALIDADE_DIAS: 7,
    // Tentativas de consultar/aceitar convite por empresa e por hora (contra força bruta do código).
    CONVITE_TENTATIVAS_POR_HORA: 20,
    // Itens por remessa (mesmo teto da transferência, que a remessa usa por baixo).
    REMESSA_MAX_ITENS: 200
});

// Alfabeto sem caracteres ambíguos (0/O, 1/I/L). 10 caracteres de 31 símbolos ≈ 49,5 bits.
const ALFABETO_CONVITE = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const TAMANHO_CONVITE = 10;

module.exports = { PERIODICIDADES_ACERTO, BASES_COMISSAO, PADROES, LIMITES, ALFABETO_CONVITE, TAMANHO_CONVITE };
