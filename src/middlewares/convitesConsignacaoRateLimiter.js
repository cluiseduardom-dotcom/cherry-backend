const rateLimit = require('express-rate-limit');
const { LIMITES } = require('../constants/consignacao');

const WINDOW_MS = 60 * 60 * 1000;
const LIMITE_TESTE = 1000;

// Consultar e aceitar convite recebem um código digitado: a cota é POR EMPRESA (todas as tentativas, certas ou
// erradas), contra força bruta do código. Deve ficar DEPOIS do authMiddleware.
module.exports = rateLimit({
    windowMs: WINDOW_MS,
    limit: process.env.NODE_ENV === 'test' ? LIMITE_TESTE : LIMITES.CONVITE_TENTATIVAS_POR_HORA,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `consignacao-convite|${req.usuario ? req.usuario.empresa_id : 'anonimo'}`,
    handler: (req, res) => {
        res.status(429).json({ success: false, message: 'Muitas tentativas de convite em pouco tempo. Tente novamente mais tarde.' });
    }
});
