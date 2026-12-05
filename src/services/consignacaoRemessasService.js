const AppError = require('../errors/AppError');
const repo = require('../repositories/consignacaoRemessasRepository');

// Remessa de consignação (fatia 2). Quem vê o quê é decidido AQUI, pelo papel da empresa do JWT na remessa:
//   consignante   vê o local de origem e o produto/SKU dela;
//   consignataria vê o nome da peça, preço de referência, comissão e repasse, e o produto dela depois do aceite.
// Ninguém recebe o custo de aquisição da consignante (ele nem é lido) nem ids da outra empresa.

const centavos = (v) => Math.round(Number(v) * 100);
const reais = (c) => c / 100;

function apresentarItem(i, ehConsignante) {
    const base = {
        nome: i.nome,
        quantidade: i.quantidade,
        preco_referencia: i.preco_referencia,
        comissao_pct: i.comissao_pct,
        valor_repasse: i.valor_repasse,
        subtotal_referencia: reais(centavos(i.preco_referencia) * i.quantidade),
        subtotal_repasse: reais(centavos(i.valor_repasse) * i.quantidade)
    };
    return ehConsignante
        ? { ...base, produto_id: i.produto_id, sku: i.sku }
        : { ...base, produto_id: i.produto_consignatario_id ?? null };
}

function apresentar(r, empresa_id) {
    const ehConsignante = r.empresa_id === empresa_id;

    let resolvidaPela = null;
    if (r.resolvido_por_empresa_id) resolvidaPela = r.resolvido_por_empresa_id === r.empresa_id ? 'consignante' : 'consignataria';

    const saida = {
        id: r.id,
        vinculo_id: r.vinculo_id,
        papel: ehConsignante ? 'consignante' : 'consignataria',
        status: r.status,
        empresa_parceira: { nome: ehConsignante ? r.consignataria_nome : r.consignante_nome },
        origem: ehConsignante ? { id: r.origem_local_id, nome: r.origem_nome } : null,
        observacao: r.observacao,
        criado_em: r.criado_em,
        resolvido_em: r.resolvido_em,
        resolvida_pela: resolvidaPela,
        motivo_resolucao: r.motivo_resolucao
    };

    if (r.itens) {
        const itens = r.itens.map((i) => apresentarItem(i, ehConsignante));
        saida.itens = itens;
        saida.totais = {
            pecas: itens.reduce((s, i) => s + i.quantidade, 0),
            total_referencia: reais(itens.reduce((s, i) => s + centavos(i.subtotal_referencia), 0)),
            total_repasse: reais(itens.reduce((s, i) => s + centavos(i.subtotal_repasse), 0))
        };
    } else if (r.totais) {
        saida.totais = {
            pecas: r.totais.pecas,
            total_referencia: reais(centavos(r.totais.total_referencia)),
            total_repasse: reais(centavos(r.totais.total_repasse))
        };
    }

    return saida;
}

async function obter(id, usuario) {
    const r = await repo.obter(usuario.empresa_id, id);
    if (!r) throw new AppError('Remessa não encontrada', 404);
    return apresentar(r, usuario.empresa_id);
}

async function criar(vinculo_id, dados, usuario, chave_idempotencia = null) {
    const id = await repo.criar({ empresa_id: usuario.empresa_id, usuario_id: usuario.id, vinculo_id, ...dados, idempotencia: { chave: chave_idempotencia, corpo: dados } });
    return obter(id, usuario);
}

async function listar({ vinculo_id, status, page, pageSize }, usuario) {
    const { items, total } = await repo.listar({
        empresa_id: usuario.empresa_id, vinculo_id, status, limit: pageSize, offset: (page - 1) * pageSize
    });
    return {
        items: items.map((r) => apresentar(r, usuario.empresa_id)),
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
}

async function cancelar(id, motivo, usuario) {
    await repo.cancelar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

async function recusar(id, motivo, usuario) {
    await repo.recusar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

async function aceitar(id, usuario) {
    const { avisos } = await repo.aceitar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id });
    return { ...(await obter(id, usuario)), avisos };
}

module.exports = { criar, obter, listar, cancelar, recusar, aceitar };
