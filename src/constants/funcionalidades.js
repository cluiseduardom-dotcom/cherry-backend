// Catálogo de funcionalidades que a GiroNex liga e desliga por plano e por empresa (ADR-007, revisado).
// Duas espécies:
//   recurso  funcionalidade que o ERP já tem e que passa a ser vendida por plano ou avulsa;
//   modulo   módulo novo; só liga quando `vendavel` for verdadeiro (módulo ainda não construído = "em breve").
// O núcleo do ERP (PDV, produtos, clientes, estoque central, compras, contas a pagar/receber, Pix e cartão)
// NÃO é funcionalidade: está sempre ativo.
// O catálogo continua fechado: só migration insere em `funcionalidades`, nenhuma rota de tenant escreve nela.
// O teste de migration garante que este arquivo e o seed da migration 089 coincidem.
const FUNCIONALIDADES = [
    { codigo: 'comissoes', tipo: 'recurso', nome: 'Comissões', vendavel: true },
    { codigo: 'maletas', tipo: 'recurso', nome: 'Maletas e múltiplos locais', vendavel: true },
    { codigo: 'bancos', tipo: 'recurso', nome: 'Bancos e conciliação', vendavel: true },
    { codigo: 'analise_financeira', tipo: 'recurso', nome: 'Análise financeira: ponto de equilíbrio e despesas fixas', vendavel: true },
    { codigo: 'fiscal', tipo: 'modulo', nome: 'Fiscal', vendavel: false },
    // Vendável desde a migration 121 (necessidade de material). Nenhum plano o inclui: a GiroNex liga avulso.
    { codigo: 'pcp', tipo: 'modulo', nome: 'PCP: ordem de produção, ordem de serviço e consumo', vendavel: true },
    // Vendável desde a migration 125 (grade de produtos). Nenhum plano o inclui: a GiroNex liga avulso.
    { codigo: 'grade', tipo: 'modulo', nome: 'Grade de produtos', vendavel: true },
    { codigo: 'fracionario', tipo: 'modulo', nome: 'Venda fracionada', vendavel: false },
    { codigo: 'rastreio_unidade', tipo: 'modulo', nome: 'Rastreio por unidade', vendavel: false },
    { codigo: 'multi_pdv', tipo: 'modulo', nome: 'Vários PDVs', vendavel: false },
    { codigo: 'servicos_agenda', tipo: 'modulo', nome: 'Serviços e agenda', vendavel: false },
    // Entrou na migration 095 (canal e-commerce). Nenhum plano a inclui; a GiroNex liga avulsa, por empresa.
    { codigo: 'loja_online', tipo: 'modulo', nome: 'Loja online (e-commerce)', vendavel: true },
    // Entrou na migration 109. Desde a migration 119 os três planos comerciais a incluem; a GiroNex ainda pode ligar avulsa.
    { codigo: 'fiado', tipo: 'modulo', nome: 'Fiado: dívidas de clientes e cobrança', vendavel: true },
    // Entrou na migration 117. Desde a migration 119 os três planos comerciais a incluem; a GiroNex ainda pode ligar avulsa.
    { codigo: 'importacao_lista', tipo: 'modulo', nome: 'Importação de lista: produtos, estoque inicial e clientes', vendavel: true },
    // Entrou na migration 126. Só o CADASTRO para emissão (NCM, origem, dados fiscais da empresa e prontidão); a emissão de nota
    // continua sendo o módulo `fiscal`, "em breve". Código separado para o site público não anunciar emissão que não existe.
    { codigo: 'fiscal_cadastro', tipo: 'modulo', nome: 'Fiscal: cadastro para emissão de nota (NCM, origem e dados da empresa)', vendavel: true },
    // Entrou na migration 127. Pedido de compra → recebimento com conferência → estoque e conta a pagar. Nenhum plano a inclui: a GiroNex liga avulso.
    { codigo: 'compras_avancado', tipo: 'modulo', nome: 'Compras avançado: pedido de compra e recebimento com conferência', vendavel: true },
    // Entrou na migration 133. Caixa por PDV (abertura, sangria, suprimento e fechamento com conferência). Opcional por empresa; nenhum plano a inclui.
    { codigo: 'caixa', tipo: 'modulo', nome: 'Caixa por PDV: abertura, sangria, suprimento e fechamento com conferência', vendavel: true },
    // Entrou na migration 139. Consignação entre duas empresas do VERTUMNO (consignante e consignatária); a GiroNex liga avulsa nas duas.
    { codigo: 'consignacao', tipo: 'modulo', nome: 'Consignação entre empresas: vínculo, remessa, vendas em tempo real e acerto', vendavel: true }
];

const CODIGOS_FUNCIONALIDADES = FUNCIONALIDADES.map((f) => f.codigo);

// Recursos que o plano Padrão e o Pro incluem, e que os planos legados (sem_mensalidade, com_mensalidade)
// também incluem para que nenhuma empresa existente perca acesso pela migration.
const RECURSOS = FUNCIONALIDADES.filter((f) => f.tipo === 'recurso').map((f) => f.codigo);

module.exports = { FUNCIONALIDADES, CODIGOS_FUNCIONALIDADES, RECURSOS };
