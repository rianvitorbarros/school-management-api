const Invoice = require('../api/models/invoice.model');

/**
 * Cria o indice "uma cobranca ativa por aluno, competencia e tipo". So vale
 * para faturas com competencia gravada; as antigas nao sao alteradas.
 */
async function ensureInvoiceIndexes() {
  try {
    await Invoice.collection.createIndex(...Invoice.ACTIVE_COMPETENCE_INDEX);
  } catch (error) {
    console.error('[Financeiro] não foi possível criar o índice de competência das faturas:', error.message);
  }
}

module.exports = { ensureInvoiceIndexes };
