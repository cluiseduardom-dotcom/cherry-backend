const AppError = require('../errors/AppError');
const repo = require('../repositories/consignacaoVinculosRepository');
const { PADROES } = require('../constants/consignacao');
const { gerarCodigo, normalizarCodigo, hashCodigo } = require('../utils/conviteConsignacao');

// Vínculo de consignação (fatia 1). Quem vê o quê é decidido AQUI, pelo papel da empresa do JWT no vínculo:
//   consignante   vê o local consignado dela e o estado do convite;
//   consignataria vê só o nome da consignante e as condições combinadas.
// Nenhuma das pontas recebe ids, usuários ou qualquer outro dado da outra empresa.

const CONVITE_INVALIDO = 'Convite inválido ou expirado';

function papelDe(v, empresa_id) {
    return v.empresa_id === empresa_id ? 'consignante' : 'consignataria';
}

function condicoes(v) {
    return {
        comissao_pct: Number(v.comissao_pct),
        base_comissao: v.base_comissao,
        prazo_devolucao_dias: v.prazo_devolucao_dias,
        periodicidade_acerto: v.periodicidade_acerto,
        compartilha_preco_venda: v.compartilha_preco_venda
    };
}

function apresentar(v, empresa_id) {
    const papel = papelDe(v, empresa_id);
    const ehConsignante = papel === 'consignante';

    let encerradoPela = null;
    if (v.encerrado_por_empresa_id) encerradoPela = v.encerrado_por_empresa_id === v.empresa_id ? 'consignante' : 'consignataria';

    return {
        id: v.id,
        papel,
        status: v.status,
        empresa_parceira: { nome: ehConsignante ? (v.consignataria_nome ?? null) : v.consignante_nome },
        condicoes: condicoes(v),
        local: ehConsignante && v.local_id ? { id: v.local_id, nome: v.local_nome } : null,
        convite: ehConsignante && v.status === 'pendente'
            ? { expira_em: v.convite_expira_em, expirado: Boolean(v.convite_expirado) }
            : null,
        observacao: v.observacao,
        criado_em: v.criado_em,
        aceito_em: v.aceito_em,
        encerrado_em: v.encerrado_em,
        encerrado_pela: encerradoPela,
        motivo_encerramento: v.motivo_encerramento
    };
}

async function obter(id, usuario) {
    const v = await repo.obter(usuario.empresa_id, id);
    if (!v) throw new AppError('Vínculo não encontrado', 404);

    const eventos = (await repo.eventos(v.empresa_id, v.id)).map((e) => ({
        acao: e.acao,
        motivo: e.motivo,
        criado_em: e.criado_em,
        // Nome de quem agiu só para a própria empresa; da outra ponta aparece só o lado.
        por: e.executado_empresa_id === usuario.empresa_id ? e.executado_por_nome : null,
        lado: e.executado_empresa_id === v.empresa_id ? 'consignante' : 'consignataria'
    }));

    return { ...apresentar(v, usuario.empresa_id), eventos };
}

async function criar(dados, usuario) {
    const codigo = gerarCodigo();

    const id = await repo.criar({
        empresa_id: usuario.empresa_id,
        usuario_id: usuario.id,
        codigo_hash: hashCodigo(normalizarCodigo(codigo)),
        dados: {
            comissao_pct: dados.comissao_pct,
            prazo_devolucao_dias: dados.prazo_devolucao_dias ?? PADROES.PRAZO_DEVOLUCAO_DIAS,
            periodicidade_acerto: dados.periodicidade_acerto ?? PADROES.PERIODICIDADE_ACERTO,
            compartilha_preco_venda: dados.compartilha_preco_venda ?? true,
            local_id: dados.local_id,
            observacao: dados.observacao
        }
    });

    // O código aparece só nesta resposta (e na renovação): o banco guarda apenas o hash.
    return { vinculo: await obter(id, usuario), codigo };
}

async function renovarConvite(id, usuario) {
    const codigo = gerarCodigo();
    await repo.renovarConvite({
        empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, codigo_hash: hashCodigo(normalizarCodigo(codigo))
    });
    return { vinculo: await obter(id, usuario), codigo };
}

async function cancelar(id, motivo, usuario) {
    await repo.cancelar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

async function encerrar(id, motivo, usuario) {
    await repo.encerrar({ empresa_id: usuario.empresa_id, id, usuario_id: usuario.id, motivo });
    return obter(id, usuario);
}

function hashDoCodigoDigitado(codigo) {
    const normalizado = normalizarCodigo(codigo);
    // Formato errado responde igual a código inexistente: não ensina nada a quem tenta adivinhar.
    if (!normalizado) throw new AppError(CONVITE_INVALIDO, 404);
    return hashCodigo(normalizado);
}

async function consultarConvite(codigo, usuario) {
    const convite = await repo.buscarConvite(hashDoCodigoDigitado(codigo));
    if (!convite) throw new AppError(CONVITE_INVALIDO, 404);
    if (convite.empresa_id === usuario.empresa_id) {
        throw new AppError('Uma empresa não pode aceitar o próprio convite de consignação', 409);
    }

    return {
        consignante: { nome: convite.consignante_nome },
        condicoes: condicoes(convite),
        observacao: convite.observacao,
        expira_em: convite.convite_expira_em
    };
}

async function aceitarConvite({ codigo, prazo_devolucao_dias }, usuario) {
    const id = await repo.aceitar({
        codigo_hash: hashDoCodigoDigitado(codigo),
        empresa_consignataria_id: usuario.empresa_id,
        usuario_id: usuario.id,
        prazo_devolucao_dias
    });
    return obter(id, usuario);
}

async function listar({ status, page, pageSize }, usuario) {
    const { items, total } = await repo.listar({
        empresa_id: usuario.empresa_id, status, limit: pageSize, offset: (page - 1) * pageSize
    });

    return {
        items: items.map((v) => apresentar(v, usuario.empresa_id)),
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
}

module.exports = { criar, obter, listar, renovarConvite, cancelar, encerrar, consultarConvite, aceitarConvite };
