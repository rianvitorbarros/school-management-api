const ReEnrollmentRequest = require('../api/models/reEnrollmentRequest.model');

/** Garante um unico pedido de rematricula ativo por aluno e ano letivo. */
async function ensureReEnrollmentIndexes() {
  try {
    await ReEnrollmentRequest.collection.createIndex(...ReEnrollmentRequest.ACTIVE_REQUEST_INDEX);
  } catch (error) {
    console.error('[Rematrícula] não foi possível criar o índice de pedido ativo por aluno:', error.message);
  }
}

module.exports = { ensureReEnrollmentIndexes };
