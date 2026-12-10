'use strict';

const { empresaDoOperador } = require('../services/licitacaoViabilidadeService');

// Depois de requirePainel: põe em req.empresaLicitacao a empresa em nome da qual o operador analisa licitações.
// Vem do vínculo no servidor (plataforma_operador_empresas); nada do cliente é aceito. Sem vínculo: 403.
async function requireEmpresaLicitacao(req, res, next) {
    try {
        req.empresaLicitacao = await empresaDoOperador(req.operador.id);
        return next();
    } catch (erro) {
        return next(erro);
    }
}

module.exports = requireEmpresaLicitacao;
