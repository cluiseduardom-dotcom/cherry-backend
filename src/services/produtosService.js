const produtosRepository = require('../repositories/produtosRepository');
const produtoImagensRepository = require('../repositories/produtoImagensRepository');
const imagensStorage = require('./storage/imagensStorage');
const { paraResposta: imagemParaResposta } = require('./produtoImagensService');
const precosRepository = require('../repositories/precosRepository');
const categoriasRepository = require('../repositories/categoriasRepository');
const skuService = require('./skuService');
const historicoSkuRepository = require('../repositories/historicoSkuRepository');
const db = require('../config/db');
const AppError = require('../errors/AppError');
const { escopoDoTipo } = require('../utils/escopoCategoria');

// O preço de venda vale para `preco_base_quantidade` unidades-base (ex.: R$ 45 o kg = 1000 g) e o custo é por unidade-base:
// para comparar, o custo é levado à mesma base.
function comMargem(produto) {
    const precoVenda = produto.preco_venda == null ? null : Number(produto.preco_venda);
    const custo = Number(produto.custo) * (produto.preco_base_quantidade || 1);
    const margem_percentual = precoVenda != null && precoVenda > 0 ? Number((((precoVenda - custo) / precoVenda) * 100).toFixed(2)) : null;

    return { ...produto, margem_percentual };
}

async function resolverCanal(nome, empresaId) {
    const canal = await precosRepository.buscarCanalPorNome(nome, empresaId);

    if (!canal) {
        throw new AppError('Canal inválido', 400);
    }

    return canal;
}

function comPrecoCanal(produto, canalNome, precoRow) {
    // listarPrecosVigentesPorCanal usa LEFT JOIN LATERAL ... ON true, que sempre
    // devolve uma linha por produto (com colunas NULL quando não há preço) — por
    // isso `precoRow` sozinho não indica que existe preço: é preciso checar o
    // campo. Sem essa checagem, Number(null) vira 0 e o preço aparece como
    // "R$ 0,00" em vez de "sem preço definido".
    const temPreco = precoRow != null && precoRow.preco_venda != null;

    return {
        ...produto,
        preco_canal: {
            canal: canalNome,
            preco_venda: temPreco ? Number(precoRow.preco_venda) : null,
            markup_percentual: temPreco ? Number(precoRow.markup_percentual) : null,
            margem_percentual: temPreco ? Number(precoRow.margem_percentual) : null,
            vigente_desde: temPreco ? precoRow.vigente_desde : null
        }
    };
}

async function listar({ page, pageSize, canal }, empresaId) {
    const limit = pageSize;
    const offset = (page - 1) * pageSize;

    const canalRow = await resolverCanal(canal, empresaId);
    const { items, total } = await produtosRepository.listarPaginado({ limit, offset, empresa_id: empresaId });

    const precos = await precosRepository.listarPrecosVigentesPorCanal(items.map((produto) => produto.id), canalRow.id, empresaId);
    const precosPorProduto = new Map(precos.map((preco) => [preco.produto_id, preco]));

    const categoriaLinhas = await produtosRepository.buscarCategoriasPorProdutoIds(items.map((produto) => produto.id), empresaId);
    const categoriasPorProduto = new Map();
    for (const { produto_id, ...categoria } of categoriaLinhas) {
        if (!categoriasPorProduto.has(produto_id)) categoriasPorProduto.set(produto_id, []);
        categoriasPorProduto.get(produto_id).push(categoria);
    }

    const principais = await produtoImagensRepository.principaisPorProdutoIds(items.map((produto) => produto.id), empresaId);
    const imagemPorProduto = new Map(principais.map((linha) => [linha.produto_id, imagensStorage.urlPublica(linha.chave)]));

    return {
        items: items.map((produto) => ({
            ...comPrecoCanal(comMargem(produto), canalRow.nome, precosPorProduto.get(produto.id)),
            categorias: categoriasPorProduto.get(produto.id) || [],
            imagem_url: imagemPorProduto.get(produto.id) || null
        })),
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
}

async function buscarPorId(id, canal, empresaId) {
    const produto = await produtosRepository.buscarPorId(id, empresaId);

    if (!produto) {
        throw new AppError('Produto não encontrado', 404);
    }

    const canalRow = await resolverCanal(canal, empresaId);
    const precoRow = await precosRepository.buscarPrecoVigente(id, canalRow.id, empresaId);
    const categorias = await produtosRepository.buscarCategoriasDoProduto(id, empresaId);

    const imagens = (await produtoImagensRepository.listarPorProduto(id, empresaId)).map(imagemParaResposta);

    return {
        ...comPrecoCanal(comMargem(produto), canalRow.nome, precoRow),
        categorias,
        imagens,
        imagem_url: imagens.length ? imagens[0].url : null
    };
}

async function criar(dados, empresaId, usuarioId) {
    const produto = await produtosRepository.criar({ ...dados, empresa_id: empresaId, usuario_id: usuarioId });

    return comMargem(produto);
}

// Produto consignado (origem = 'consignado') é cadastro de terceiros: nome, código, unidade, custo (= repasse) e situação
// vêm da consignante e só mudam por ela (remessa/reposição). O salão ajusta preço, categoria e loja.
const CAMPOS_TRAVADOS_CONSIGNADO = ['nome', 'sku', 'unidade', 'custo', 'ativo', 'rastreia_unidade'];
const MSG_CONSIGNADO = 'Este produto é consignado: nome, código, unidade, custo e situação vêm da empresa consignante. Você pode ajustar preço, categoria e loja.';

// NUMERIC volta do pg como texto ('40.00'): custo compara como número.
const mudou = (campo, novo, atual) => (campo === 'custo' ? Number(novo) !== Number(atual) : novo !== atual);

async function atualizar(id, dados, empresaId) {
    const produto = await produtosRepository.buscarPorId(id, empresaId);

    if (!produto) {
        throw new AppError('Produto não encontrado', 404);
    }

    if (produto.origem === 'consignado' && CAMPOS_TRAVADOS_CONSIGNADO.some((campo) => dados[campo] !== undefined && mudou(campo, dados[campo], produto[campo]))) {
        throw new AppError(MSG_CONSIGNADO, 409);
    }

    // A base só vale para G/ML: confere o resultado final (unidade e base novas ou as salvas).
    const baseFinal = dados.preco_base_quantidade ?? produto.preco_base_quantidade;
    const unidadeFinal = dados.unidade ?? produto.unidade;

    if (baseFinal > 1 && !['G', 'ML'].includes(unidadeFinal)) {
        throw new AppError('Preço por kg ou litro só vale para produtos em G ou ML. Volte o preço para "por unidade" antes de trocar a unidade.', 400);
    }

    if (baseFinal > 1 && produto.preco_base_quantidade === 1) {
        const { rows } = await db.query('SELECT 1 FROM produtos_loja WHERE produto_id = $1 AND empresa_id = $2 AND visivel', [id, empresaId]);

        if (rows.length) throw new AppError('Tire o produto da loja online antes de vendê-lo por kg ou litro', 409);
    }

    const { rastreia_unidade: rastreio, ...demais } = dados;

    // Trocar a unidade de um produto rastreado quebraria a regra (rastreio só em UN).
    if (unidadeFinal !== 'UN' && (rastreio === true || (rastreio === undefined && produto.rastreia_unidade))) {
        throw new AppError('Produto rastreado por IMEI/série precisa ser vendido por unidade (UN)', 400);
    }

    if (rastreio !== undefined) {
        await produtosRepository.definirRastreioUnidade(id, rastreio, empresaId);
    }

    const atualizado = Object.keys(demais).length
        ? await produtosRepository.atualizar(id, demais, empresaId)
        : await produtosRepository.buscarPorId(id, empresaId);

    return comMargem(atualizado);
}

async function remover(id, empresaId) {
    const produto = await produtosRepository.buscarPorId(id, empresaId);

    if (!produto) {
        throw new AppError('Produto não encontrado', 404);
    }

    if (produto.origem === 'consignado') {
        throw new AppError(MSG_CONSIGNADO, 409);
    }

    const desativado = await produtosRepository.desativar(id, empresaId);

    return comMargem(desativado);
}

async function ajustarPreco(id, percentual, empresaId) {
    const produto = await produtosRepository.buscarPorId(id, empresaId);

    if (!produto) {
        throw new AppError('Produto não encontrado', 404);
    }

    return produtosRepository.ajustarPreco(id, percentual, empresaId);
}

async function categorizar(id, categoriaIds, empresaId, usuarioId) {
    const produto = await produtosRepository.buscarPorId(id, empresaId);

    if (!produto) {
        throw new AppError('Produto não encontrado', 404);
    }

    let categorias = [];
    const escopo = escopoDoTipo(produto.tipo);

    if (categoriaIds.length > 0) {
        categorias = await categoriasRepository.buscarPorIds(categoriaIds, empresaId);

        if (categorias.length !== categoriaIds.length) {
            throw new AppError('Categoria inválida', 400);
        }

        // Insumo só usa categorias de insumo; produto acabado só as de produto.
        if (categorias.some((c) => (c.escopo ?? 'produto') !== escopo)) {
            throw new AppError(
                escopo === 'insumo'
                    ? 'Insumos só aceitam categorias de insumo'
                    : 'Produtos só aceitam categorias de produto',
                400
            );
        }

        const niveis = categorias.map((c) => c.nivel);
        if (new Set(niveis).size !== niveis.length) {
            throw new AppError('Não é permitido mais de uma categoria do mesmo nível', 400);
        }
    }

    const client = await db.connect();
    let produtoAtualizado = produto;

    try {
        await client.query('BEGIN');

        await produtosRepository.substituirCategorias(id, categoriaIds, empresaId, client);

        if (!produto.sku && categorias.length > 0) {
            const resultadoSku = await skuService.gerar(categorias, empresaId, client, escopo);

            try {
                const atualizado = await produtosRepository.definirSkuSeNulo(id, resultadoSku.sku, empresaId, client);
                if (atualizado) {
                    produtoAtualizado = atualizado;
                    await historicoSkuRepository.registrar({
                        empresa_id: empresaId,
                        produto_id: id,
                        sku: resultadoSku.sku,
                        configuracao_id: resultadoSku.configuracao.id,
                        usuario_id: usuarioId,
                        acao: 'gerado',
                        motivo: 'SKU gerado automaticamente pela categorização do produto'
                    }, client);
                }
            } catch (error) {
                if (error.code === '23505') {
                    throw new AppError('Erro ao gerar SKU, tente novamente', 409);
                }
                throw error;
            }
        }

        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }

    const categoriasVinculadas = await produtosRepository.buscarCategoriasDoProduto(id, empresaId);

    return { ...comMargem(produtoAtualizado), categorias: categoriasVinculadas };
}

async function giro(empresaId) {
    return produtosRepository.getGiro(empresaId);
}

async function parados(empresaId) {
    return produtosRepository.getParados(empresaId);
}

async function pricingProfissional(empresaId) {
    return produtosRepository.getPricingProfissional(empresaId);
}

async function lucroPorProduto(empresaId) {
    return produtosRepository.getLucroPorProduto(empresaId);
}

async function alertaPrejuizo(empresaId) {
    return produtosRepository.getAlertaPrejuizo(empresaId);
}

async function maisVendidos(empresaId) {
    return produtosRepository.getMaisVendidos(empresaId);
}

async function curvaABC(empresaId) {
    return produtosRepository.getCurvaABC(empresaId);
}

async function reposicao(empresaId) {
    return produtosRepository.getReposicao(empresaId);
}

async function sugestaoPreco(empresaId) {
    return produtosRepository.getSugestaoPreco(empresaId);
}

async function inteligencia(empresaId) {
    return produtosRepository.getInteligencia(empresaId);
}

async function acoes(empresaId) {
    return produtosRepository.getAcoes(empresaId);
}

async function dashboard(empresaId) {
    return produtosRepository.getDashboard(empresaId);
}

module.exports = {
    listar,
    buscarPorId,
    criar,
    atualizar,
    remover,
    ajustarPreco,
    categorizar,
    giro,
    parados,
    pricingProfissional,
    lucroPorProduto,
    alertaPrejuizo,
    maisVendidos,
    curvaABC,
    reposicao,
    sugestaoPreco,
    inteligencia,
    acoes,
    dashboard
};
