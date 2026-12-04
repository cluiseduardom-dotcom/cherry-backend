const { z } = require('zod');

const dataISO = (mensagem) => z.iso.date({ error: mensagem });

// Origens que contam como "entrada" de mercadoria (movimentacoes_estoque.origem, migration 080). Transferência entre locais e
// movimentações antigas sem origem não entram: não são mercadoria que chegou.
// 'consignacao': peças recebidas por remessa de consignação (migration 141), na consignatária.
const ORIGENS_ENTRADA = Object.freeze(['compra', 'recebimento', 'estoque_inicial', 'recebimento_sem_compra', 'consignacao']);

const listarEntradasSchema = z.object({
    data_de: dataISO('Data inicial inválida').optional(),
    data_ate: dataISO('Data final inválida').optional(),
    origem: z.enum(ORIGENS_ENTRADA, { error: 'Origem da entrada inválida' }).optional(),
    fornecedor_id: z.coerce.number({ error: 'Fornecedor inválido' }).int().positive('Fornecedor inválido').optional()
}).refine((data) => !data.data_de || !data.data_ate || data.data_de <= data.data_ate, {
    message: 'Data inicial não pode ser depois da data final',
    path: ['data_ate']
});

module.exports = { listarEntradasSchema, ORIGENS_ENTRADA };
