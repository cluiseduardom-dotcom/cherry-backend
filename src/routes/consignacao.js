const express = require('express');
const router = express.Router();
const controller = require('../controllers/consignacaoController');
const limiteConvite = require('../middlewares/convitesConsignacaoRateLimiter');

// Montado em app.js com authMiddleware, requireAdmin e exigirFuncionalidade('consignacao'): o vínculo é um
// contrato entre empresas, só o administrador de cada uma o cria, aceita, cancela ou encerra.
// Quem é consignante ou consignatária em cada vínculo é decidido no service, pela empresa do JWT.

router.post('/vinculos', controller.criar);
router.get('/vinculos', controller.listar);
router.get('/vinculos/:id', controller.obter);
router.post('/vinculos/:id/convite', controller.renovarConvite);
router.post('/vinculos/:id/cancelar', controller.cancelar);
router.post('/vinculos/:id/encerrar', controller.encerrar);

// Remessa: a consignante cria e cancela; a consignatária aceita ou recusa (o service confere a ponta).
router.post('/vinculos/:id/remessas', controller.criarRemessa);
router.get('/remessas', controller.listarRemessas);
router.get('/remessas/:id', controller.obterRemessa);
router.post('/remessas/:id/aceitar', controller.aceitarRemessa);
router.post('/remessas/:id/recusar', controller.recusarRemessa);
router.post('/remessas/:id/cancelar', controller.cancelarRemessa);

// Vendas, estornos e perdas em tempo real (as duas pontas) e o resumo do vínculo.
router.get('/eventos', controller.listarEventos);
router.get('/vinculos/:id/resumo', controller.resumoVinculo);

// Acerto do período: a consignante fecha, cancela e registra o recebimento; a consignatária confirma ou contesta.
router.post('/vinculos/:id/acertos', controller.fecharAcerto);
router.get('/acertos', controller.listarAcertos);
router.get('/acertos/:id', controller.obterAcerto);
router.post('/acertos/:id/confirmar', controller.confirmarAcerto);
router.post('/acertos/:id/contestar', controller.contestarAcerto);
router.post('/acertos/:id/cancelar', controller.cancelarAcerto);
router.post('/acertos/:id/receber', controller.receberAcerto);

// Devolução de peças não vendidas: a consignatária cria e cancela; a consignante recebe ou recusa.
router.get('/vinculos/:id/pecas', controller.pecasParaDevolver);
router.post('/vinculos/:id/devolucoes', controller.criarDevolucao);
router.get('/devolucoes', controller.listarDevolucoes);
router.get('/devolucoes/:id', controller.obterDevolucao);
router.post('/devolucoes/:id/receber', controller.receberDevolucao);
router.post('/devolucoes/:id/recusar', controller.recusarDevolucao);
router.post('/devolucoes/:id/cancelar', controller.cancelarDevolucao);

router.post('/convites/consultar', limiteConvite, controller.consultarConvite);
router.post('/convites/aceitar', limiteConvite, controller.aceitarConvite);

module.exports = router;
