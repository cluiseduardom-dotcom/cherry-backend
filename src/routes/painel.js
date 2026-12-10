const express = require('express');
const router = express.Router();
const painel = require('../controllers/painelController');
const plataforma = require('../controllers/plataformaController');
const comercial = require('../controllers/plataformaComercialController');
const identidade = require('../controllers/plataformaIdentidadeController');
const funcionalidades = require('../controllers/funcionalidadesPainelController');
const limiteUsuarios = require('../controllers/limiteUsuariosPainelController');
const cobrancaEmpresa = require('../controllers/cobrancaEmpresaPainelController');
const cobrancaTaxa = require('../controllers/cobrancaTaxaPainelController');
const bloqueioPix = require('../controllers/bloqueioPixPainelController');
const radar = require('../controllers/radarPainelController');
const licitacao = require('../controllers/licitacaoPainelController');
const requireEmpresaLicitacao = require('../middlewares/requireEmpresaLicitacao');
const uploadComprovanteTaxa = require('../middlewares/uploadComprovanteTaxa');
const requirePainel = require('../middlewares/requirePainel');
const registrar = require('../middlewares/registrarEventoPainel');
const { criarLoginRateLimiter, criarLimiterPorIp } = require('../middlewares/loginRateLimiter');

// Painel GiroNex: operadores da plataforma, com sessão e segredos próprios (nunca o login das lojas).
// As ações de plataforma reaproveitam os mesmos controllers/serviços de /plataforma; aqui muda só quem
// pode chamar (req.operador) e quem assina (req.responsavelPlataforma), e cada mudança vai para a trilha.

const emTeste = process.env.NODE_ENV === 'test';
const limiteLogin = [
    criarLimiterPorIp({ limit: emTeste ? 1000 : 20 }),
    criarLoginRateLimiter({ limit: emTeste ? 1000 : 5 })
];

router.post('/auth/login', limiteLogin, painel.login);
router.post('/auth/2fa/iniciar', limiteLogin, painel.iniciar2fa);
router.post('/auth/2fa/confirmar', limiteLogin, painel.confirmar2fa);
router.get('/auth/me', requirePainel({ permitirTemporaria: true }), painel.me);
router.post('/auth/renovar', requirePainel({ permitirTemporaria: true }), painel.renovar);
router.post('/auth/senha', requirePainel({ permitirTemporaria: true }), painel.trocarSenha);

const op = requirePainel();

router.get('/radar/oportunidades', op, radar.oportunidades);
// Até 1000 editais (~0,7 MB): parser próprio, aplicado só depois da autenticação (o global é ignorado
// para esta rota em app.js).
router.post('/radar/oportunidades/pontuar', op, express.json({ limit: '1mb' }), radar.pontuar);

// Análise de viabilidade de licitações: empresa do vínculo do operador (servidor), nunca do cliente.
const lic = [op, requireEmpresaLicitacao];
// Importação traz até 2000 itens do PNCP: parser próprio, só depois da autenticação (o global é ignorado em app.js).
router.post('/licitacoes/importar', lic, express.json({ limit: '2mb' }), licitacao.importar);
router.get('/licitacoes/analises', lic, licitacao.listar);
router.get('/licitacoes/analises/:id', lic, licitacao.detalhe);
router.patch('/licitacoes/analises/:id', lic, licitacao.atualizar);
router.post('/licitacoes/analises/:id/previa', lic, licitacao.previa);
router.post('/licitacoes/analises/:id/itens/:itemId/cotacoes', lic, licitacao.registrarCotacao);
router.put('/licitacoes/analises/:id/itens/:itemId/cotacao', lic, licitacao.escolherCotacao);
router.post('/licitacoes/analises/:id/simulacoes', lic, licitacao.simular);
router.post('/licitacoes/analises/:id/finalizar', lic, licitacao.finalizar);
router.post('/licitacoes/analises/:id/cancelar', lic, licitacao.cancelar);
router.post('/licitacoes/analises/:id/duplicar', lic, licitacao.duplicar);
router.get('/licitacoes/analises/:id/verificar', lic, licitacao.verificar);
router.put('/licitacoes/analises/:id/disputa', lic, licitacao.registrarDisputa);
router.get('/licitacoes/fornecedores', lic, licitacao.listarFornecedores);
router.post('/licitacoes/fornecedores', lic, licitacao.criarFornecedor);
router.get('/licitacoes/fornecedores/:id/cotacoes', lic, licitacao.cotacoesDoFornecedor);

router.get('/taxas', op, plataforma.taxasPorEmpresa);
// Taxas a receber: fechamento do período e lançamentos (pagamento, perdão, ajuste). A trilha é gravada
// pelo repository, na mesma transação, com o detalhe (sem registrar()).
router.get('/taxas/cobranca', op, cobrancaTaxa.resumo);
router.get('/taxas/vendas', op, cobrancaTaxa.vendas);
router.get('/taxas/ciclo', op, cobrancaTaxa.ciclo);
router.get('/taxas/instrucoes-pagamento', op, cobrancaTaxa.instrucoesPagamento);
router.post('/taxas/periodos/fechar', op, cobrancaTaxa.fechar);
router.get('/taxas/periodos/:id', op, cobrancaTaxa.detalhe);
router.post('/taxas/periodos/:id/comprovantes', op, uploadComprovanteTaxa, cobrancaTaxa.enviarComprovante);
router.post('/taxas/periodos/:id/pagamentos', op, cobrancaTaxa.pagamento);
router.get('/taxas/lancamentos/:id/comprovante', op, cobrancaTaxa.baixarComprovante);
router.post('/taxas/periodos/:id/perdoes', op, cobrancaTaxa.perdao);
router.post('/empresas/:id/taxas/ajustes', op, cobrancaTaxa.ajuste);
// Pix manual (T7): o operador sinaliza e bloqueia o lançamento de Pix manual da loja, ou libera, sempre com justificativa.
// A trilha é gravada pelo repository, na mesma transação, com o detalhe (sem registrar()).
router.post('/empresas/:id/pix-manual/bloquear', op, bloqueioPix.bloquear);
router.post('/empresas/:id/pix-manual/liberar', op, bloqueioPix.liberar);
router.get('/planos', op, comercial.listarPlanos);
router.get('/empresas/comercial', op, comercial.listarEmpresas);
router.get('/empresas/identidade', op, identidade.listar);
router.get('/empresas/:id/comercial/historico', op, comercial.historico);
router.get('/empresas/:id/identidade/historico', op, identidade.historico);
router.post('/empresas', op, painel.criarEmpresa);
router.post('/empresas/:id/plano', op, registrar('plano_trocado'), comercial.trocarPlano);
router.post('/empresas/:id/condicao', op, registrar('condicao_definida'), comercial.definirCondicao);
router.post('/empresas/:id/condicao/encerrar', op, registrar('condicao_encerrada'), comercial.encerrarCondicao);
router.patch('/empresas/:id/identidade', op, registrar('identidade_alterada'), identidade.atualizar);
// Funcionalidades: catálogo + o que cada plano inclui (só leitura; muda por migration) e ligações por empresa.
// A trilha destas mudanças é gravada pelo repository, na mesma transação, com o detalhe (sem registrar()).
router.get('/funcionalidades', op, funcionalidades.catalogo);
router.get('/empresas/:id/funcionalidades', op, funcionalidades.listarDaEmpresa);
router.put('/empresas/:id/funcionalidades/:codigo', op, funcionalidades.definir);
router.delete('/empresas/:id/funcionalidades/:codigo', op, funcionalidades.remover);
router.get('/empresas/:id/limite-usuarios', op, limiteUsuarios.obter);
router.put('/empresas/:id/limite-usuarios', op, limiteUsuarios.definir);
router.delete('/empresas/:id/limite-usuarios', op, limiteUsuarios.remover);
router.get('/empresas/:id/cobranca', op, cobrancaEmpresa.obter);
router.post('/empresas/:id/cobranca/teste', op, cobrancaEmpresa.iniciarTeste);
router.post('/empresas/:id/cobranca/pagamento', op, cobrancaEmpresa.registrarPagamento);
router.post('/empresas/:id/cobranca/isencao', op, cobrancaEmpresa.definirIsencao);
router.post('/empresas/:id/cobranca/isencao/remover', op, cobrancaEmpresa.removerIsencao);
router.post('/empresas/:id/desligar', op, cobrancaEmpresa.desligar);
router.post('/empresas/:id/religar', op, cobrancaEmpresa.religar);
router.get('/eventos', op, painel.eventos);

module.exports = router;
