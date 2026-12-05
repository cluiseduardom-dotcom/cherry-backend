const AppError = require('../errors/AppError');
const repo = require('../repositories/consignacaoAcertosRepository');
const { hojeSP, somarDias, dataDoBanco } = require('../utils/dataSaoPaulo');

// Acerto de consignação (fatia 4). Consignante fecha, cancela e registra o recebimento; consignatária confirma (gera a
// conta a pagar dela) ou contesta. As duas pontas veem o acerto e os eventos dele; ninguém vê ids da outra empresa.

const VENCIMENTO_PADRAO_DIAS = 5;

function apresentar(a, empresa_id, eventos) {
    const ehConsignante = a.empresa_id === empresa_id;
    const saida = {
        id: a.id,
        vinculo_id: a.vinculo_id,
        papel: ehConsignante ? 'consignante' : 'consignataria',
        empresa_parceira: { nome: ehConsignante ? a.consignataria_nome : a.consignante_nome },
        status: a.status,
        data_corte: dataDoBanco(a.data_corte),
        data_vencimento: dataDoBanco(a.data_vencimento),
        quantidade_eventos: a.quantidade_eventos,
        total: a.total,
        observacao: a.observacao,
        motivo: a.motivo,
        criado_em: a.criado_em,
        resolvido_em: a.resolvido_em,
        // Pagamento visto pelas duas pontas: a consignatária baixa a conta a pagar dela; a consignante confirma o recebimento.
        pagamento_parceiro: a.conta_pagar_status
            ? { status: a.conta_pagar_status, data_pagamento: dataDoBanco(a.conta_pagar_data_pagamento) }
            : null,
        data_recebimento: dataDoBanco(a.data_recebimento),
        conta_pagar_id: ehConsignante ? null : a.conta_pagar_id
    };
    if (eventos) {
        saida.eventos = eventos.map((e) => ({
            tipo: e.tipo,
            nome: e.nome,
            quantidade: e.quantidade,
            preco_referencia: e.preco_referencia,
            valor_repasse: e.valor_repasse,
            preco_praticado: e.preco_praticado,
            valor_devido: e.valor_devido,
            venda_id: ehConsignante ? null : e.venda_id,
            criado_em: e.criado_em
        }));
    }
    return saida;
}

async function obter(id, usuario) {
    const a = await repo.obter(usuario.empresa_id, id);
    if (!a) throw new AppError('Acerto não encontrado', 404);
    const eventos = await repo.eventos(a);
    // O vínculo pode não compartilhar o preço praticado com a consignante.
    if (a.empresa_id === usuario.empresa_id) {
        const { compartilha } = await repo.compartilhaPreco(a.empresa_id, a.vinculo_id);
        if (!compartilha) for (const e of eventos) e.preco_praticado = null;
    }
    return apresentar(a, usuario.empresa_id, eventos);
}

async function fechar(vinculo_id, dados, usuario, chave_idempotencia = null) {
    const hoje = hojeSP();
    const data_corte = dados.data_corte ?? hoje;
    if (data_corte > hoje) throw new AppError('A data de corte não pode ser futura', 400);
    const data_vencimento = dados.data_vencimento ?? somarDias(data_corte, VENCIMENTO_PADRAO_DIAS);
    if (data_vencimento < data_corte) throw new AppError('O vencimento não pode ser antes da data de corte', 400);

    const id = await repo.fechar({ empresa_id: usuario.empresa_id, usuario_id: usuario.id, vinculo_id, data_corte, data_vencimento, observacao: dados.observacao, idempotencia: { chave: chave_idempotencia, corpo: dados } });
    return obter(id, usuario);
}

async function listar({ vinculo_id, status, page, pageSize }, usuario) {
    const { items, total } = await repo.listar({ empresa_id: usuario.empresa_id, vinculo_id, status, limit: pageSize, offset: (page - 1) * pageSize });
    return {
        items: items.map((a) => apresentar(a, usuario.empresa_id)),
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
}

async function confirmar(id, usuario) {
    await repo.confirmar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id });
    return obter(id, usuario);
}

async function contestar(id, motivo, usuario) {
    await repo.contestar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

async function cancelar(id, motivo, usuario) {
    await repo.cancelar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

async function receber(id, dados, usuario) {
    const data_recebimento = dados.data_recebimento ?? hojeSP();
    if (data_recebimento > hojeSP()) throw new AppError('A data de recebimento não pode ser futura', 400);
    await repo.receber({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, data_recebimento });
    return obter(id, usuario);
}

module.exports = { fechar, obter, listar, confirmar, contestar, cancelar, receber };
