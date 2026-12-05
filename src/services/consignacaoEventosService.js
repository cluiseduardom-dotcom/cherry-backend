const AppError = require('../errors/AppError');
const repo = require('../repositories/consignacaoEventosRepository');

// Visão em tempo real dos eventos (venda, estorno, perda) para as duas pontas.
//   consignante   vê peça, quantidade, referência, repasse, devido e, se o vínculo compartilha, o preço praticado;
//   consignataria vê o mesmo, mais o número da venda dela.
// Nenhuma ponta recebe ids da outra empresa nem o custo de aquisição.

const reais = (v) => (v == null ? null : Math.round(Number(v) * 100) / 100);

function apresentar(e, empresa_id) {
    const ehConsignante = e.empresa_id === empresa_id;
    return {
        id: e.id,
        vinculo_id: e.vinculo_id,
        papel: ehConsignante ? 'consignante' : 'consignataria',
        empresa_parceira: { nome: ehConsignante ? e.consignataria_nome : e.consignante_nome },
        tipo: e.tipo,
        nome: e.nome,
        quantidade: e.quantidade,
        preco_referencia: e.preco_referencia,
        valor_repasse: e.valor_repasse,
        preco_praticado: !ehConsignante || e.compartilha_preco_venda ? reais(e.preco_praticado) : null,
        valor_devido: reais(e.valor_devido),
        venda_id: ehConsignante ? null : e.venda_id,
        acertado: e.acerto_id != null,
        criado_em: e.criado_em
    };
}

async function listar({ vinculo_id, tipo, page, pageSize }, usuario) {
    const { items, total } = await repo.listar({
        empresa_id: usuario.empresa_id, vinculo_id, tipo, limit: pageSize, offset: (page - 1) * pageSize
    });
    return {
        items: items.map((e) => apresentar(e, usuario.empresa_id)),
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
}

async function resumo(vinculo_id, usuario) {
    const r = await repo.resumo(usuario.empresa_id, vinculo_id);
    if (!r) throw new AppError('Vínculo não encontrado', 404);
    return {
        vinculo_id: r.vinculo_id,
        papel: r.empresa_id === usuario.empresa_id ? 'consignante' : 'consignataria',
        pecas_com_parceiro: r.com_parceiro,
        valor_repasse_com_parceiro: reais(r.valor_repasse_com_parceiro),
        pecas_vendidas: r.vendidas,
        pecas_perdidas: r.perdidas,
        pecas_em_devolucao: r.em_devolucao,
        devido_em_aberto: reais(r.devido_em_aberto),
        devido_em_acerto: reais(r.devido_em_acerto),
        devido_total: reais(r.devido_total),
        acertos_pendentes: r.acertos_pendentes,
        acertos_a_receber: r.acertos_a_receber,
        pecas_paradas: r.pecas_paradas
    };
}

module.exports = { listar, resumo };
