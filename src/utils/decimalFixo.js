'use strict';

// Aritmética decimal exata para cálculos financeiros, sem ponto flutuante.
// Valores viram BigInt escalados por 10^ESCALA (12 casas). O arredondamento acontece só onde o chamador pede
// (arredondar/teto/piso a N casas), nunca escondido nas operações. Entrada aceita número finito ou string
// decimal ("1.234,56" NÃO: o separador decimal é ponto, como o NUMERIC do PostgreSQL devolve).

const ESCALA = 12;
const FATOR = 10n ** BigInt(ESCALA);

class ValorDecimalInvalido extends TypeError {}

function deTexto(texto) {
    const t = texto.trim();
    const m = t.match(/^([+-])?(\d+)(?:\.(\d+))?$/);
    if (!m) throw new ValorDecimalInvalido(`Valor decimal inválido: ${texto}`);
    const [, sinal, inteiro, fracao = ''] = m;
    if (fracao.length > ESCALA) throw new ValorDecimalInvalido(`Mais de ${ESCALA} casas decimais: ${texto}`);
    const v = BigInt(inteiro) * FATOR + BigInt(fracao.padEnd(ESCALA, '0'));
    return sinal === '-' ? -v : v;
}

// Converte entrada (string, number finito, ou já-decimal) para a representação interna.
function dec(valor) {
    if (typeof valor === 'bigint') return valor;
    if (typeof valor === 'number') {
        if (!Number.isFinite(valor)) throw new ValorDecimalInvalido('Número não finito');
        // toFixed evita notação exponencial; 12 casas cobrem qualquer dado monetário/percentual real.
        return deTexto(valor.toFixed(ESCALA).replace(/0+$/, '').replace(/\.$/, ''));
    }
    if (typeof valor === 'string') return deTexto(valor);
    throw new ValorDecimalInvalido('Valor ausente ou de tipo inválido');
}

const ZERO = 0n;
const UM = FATOR;
const CEM = 100n * FATOR;

const soma = (...vs) => vs.reduce((a, b) => a + b, 0n);
const sub = (a, b) => a - b;

// Divisão inteira com arredondamento meio-para-longe-do-zero.
function divArred(numerador, denominador) {
    if (denominador === 0n) throw new RangeError('Divisão por zero');
    const negativo = (numerador < 0n) !== (denominador < 0n);
    const n = numerador < 0n ? -numerador : numerador;
    const d = denominador < 0n ? -denominador : denominador;
    const q = (n * 2n + d) / (d * 2n);
    return negativo ? -q : q;
}

const mul = (a, b) => divArred(a * b, FATOR);
const div = (a, b) => divArred(a * FATOR, b);
const pct = (p) => div(p, CEM); // 6 (%) -> 0,06

function passo(casas) {
    if (!Number.isInteger(casas) || casas < 0 || casas > ESCALA) throw new RangeError('Casas inválidas');
    return 10n ** BigInt(ESCALA - casas);
}

// Meio para longe do zero (o "arredondar" comercial).
function arredondar(v, casas = 2) {
    const p = passo(casas);
    return divArred(v, p) * p;
}

// Em direção a +infinito (para mínimos: o preço mínimo nunca fica abaixo do necessário).
function teto(v, casas = 2) {
    const p = passo(casas);
    const q = v / p;
    return (v % p === 0n || v < 0n ? q : q + 1n) * p;
}

// Em direção a -infinito (para máximos: o teto de compra nunca passa do permitido).
function piso(v, casas = 2) {
    const p = passo(casas);
    const q = v / p;
    return (v % p === 0n || v > 0n ? q : q - 1n) * p;
}

function paraTexto(v, casas = 2) {
    const r = arredondar(v, casas);
    const negativo = r < 0n;
    const abs = negativo ? -r : r;
    const inteiro = abs / FATOR;
    const fracao = (abs % FATOR).toString().padStart(ESCALA, '0').slice(0, casas);
    return `${negativo ? '-' : ''}${inteiro}${casas ? `.${fracao}` : ''}`;
}

const max = (a, b) => (a > b ? a : b);

module.exports = {
    ESCALA, ZERO, UM, CEM, ValorDecimalInvalido,
    dec, soma, sub, mul, div, pct, arredondar, teto, piso, paraTexto, max
};
