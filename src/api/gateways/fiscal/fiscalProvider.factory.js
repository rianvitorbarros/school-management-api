const { ApiError } = require('../../utils/apiError');
const SimulatedFiscalProvider = require('./simulated.provider');
const { NationalFiscalProvider } = require('./national/national.provider');

/**
 * Escolhe o emissor de NFS-e da escola.
 *
 * Contrato de um emissor:
 *   issue(payload)  -> { status: 'issued'|'processing'|'rejected', number?, verificationCode?,
 *                        externalId?, issuedAt?, xml?, pdfUrl?, rejection?: { code, message } }
 *   cancel(document, reason) -> { status: 'canceled'|'rejected', canceledAt?, rejection? }
 *
 * national: Emissor Nacional (Sefin Nacional). "homologation" usa a
 * Producao Restrita da Receita (notas sem valor fiscal).
 */
function createFiscalProvider(school) {
  const fiscal = school?.fiscalConfig || {};
  const environment = fiscal.environment || 'homologation';
  const provider = fiscal.provider || 'simulated';

  if (provider === 'simulated') {
    if (environment === 'production') {
      throw new ApiError({
        message: 'O emissor de testes não pode ser usado em produção. Escolha o emissor da prefeitura nas configurações.',
        code: 'FISCAL_SIMULATED_IN_PRODUCTION',
        status: 409,
      });
    }
    return new SimulatedFiscalProvider(school);
  }

  if (provider === 'national') return new NationalFiscalProvider(school);

  throw new ApiError({
    message: 'A integração com este emissor ainda não está disponível. Use o ambiente de testes por enquanto.',
    code: 'FISCAL_PROVIDER_NOT_AVAILABLE',
    status: 501,
    meta: { provider },
  });
}

module.exports = { createFiscalProvider };
