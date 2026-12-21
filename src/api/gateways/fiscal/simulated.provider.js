const crypto = require('crypto');

const School = require('../../models/school.model');

/**
 * Emissor de testes interno. Nao fala com a prefeitura: gera um numero
 * "SIM-000001" so para a escola validar o fluxo, o texto e os valores.
 * Nunca e usado no ambiente de producao (ver fiscalProvider.factory.js).
 */
class SimulatedFiscalProvider {
  constructor(school) {
    this.school = school;
    this.name = 'simulated';
  }

  async issue(payload) {
    const updated = await School.findByIdAndUpdate(
      this.school._id,
      { $inc: { 'fiscalConfig.numbering.simulatedLast': 1 } },
      { new: true, projection: { 'fiscalConfig.numbering.simulatedLast': 1 } }
    ).lean();
    const sequence = updated?.fiscalConfig?.numbering?.simulatedLast || 1;
    const number = `SIM-${String(sequence).padStart(6, '0')}`;
    const issuedAt = new Date();

    return {
      status: 'issued',
      externalId: `simulated-${crypto.randomUUID()}`,
      number,
      verificationCode: crypto.randomBytes(4).toString('hex').toUpperCase(),
      issuedAt,
      xml: this.buildXml({ ...payload, number, issuedAt }),
    };
  }

  async cancel() {
    return { status: 'canceled', canceledAt: new Date() };
  }

  buildXml(payload) {
    const esc = (value) => String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<NFSeSimulada aviso="Documento de teste sem valor fiscal">',
      `  <Numero>${esc(payload.number)}</Numero>`,
      `  <Serie>${esc(payload.series)}</Serie>`,
      `  <Emissao>${esc(payload.issuedAt.toISOString())}</Emissao>`,
      `  <Competencia>${esc(payload.competence)}</Competencia>`,
      `  <Prestador cnpj="${esc(payload.issuer?.cnpj)}">${esc(payload.issuer?.legalName)}</Prestador>`,
      `  <Tomador cpf="${esc(payload.taker?.cpf)}">${esc(payload.taker?.name)}</Tomador>`,
      `  <Servico item="${esc(payload.service?.serviceListItem)}">${esc(payload.description)}</Servico>`,
      `  <ValorCentavos>${esc(payload.amountCents)}</ValorCentavos>`,
      '</NFSeSimulada>',
    ].join('\n');
  }
}

module.exports = SimulatedFiscalProvider;
