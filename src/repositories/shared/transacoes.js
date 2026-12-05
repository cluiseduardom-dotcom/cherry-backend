const db = require('../../config/db');
const AppError = require('../../errors/AppError');

// Lock de linha (FOR UPDATE) dentro de uma transação, escondendo a cerimônia
// de BEGIN/COMMIT/ROLLBACK/release atrás de uma callback: quem chama recebe a
// linha travada (ou null, se não existir) e o client já dentro da transação,
// e decide o que fazer com isso — checar status, rodar efeitos colaterais,
// escrever, ou devolver algo sem escrever nada (no-op). Se a callback lança,
// roda ROLLBACK; se resolve (mesmo devolvendo null), roda COMMIT.
//
// opcoes.modo: 'UPDATE' (padrão) ou 'NO KEY UPDATE'. O segundo ainda serializa quem trava a mesma linha, mas não
// bloqueia quem só insere uma linha filha com FK para ela (KEY SHARE). Use quando a linha é só "porteira" de um fluxo
// que depois trava outras tabelas: com FOR UPDATE, um INSERT filho concorrente que já segura o outro lock gera deadlock.
//
// clienteExterno permite participar da transação de quem chama (mesmo
// espírito de estoqueRepository.criarMovimentacao e
// contasReceberRepository.criar): quando informado, pula
// BEGIN/COMMIT/ROLLBACK/release — quem abriu a transação é quem fecha.
const MODOS_LOCK = { 'UPDATE': 'FOR UPDATE', 'NO KEY UPDATE': 'FOR NO KEY UPDATE' };

async function executarComLock(tabela, { coluna, valor }, empresa_id, clienteExterno, callback, opcoes = {}) {
    const clausulaLock = MODOS_LOCK[opcoes.modo || 'UPDATE'];
    if (!clausulaLock) throw new Error(`Modo de lock inválido: ${opcoes.modo}`);
    const client = clienteExterno || await db.connect();
    const gerenciaTransacao = !clienteExterno;

    try {
        if (gerenciaTransacao) await client.query('BEGIN');

        const { rows } = await client.query(
            `SELECT * FROM ${tabela} WHERE ${coluna} = $1 AND empresa_id = $2 ${clausulaLock}`,
            [valor, empresa_id]
        );

        const linha = rows.length ? rows[0] : null;
        const resultado = await callback(linha, client);

        if (gerenciaTransacao) await client.query('COMMIT');

        return resultado;

    } catch (error) {
        if (gerenciaTransacao) await client.query('ROLLBACK');
        throw error;
    } finally {
        if (gerenciaTransacao) client.release();
    }
}

// Porteira de fluxo: trava a linha em FOR NO KEY UPDATE (ver opcoes.modo acima). Sem cliente externo: abre e fecha a
// própria transação.
function executarComLockPorteira(tabela, chave, empresa_id, callback) {
    return executarComLock(tabela, chave, empresa_id, null, callback, { modo: 'NO KEY UPDATE' });
}

// Wrapper fino sobre executarComLock pro caso uniforme: existe só se `id`
// bater com `statusEsperado`, senão lança 404/409; escreve `sets` (SQL fixo,
// sem placeholders — quem chama monta a string) e devolve a linha atualizada.
// Casos com ramificação irregular (no-op silencioso, efeitos colaterais entre
// o lock e a escrita) não passam por aqui — chamam executarComLock direto.
async function transicionarStatus(tabela, id, empresa_id, { statusEsperado, mensagemNaoEncontrado, mensagemStatusInvalido, sets }, clienteExterno) {
    return executarComLock(tabela, { coluna: 'id', valor: id }, empresa_id, clienteExterno, async (linha, client) => {
        if (!linha) {
            throw new AppError(mensagemNaoEncontrado, 404);
        }

        if (linha.status !== statusEsperado) {
            throw new AppError(mensagemStatusInvalido, 409);
        }

        const { rows } = await client.query(
            `UPDATE ${tabela} SET ${sets}, atualizado_em = NOW() WHERE id = $1 RETURNING *`,
            [id]
        );

        return rows[0];
    });
}

module.exports = {
    executarComLockPorteira,
    executarComLock,
    transicionarStatus
};
