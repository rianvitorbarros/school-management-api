const FiscalDocument = require('../api/models/fiscalDocument.model');

/**
 * Ajusta o indice "uma nota ativa por cobranca" para ignorar notas sem
 * cobranca (meses avulsos, pagos antes do sistema) e cria o indice dos meses
 * avulsos. Nenhum registro e alterado.
 */
async function ensureFiscalDocumentIndexes() {
  try {
    const indexes = await FiscalDocument.collection.indexes();
    const current = indexes.find((index) => index.name === 'one_active_fiscal_document_per_invoice');
    if (current && !current.partialFilterExpression?.['invoices.0']) {
      await FiscalDocument.collection.dropIndex('one_active_fiscal_document_per_invoice');
      console.log('[Fiscal] índice de nota por cobrança recriado para aceitar meses avulsos.');
    }
    await FiscalDocument.createIndexes();
  } catch (error) {
    // Colecao ainda inexistente ou sem permissao: o mongoose cria os indices depois.
    console.warn('[Fiscal] não foi possível ajustar os índices de notas:', error.message);
  }
}

module.exports = { ensureFiscalDocumentIndexes };
