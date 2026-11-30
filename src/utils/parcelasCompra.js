const AppError = require('../errors/AppError');
const { somarDias, somarMeses } = require('./dataSaoPaulo');

// Plano de contas a pagar de uma compra a prazo. Função pura (sem banco), toda em CENTAVOS inteiros para não acumular erro de
// ponto flutuante: a soma das contas é sempre exatamente o valor total da compra.
//
//  - sem entrada e 1 parcela: 1 conta no vencimento = data + prazo (comportamento de sempre);
//  - `parcelas` N: N contas iguais; a k-ésima vence em data + k x prazo (prazo 30 dias, N=2: 30 e 60 dias; prazo 1 mês, N=2:
//    +1 e +2 meses, por calendário, sempre calculado a partir da data da compra para não acumular o clamp de fim de mês);
//  - `entrada`: parte paga na data da compra, vira a conta numero 0 (vencimento = data da compra); as parcelas dividem o saldo.
//
// Divisão do saldo: cada parcela recebe a mesma quantia em centavos (piso) e a ÚLTIMA absorve os centavos que sobram.

function emCentavos(valor, mensagem) {
    const centavos = Math.round(Number(valor) * 100);

    if (!Number.isFinite(centavos) || Math.abs(Number(valor) * 100 - centavos) > 1e-6) {
        throw new AppError(mensagem, 400);
    }

    return centavos;
}

function vencimentoDaParcela(dataCompra, { diasPrazo, mesesPrazo }, k) {
    return mesesPrazo != null ? somarMeses(dataCompra, mesesPrazo * k) : somarDias(dataCompra, diasPrazo * k);
}

function planejarContasPagar({ compraId, valorTotal, dataCompra, diasPrazo, mesesPrazo, entrada, parcelas }) {
    const quantidade = parcelas ?? 1;
    const totalCentavos = emCentavos(valorTotal, 'Valor total da compra inválido');
    const entradaCentavos = entrada == null ? 0 : emCentavos(entrada, 'Valor da entrada deve ter no máximo 2 casas decimais');

    if (entradaCentavos < 0) {
        throw new AppError('A entrada deve ser maior que zero', 400);
    }

    if (entradaCentavos >= totalCentavos && entrada != null) {
        throw new AppError('A entrada deve ser menor que o total da compra', 400);
    }

    const saldoCentavos = totalCentavos - entradaCentavos;
    const baseCentavos = Math.floor(saldoCentavos / quantidade);

    if (baseCentavos < 1) {
        throw new AppError(`O saldo da compra é pequeno demais para ${quantidade} parcelas`, 400);
    }

    const parcelado = entradaCentavos > 0 || quantidade > 1;
    const contas = [];

    if (entradaCentavos > 0) {
        contas.push({
            numero: 0,
            total: quantidade,
            descricao: `Compra #${compraId} — entrada`,
            valor: entradaCentavos / 100,
            vencimento: dataCompra
        });
    }

    for (let k = 1; k <= quantidade; k += 1) {
        const centavos = k === quantidade ? saldoCentavos - baseCentavos * (quantidade - 1) : baseCentavos;

        contas.push({
            numero: k,
            total: quantidade,
            descricao: parcelado ? `Compra #${compraId} — parcela ${k}/${quantidade}` : `Compra #${compraId}`,
            valor: centavos / 100,
            vencimento: vencimentoDaParcela(dataCompra, { diasPrazo, mesesPrazo }, k)
        });
    }

    return contas;
}

module.exports = { planejarContasPagar };
