const contasPagarRepository = require('../repositories/contasPagarRepository');
const integracaoPagamentoContaPagarService = require('./integracaoPagamentoContaPagarService');
const AppError = require('../errors/AppError');
const { hojeSP, dataDoBanco } = require('../utils/dataSaoPaulo');

// "atrasado" nunca é gravado: é sempre derivado de status + data_vencimento
// no momento da resposta, no mesmo espírito de produtosService.comMargem.
// Comparação por string de data (YYYY-MM-DD) evita pegadinha de fuso horário
// entre o Date que o pg devolve pra uma coluna DATE e o "hoje" do servidor.
function comAtraso(conta) {
    if (!conta) return conta;

    // "Hoje" é o dia de Brasília (o servidor roda em UTC: entre 21h e 23h59 ele já está no dia seguinte e uma conta que
    // vence hoje apareceria atrasada). O vencimento vem como Date (DATE do pg) ou texto e volta ao mesmo dia gravado.
    const hoje = hojeSP();
    const vencimento = dataDoBanco(conta.data_vencimento);
    const atrasado = conta.status === 'pendente' && vencimento < hoje;

    return { ...conta, atrasado };
}

async function listar({ page, pageSize, status, vencimentoDe, vencimentoAte }, empresaId) {
    const limit = pageSize;
    const offset = (page - 1) * pageSize;

    const { items, total } = await contasPagarRepository.listarPaginado({
        limit,
        offset,
        status,
        vencimentoDe,
        vencimentoAte,
        empresa_id: empresaId
    });

    return {
        items: items.map(comAtraso),
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
}

async function buscarPorId(id, empresaId) {
    const conta = await contasPagarRepository.buscarPorId(id, empresaId);

    if (!conta) {
        throw new AppError('Conta a pagar não encontrada', 404);
    }

    return comAtraso(conta);
}

async function criar(dados, usuario_id, empresaId) {
    const conta = await contasPagarRepository.criar({ ...dados, usuario_id, empresa_id: empresaId });
    return comAtraso(conta);
}

// A checagem de "só pendente pode ser editada" mora no repository (transação
// com FOR UPDATE), mesmo motivo de marcarComoPaga/cancelar: leitura+checagem
// aqui deixaria uma janela para um PATCH concorrente escapar da validação.
async function atualizar(id, dados, empresaId) {
    if (await contasPagarRepository.ehDeAcertoConsignacao(id, empresaId)) {
        throw new AppError('Esta conta nasceu de um acerto de consignação e não pode ser editada; só pode ser paga. Se estiver errada, fale com a empresa consignante.', 409);
    }

    const atualizada = await contasPagarRepository.atualizar(id, dados, empresaId);
    return comAtraso(atualizada);
}

// A checagem de "só pendente pode virar paga/cancelada" mora no repository
// (transação com FOR UPDATE), não aqui — mesmo motivo de vendasService.cancelar
// delegar direto pro repository: fazer a leitura+checagem aqui e a escrita lá
// deixaria uma janela para duas requisições concorrentes passarem ambas pela
// checagem antes de qualquer uma escrever.
async function marcarComoPaga(id, dados, usuario) {
    // Compatibilidade com chamadas legadas que ainda passam empresaId diretamente.
    // O fluxo novo usa o usuário autenticado e integra Payment Layer + liquidação.
    if (usuario === undefined) {
        const conta = await contasPagarRepository.marcarComoPaga(id, dados);
        return comAtraso(conta);
    }

    const resultado = await integracaoPagamentoContaPagarService.pagar(id, dados || {}, usuario);
    return { ...comAtraso(resultado.conta), transacao_pagamento: resultado.transacao_pagamento, liquidacao: resultado.liquidacao };
}

async function cancelar(id, empresaId) {
    if (await contasPagarRepository.ehDeAcertoConsignacao(id, empresaId)) {
        throw new AppError('Esta conta nasceu de um acerto de consignação e não pode ser cancelada; só pode ser paga. Se estiver errada, fale com a empresa consignante.', 409);
    }

    const cancelada = await contasPagarRepository.cancelar(id, empresaId);
    return comAtraso(cancelada);
}

module.exports = {
    listar,
    buscarPorId,
    criar,
    atualizar,
    marcarComoPaga,
    cancelar
};
