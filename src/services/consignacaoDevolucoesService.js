const AppError = require('../errors/AppError');
const repo = require('../repositories/consignacaoDevolucoesRepository');

// Devolução de peças à consignante (fatia 5). A consignatária cria e pode cancelar; a consignante recebe ou recusa.
// Ninguém vê o local nem ids de produto da outra empresa; a consignante não vê o produto da consignatária.

const centavos = (v) => Math.round(Number(v) * 100);
const reais = (c) => c / 100;

function apresentar(d, empresa_id) {
    const ehConsignante = d.empresa_id === empresa_id;
    let resolvidaPela = null;
    if (d.resolvido_por_empresa_id) resolvidaPela = d.resolvido_por_empresa_id === d.empresa_id ? 'consignante' : 'consignataria';

    const saida = {
        id: d.id,
        vinculo_id: d.vinculo_id,
        papel: ehConsignante ? 'consignante' : 'consignataria',
        status: d.status,
        empresa_parceira: { nome: ehConsignante ? d.consignataria_nome : d.consignante_nome },
        origem: ehConsignante ? null : { id: d.origem_local_id, nome: d.origem_nome },
        destino: ehConsignante && d.destino_local_id ? { id: d.destino_local_id, nome: d.destino_nome } : null,
        observacao: d.observacao,
        motivo: d.motivo,
        criado_em: d.criado_em,
        resolvido_em: d.resolvido_em,
        resolvida_pela: resolvidaPela
    };

    if (d.itens) {
        saida.itens = d.itens.map((i) => ({
            nome: i.nome,
            quantidade: i.quantidade,
            quantidade_recebida: i.quantidade_recebida,
            preco_referencia: i.preco_referencia,
            valor_repasse: i.valor_repasse,
            subtotal_referencia: reais(centavos(i.preco_referencia) * i.quantidade),
            produto_id: ehConsignante ? i.produto_id : i.produto_consignatario_id
        }));
        saida.totais = {
            pecas: saida.itens.reduce((s, i) => s + i.quantidade, 0),
            pecas_recebidas: d.status === 'recebida' ? saida.itens.reduce((s, i) => s + (i.quantidade_recebida ?? 0), 0) : null,
            total_referencia: reais(saida.itens.reduce((s, i) => s + centavos(i.subtotal_referencia), 0)),
            total_repasse: reais(d.itens.reduce((s, i) => s + centavos(i.valor_repasse) * i.quantidade, 0))
        };
    } else {
        saida.totais = {
            pecas: d.pecas ?? 0,
            total_referencia: reais(centavos(d.total_referencia ?? 0)),
            total_repasse: reais(centavos(d.total_repasse ?? 0))
        };
    }
    return saida;
}

async function obter(id, usuario) {
    const d = await repo.obter(usuario.empresa_id, id);
    if (!d) throw new AppError('Devolução não encontrada', 404);
    return apresentar(d, usuario.empresa_id);
}

async function criar(vinculo_id, dados, usuario, chave_idempotencia = null) {
    const id = await repo.criar({
        empresa_id: usuario.empresa_id, usuario_id: usuario.id, vinculo_id,
        origem_local_id: dados.origem_local_id, itens: dados.itens, observacao: dados.observacao,
        idempotencia: { chave: chave_idempotencia, corpo: dados }
    });
    return obter(id, usuario);
}

async function listar({ vinculo_id, status, page, pageSize }, usuario) {
    const { items, total } = await repo.listar({ empresa_id: usuario.empresa_id, vinculo_id, status, limit: pageSize, offset: (page - 1) * pageSize });
    return {
        items: items.map((d) => apresentar(d, usuario.empresa_id)),
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
}

async function receber(id, dados, usuario) {
    await repo.receber({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, destino_local_id: dados.destino_local_id, itens: dados.itens, motivo: dados.motivo });
    return obter(id, usuario);
}

async function recusar(id, motivo, usuario) {
    await repo.recusar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

async function cancelar(id, motivo, usuario) {
    await repo.cancelar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

async function pecas(vinculo_id, usuario) {
    const rows = await repo.pecasDaConsignataria(usuario.empresa_id, vinculo_id);
    if (!rows) throw new AppError('Vínculo não encontrado', 404);
    return rows;
}

module.exports = { criar, obter, listar, receber, recusar, cancelar, pecas };
