const { loadA1 } = require('../gateways/fiscal/national/certificate');
const { NationalFiscalProvider } = require('../gateways/fiscal/national/national.provider');
const { schoolCityCode } = require('../gateways/fiscal/national/ibge');

const School = require('../models/school.model');
const { ApiError } = require('../utils/apiError');
const secretBox = require('../utils/secretBox.util');
const {
  DEFAULT_DESCRIPTION_TEMPLATE,
  LEGACY_DESCRIPTION_TEMPLATE,
  buildReadiness,
  digitsOnly,
} = require('../utils/fiscalInvoice.util');

const SCHOOL_FIELDS = 'name legalName cnpj municipalRegistration address fiscalConfig';

const ALLOWED_CATEGORIES = ['tuition', 'enrollment', 'negotiation', 'material', 'uniform', 'event', 'other'];

function notFound() {
  return new ApiError({ message: 'Escola não encontrada.', code: 'SCHOOL_NOT_FOUND', status: 404 });
}

function invalid(message, field) {
  return new ApiError({ message, code: 'FISCAL_CONFIG_INVALID', status: 400, details: [{ field, message }] });
}

/** Configuracao sem segredos, com o checklist da tela. */
function presentConfig(school) {
  const fiscal = school.fiscalConfig || {};
  const certificate = fiscal.certificate || {};
  return {
    schoolId: String(school._id),
    issuer: {
      legalName: school.legalName || null,
      cnpj: school.cnpj || null,
      municipalRegistration: school.municipalRegistration || null,
      address: school.address || null,
      ibgeCityCode: schoolCityCode(school) || null,
      ibgeCityCodeDerived: Boolean(schoolCityCode(school)) && schoolCityCode(school) !== fiscal.issuer?.ibgeCityCode,
      addressComplement: fiscal.issuer?.addressComplement || null,
    },
    environment: fiscal.environment || 'homologation',
    provider: fiscal.provider || 'simulated',
    taxation: {
      taxRegime: fiscal.taxation?.taxRegime || null,
      serviceListItem: fiscal.taxation?.serviceListItem || null,
      nationalTaxCode: fiscal.taxation?.nationalTaxCode || null,
      municipalTaxCode: fiscal.taxation?.municipalTaxCode || null,
      nbsCode: fiscal.taxation?.nbsCode || null,
      cnae: fiscal.taxation?.cnae || null,
      issRate: Number.isFinite(fiscal.taxation?.issRate) ? fiscal.taxation.issRate : null,
      issWithheld: Boolean(fiscal.taxation?.issWithheld),
      simplesTotalPercent: Number.isFinite(fiscal.taxation?.simplesTotalPercent) ? fiscal.taxation.simplesTotalPercent : null,
    },
    rules: {
      grouping: fiscal.rules?.grouping || 'per_invoice',
      billableCategories: fiscal.rules?.billableCategories?.length
        ? fiscal.rules.billableCategories
        : ['tuition', 'enrollment', 'negotiation', 'other'],
      includeLateFees: fiscal.rules?.includeLateFees !== false,
      showDiscounts: fiscal.rules?.showDiscounts !== false,
    },
    descriptionTemplate: !fiscal.descriptionTemplate || fiscal.descriptionTemplate === LEGACY_DESCRIPTION_TEMPLATE
      ? DEFAULT_DESCRIPTION_TEMPLATE
      : fiscal.descriptionTemplate,
    numbering: {
      series: fiscal.numbering?.series || '1',
      nextNumber: fiscal.numbering?.nextNumber || null,
    },
    certificate: certificate.validUntil
      ? {
        subject: certificate.subject || null,
        taxId: certificate.taxId || null,
        validFrom: certificate.validFrom || null,
        validUntil: certificate.validUntil,
        uploadedAt: certificate.uploadedAt || null,
        matchesSchoolCnpj: !certificate.taxId || digitsOnly(certificate.taxId) === digitsOnly(school.cnpj),
      }
      : null,
    updatedAt: fiscal.updatedAt || null,
    readiness: buildReadiness(school),
  };
}

async function loadSchool(schoolId) {
  const school = await School.findById(schoolId).select(SCHOOL_FIELDS).lean();
  if (!school) throw notFound();
  return school;
}

async function getConfig(schoolId) {
  return presentConfig(await loadSchool(schoolId));
}

function pickString(value, field, maxLength = 200) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > maxLength) throw invalid(`Campo ${field} invalido.`, field);
  return value.trim();
}

/** Atualizacao parcial: so os campos enviados mudam. */
function buildUpdate(payload = {}) {
  const set = {};
  const put = (path, value) => { if (value !== undefined) set[`fiscalConfig.${path}`] = value; };

  if (payload.environment !== undefined) {
    if (!['homologation', 'production'].includes(payload.environment)) throw invalid('Ambiente inválido.', 'environment');
    put('environment', payload.environment);
  }
  if (payload.provider !== undefined) {
    if (!['simulated', 'national', 'municipal'].includes(payload.provider)) throw invalid('Emissor inválido.', 'provider');
    put('provider', payload.provider);
  }

  const issuer = payload.issuer || {};
  const ibge = pickString(issuer.ibgeCityCode, 'issuer.ibgeCityCode', 7);
  if (ibge && !/^\d{7}$/.test(ibge)) throw invalid('Código IBGE deve ter 7 dígitos.', 'issuer.ibgeCityCode');
  put('issuer.ibgeCityCode', ibge);
  put('issuer.addressComplement', pickString(issuer.addressComplement, 'issuer.addressComplement', 120));

  const taxation = payload.taxation || {};
  if (taxation.taxRegime !== undefined) {
    if (![null, 'simples_nacional', 'mei', 'lucro_presumido', 'lucro_real'].includes(taxation.taxRegime)) {
      throw invalid('Regime tributário inválido.', 'taxation.taxRegime');
    }
    put('taxation.taxRegime', taxation.taxRegime);
  }
  put('taxation.serviceListItem', pickString(taxation.serviceListItem, 'taxation.serviceListItem', 10));
  const nationalTaxCode = pickString(taxation.nationalTaxCode, 'taxation.nationalTaxCode', 20);
  if (nationalTaxCode && !/^\d{6}$/.test(nationalTaxCode.replace(/\D/g, ''))) {
    throw invalid('Código de tributação nacional deve ter 6 dígitos (ex.: 080101).', 'taxation.nationalTaxCode');
  }
  put('taxation.nationalTaxCode', nationalTaxCode && nationalTaxCode.replace(/\D/g, ''));
  put('taxation.municipalTaxCode', pickString(taxation.municipalTaxCode, 'taxation.municipalTaxCode', 20));
  const nbsCode = pickString(taxation.nbsCode, 'taxation.nbsCode', 12);
  if (nbsCode && !/^\d{9}$/.test(nbsCode.replace(/\D/g, ''))) {
    throw invalid('Código NBS deve ter 9 dígitos.', 'taxation.nbsCode');
  }
  put('taxation.nbsCode', nbsCode && nbsCode.replace(/\D/g, ''));
  put('taxation.cnae', pickString(taxation.cnae, 'taxation.cnae', 12));
  if (taxation.issRate !== undefined) {
    if (taxation.issRate === null) put('taxation.issRate', null);
    else {
      const rate = Number(taxation.issRate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 5) throw invalid('Alíquota de ISS deve estar entre 0 e 5%.', 'taxation.issRate');
      put('taxation.issRate', rate);
    }
  }
  if (taxation.issWithheld !== undefined) put('taxation.issWithheld', Boolean(taxation.issWithheld));
  if (taxation.simplesTotalPercent !== undefined) {
    if (taxation.simplesTotalPercent === null || taxation.simplesTotalPercent === '') put('taxation.simplesTotalPercent', null);
    else {
      const percent = Number(String(taxation.simplesTotalPercent).replace(',', '.'));
      if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) {
        throw invalid('Alíquota do Simples Nacional deve ser maior que 0 e menor que 100%.', 'taxation.simplesTotalPercent');
      }
      put('taxation.simplesTotalPercent', Math.round(percent * 100) / 100);
    }
  }

  const rules = payload.rules || {};
  if (rules.grouping !== undefined) {
    if (!['per_invoice', 'per_request'].includes(rules.grouping)) throw invalid('Agrupamento inválido.', 'rules.grouping');
    put('rules.grouping', rules.grouping);
  }
  if (rules.billableCategories !== undefined) {
    const list = Array.isArray(rules.billableCategories) ? [...new Set(rules.billableCategories)] : null;
    if (!list || list.some((item) => !ALLOWED_CATEGORIES.includes(item))) {
      throw invalid('Categorias de cobrança inválidas.', 'rules.billableCategories');
    }
    put('rules.billableCategories', list);
  }
  if (rules.includeLateFees !== undefined) put('rules.includeLateFees', Boolean(rules.includeLateFees));
  if (rules.showDiscounts !== undefined) put('rules.showDiscounts', Boolean(rules.showDiscounts));

  put('descriptionTemplate', pickString(payload.descriptionTemplate, 'descriptionTemplate', 1000));

  const numbering = payload.numbering || {};
  put('numbering.series', pickString(numbering.series, 'numbering.series', 5));
  if (numbering.nextNumber !== undefined) {
    if (numbering.nextNumber === null) put('numbering.nextNumber', null);
    else {
      const next = Number(numbering.nextNumber);
      if (!Number.isInteger(next) || next < 1) throw invalid('Próximo número deve ser um inteiro positivo.', 'numbering.nextNumber');
      put('numbering.nextNumber', next);
    }
  }
  return set;
}

async function updateConfig(schoolId, payload, actorId) {
  const set = buildUpdate(payload);
  const school = await loadSchool(schoolId);

  const nextEnvironment = set['fiscalConfig.environment'] || school.fiscalConfig?.environment || 'homologation';
  if (nextEnvironment === 'production') {
    const merged = { ...school, fiscalConfig: mergeDotted(school.fiscalConfig || {}, set) };
    const readiness = buildReadiness(merged);
    if (!readiness.canIssueProduction) {
      throw new ApiError({
        message: 'Ainda faltam itens para emitir notas com valor fiscal. Continue no ambiente de testes.',
        code: 'FISCAL_NOT_READY_FOR_PRODUCTION',
        status: 409,
        blockingReasons: readiness.items.filter((item) => !item.done).map((item) => item.label),
      });
    }
  }

  set['fiscalConfig.updatedAt'] = new Date();
  set['fiscalConfig.updatedBy'] = actorId;
  const updated = await School.findByIdAndUpdate(schoolId, { $set: set }, { new: true, runValidators: true })
    .select(SCHOOL_FIELDS)
    .lean();
  if (!updated) throw notFound();
  return presentConfig(updated);
}

function mergeDotted(base, set) {
  const clone = JSON.parse(JSON.stringify(base));
  Object.entries(set).forEach(([path, value]) => {
    const keys = path.replace(/^fiscalConfig\./, '').split('.');
    let node = clone;
    keys.slice(0, -1).forEach((key) => { node[key] = node[key] || {}; node = node[key]; });
    node[keys[keys.length - 1]] = value;
  });
  return clone;
}

/** Le o PFX (e-CNPJ A1) e devolve os dados do certificado. */
function inspectPfx(pfxBase64, password) {
  let certificate;
  try {
    certificate = loadA1(pfxBase64, password);
  } catch (error) {
    const noKey = /chave privada/.test(error.message);
    throw new ApiError({
      message: noKey ? 'O arquivo não contém certificado com chave privada.' : 'Não foi possível abrir o certificado. Confira o arquivo .pfx e a senha.',
      code: noKey ? 'FISCAL_CERTIFICATE_NO_KEY' : 'FISCAL_CERTIFICATE_UNREADABLE',
      status: 400,
    });
  }
  return {
    subject: certificate.subject,
    taxId: certificate.taxId,
    validFrom: certificate.validFrom,
    validUntil: certificate.validUntil,
  };
}

/**
 * Notas ja emitidas pela escola no Emissor Nacional (producao), para alinhar
 * serie e proximo numero antes da primeira emissao. Somente leitura.
 */
async function issuedHistory(schoolId, { environment } = {}) {
  const school = await loadSchool(schoolId);
  const env = environment === 'homologation' ? 'homologation' : 'production';
  const provider = new NationalFiscalProvider(school);
  try {
    return { ok: true, ...(await provider.issuedHistory({ environment: env })) };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return { ok: false, environment: env, error: { code: error.code || 'FISCAL_HISTORY_FAILED', message: error.message } };
  }
}

/**
 * Teste de conexao com o Emissor Nacional (somente leitura): abre o
 * certificado guardado, conecta por mTLS e pergunta se o municipio aceita
 * emissao no ambiente escolhido.
 */
async function checkConnection(schoolId) {
  const school = await loadSchool(schoolId);
  const provider = new NationalFiscalProvider(school);
  try {
    return { ok: true, ...(await provider.checkConnection()) };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return { ok: false, environment: provider.environment, error: { code: error.code || 'FISCAL_CONNECTION_FAILED', message: error.message } };
  }
}

async function uploadCertificate(schoolId, { pfxBase64, password } = {}, actorId) {
  if (!pfxBase64 || !password) throw invalid('Envie o arquivo do certificado (.pfx) e a senha.', 'certificate');
  const school = await loadSchool(schoolId);
  const info = inspectPfx(pfxBase64, password);

  if (info.validUntil <= new Date()) {
    throw new ApiError({ message: 'Este certificado está vencido.', code: 'FISCAL_CERTIFICATE_EXPIRED', status: 400 });
  }
  if (info.taxId && school.cnpj && digitsOnly(info.taxId) !== digitsOnly(school.cnpj)) {
    throw new ApiError({
      message: 'O CNPJ do certificado não é o mesmo CNPJ cadastrado da escola.',
      code: 'FISCAL_CERTIFICATE_CNPJ_MISMATCH',
      status: 400,
    });
  }

  const set = {
    'fiscalConfig.certificate.encryptedPfx': secretBox.seal(String(pfxBase64).replace(/^data:.*;base64,/, '')),
    'fiscalConfig.certificate.encryptedPassword': secretBox.seal(password),
    'fiscalConfig.certificate.subject': info.subject,
    'fiscalConfig.certificate.taxId': info.taxId,
    'fiscalConfig.certificate.validFrom': info.validFrom,
    'fiscalConfig.certificate.validUntil': info.validUntil,
    'fiscalConfig.certificate.uploadedAt': new Date(),
    'fiscalConfig.certificate.uploadedBy': actorId,
  };
  const updated = await School.findByIdAndUpdate(schoolId, { $set: set }, { new: true }).select(SCHOOL_FIELDS).lean();
  return presentConfig(updated);
}

async function removeCertificate(schoolId) {
  const updated = await School.findByIdAndUpdate(
    schoolId,
    { $unset: { 'fiscalConfig.certificate': '' } },
    { new: true }
  ).select(SCHOOL_FIELDS).lean();
  if (!updated) throw notFound();
  return presentConfig(updated);
}

module.exports = {
  checkConnection,
  getConfig,
  updateConfig,
  uploadCertificate,
  removeCertificate,
  presentConfig,
  buildUpdate,
  inspectPfx,
  issuedHistory,
};
