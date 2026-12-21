const { schoolCityCode } = require('../gateways/fiscal/national/ibge');
/**
 * Regras puras (sem banco) da emissao de NFS-e: categoria da cobranca,
 * competencia, valores, texto da nota, conferencia do tomador e checklist
 * de configuracao da escola.
 */

const DEFAULT_DESCRIPTION_TEMPLATE =
  'Prestação de serviços educacionais referente à {cobranca} de {mes_ano} do(a) aluno(a) {aluno}, {turma}, ano letivo {ano_letivo}.';

const CATEGORY_LABELS = {
  tuition: 'mensalidade',
  enrollment: 'matrícula',
  negotiation: 'acordo de negociação',
  material: 'material didático',
  uniform: 'uniforme',
  event: 'passeio ou evento',
  other: 'serviços educacionais',
};

const MONTHS = [
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
];

// Escolas atendidas estao no horario de Brasilia (UTC-3, sem horario de verao).
const BRAZIL_OFFSET_MS = -3 * 60 * 60 * 1000;

function stripAccents(value) {
  return String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

function inferInvoiceCategory(invoice = {}) {
  if (invoice.category) return invoice.category;
  if (invoice.paymentMethod === 'negotiation') return 'negotiation';
  const text = stripAccents(invoice.description);
  if (/mensalidade|parcela/.test(text)) return 'tuition';
  if (/rematricula|matricula/.test(text)) return 'enrollment';
  if (/acordo|negocia/.test(text)) return 'negotiation';
  if (/material|apostila|livro/.test(text)) return 'material';
  if (/uniforme|farda/.test(text)) return 'uniform';
  if (/passeio|excursao|evento|festa|formatura/.test(text)) return 'event';
  return 'other';
}

function brazilDateParts(date) {
  const d = new Date(new Date(date).getTime() + BRAZIL_OFFSET_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

function competenceOf(invoice = {}) {
  const base = invoice.dueDate || invoice.paidAt || invoice.createdAt || new Date();
  const { year, month } = brazilDateParts(base);
  return `${year}-${String(month).padStart(2, '0')}`;
}

function competenceLabel(competence) {
  const [year, month] = String(competence).split('-').map(Number);
  if (!year || !month) return String(competence || '');
  return `${MONTHS[month - 1]}/${year}`;
}

/**
 * Valor da nota a partir do que foi efetivamente pago.
 * - paidAmount ausente (pago pelo gateway): usa o valor da cobranca;
 * - pagou menos (desconto): a nota sai com o valor pago;
 * - pagou mais (juros/multa): entra na nota so se includeLateFees.
 */
function computeAmounts(invoice = {}, rules = {}) {
  const original = Math.round(Number(invoice.value) || 0);
  const paid = Number.isFinite(Number(invoice.paidAmount)) && Number(invoice.paidAmount) > 0
    ? Math.round(Number(invoice.paidAmount))
    : original;
  const includeLateFees = rules.includeLateFees !== false;

  if (paid < original) {
    return { amountCents: paid, originalAmountCents: original, discountCents: original - paid, lateFeesCents: 0 };
  }
  if (paid > original) {
    return includeLateFees
      ? { amountCents: paid, originalAmountCents: original, discountCents: 0, lateFeesCents: paid - original }
      : { amountCents: original, originalAmountCents: original, discountCents: 0, lateFeesCents: 0 };
  }
  return { amountCents: original, originalAmountCents: original, discountCents: 0, lateFeesCents: 0 };
}

function formatBRL(cents) {
  const value = (Number(cents) || 0) / 100;
  return `R$ ${value.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

function renderDescription(template, context = {}) {
  const source = String(template || '').trim() || DEFAULT_DESCRIPTION_TEMPLATE;
  const values = {
    cobranca: context.categoryLabel || 'mensalidade',
    mes_ano: context.competenceLabel || '',
    aluno: context.studentName || '',
    turma: context.className || '',
    responsavel: context.takerName || '',
    ano_letivo: context.academicYear ? String(context.academicYear) : '',
    desconto: context.discountCents ? formatBRL(context.discountCents) : '',
  };
  let text = source.replace(/\{(\w+)\}/g, (match, key) => (key in values ? values[key] : match));
  if (context.showDiscounts && context.discountCents > 0 && !/\{desconto\}/.test(source)) {
    text += ` Desconto concedido: ${formatBRL(context.discountCents)}.`;
  }
  return text.replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ').trim();
}

function isValidCpf(value) {
  const cpf = digitsOnly(value);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const calc = (len) => {
    let sum = 0;
    for (let i = 0; i < len; i += 1) sum += Number(cpf[i]) * (len + 1 - i);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return calc(9) === Number(cpf[9]) && calc(10) === Number(cpf[10]);
}

function isValidCnpj(value) {
  const cnpj = digitsOnly(value);
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false;
  const calc = (len) => {
    const weights = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = weights.reduce((acc, w, i) => acc + Number(cnpj[i]) * w, 0);
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  return calc(12) === Number(cnpj[12]) && calc(13) === Number(cnpj[13]);
}

/** Pendencias do tomador que impedem a emissao. */
function evaluateTaker(taker) {
  if (!taker) {
    return [{ code: 'TAKER_MISSING', field: 'taker', message: 'O aluno não tem responsável financeiro definido.' }];
  }
  const issues = [];
  const address = taker.address || {};
  if (!String(taker.name || '').trim()) {
    issues.push({ code: 'TAKER_NAME_MISSING', field: 'name', message: 'Nome do responsável não informado.' });
  }
  if (!digitsOnly(taker.cpf)) {
    issues.push({ code: 'TAKER_CPF_MISSING', field: 'cpf', message: 'CPF do responsável não informado.' });
  } else if (!isValidCpf(taker.cpf)) {
    issues.push({ code: 'TAKER_CPF_INVALID', field: 'cpf', message: 'CPF do responsável é inválido.' });
  }
  if (!String(address.street || '').trim() || !String(address.neighborhood || '').trim()) {
    issues.push({ code: 'TAKER_ADDRESS_INCOMPLETE', field: 'address', message: 'Endereço do responsável incompleto (rua e bairro).' });
  }
  if (!String(address.city || '').trim() || !String(address.state || '').trim()) {
    issues.push({ code: 'TAKER_CITY_MISSING', field: 'address.city', message: 'Cidade/UF do responsável não informada.' });
  }
  if (digitsOnly(address.zipCode).length !== 8) {
    issues.push({ code: 'TAKER_ZIPCODE_MISSING', field: 'address.zipCode', message: 'CEP do responsável ausente ou inválido.' });
  }
  return issues;
}

/** Avisos que nao impedem a emissao. */
function takerWarnings(taker) {
  if (!taker) return [];
  const warnings = [];
  if (!String(taker.email || '').trim()) {
    warnings.push({ code: 'TAKER_EMAIL_MISSING', field: 'email', message: 'Responsável sem e-mail: a nota não poderá ser enviada por e-mail.' });
  }
  return warnings;
}

/**
 * Checklist da tela Configuracoes > Nota Fiscal.
 * - canIssueSimulation: o minimo para emitir no ambiente de testes interno;
 * - canIssueProduction: tudo pronto para notas com valor fiscal.
 */
function buildReadiness(school = {}, now = new Date()) {
  const fiscal = school.fiscalConfig || {};
  const taxation = fiscal.taxation || {};
  const address = school.address || {};
  const certificate = fiscal.certificate || {};
  const certificateValid = Boolean(
    certificate.validUntil && new Date(certificate.validUntil) > now
    && (!certificate.taxId || digitsOnly(certificate.taxId) === digitsOnly(school.cnpj))
  );

  const items = [
    { key: 'issuer_identity', group: 'issuer', label: 'Razão social e CNPJ', done: Boolean(String(school.legalName || '').trim()) && isValidCnpj(school.cnpj) },
    { key: 'municipal_registration', group: 'issuer', label: 'Inscrição municipal', done: Boolean(String(school.municipalRegistration || '').trim()) },
    {
      key: 'issuer_address', group: 'issuer', label: 'Endereço com CEP e código IBGE',
      done: Boolean(address.street && address.city && address.state) && digitsOnly(address.zipCode).length === 8 && String(schoolCityCode(school) || '').length === 7,
    },
    { key: 'tax_regime', group: 'taxation', label: 'Regime tributário', done: Boolean(taxation.taxRegime) },
    { key: 'service_item', group: 'taxation', label: 'Serviço prestado (LC 116)', done: Boolean(String(taxation.serviceListItem || '').trim()) },
    { key: 'national_tax_code', group: 'taxation', label: 'Código de tributação nacional', done: Boolean(String(taxation.nationalTaxCode || '').trim()) },
    { key: 'iss_rate', group: 'taxation', label: 'Alíquota de ISS', done: Number.isFinite(taxation.issRate) },
    { key: 'description', group: 'rules', label: 'Texto da nota', done: true },
    { key: 'certificate', group: 'emitter', label: 'Certificado digital válido', done: certificateValid },
    { key: 'emitter', group: 'emitter', label: 'Emissor e numeracao', done: fiscal.provider && fiscal.provider !== 'simulated' && Number(fiscal.numbering?.nextNumber) > 0 },
  ];

  const doneCount = items.filter((item) => item.done).length;
  const identityDone = items[0].done;
  // Emissor Nacional na Producao Restrita: o minimo que a Receita confere.
  const nationalKeys = ['issuer_identity', 'issuer_address', 'tax_regime', 'national_tax_code', 'certificate'];
  const nationalMissing = items.filter((item) => nationalKeys.includes(item.key) && !item.done).map((item) => item.label);
  return {
    items,
    doneCount,
    totalCount: items.length,
    environment: fiscal.environment || 'homologation',
    provider: fiscal.provider || 'simulated',
    canIssueSimulation: identityDone,
    canIssueNationalTest: nationalMissing.length === 0,
    nationalMissing,
    canIssueProduction: doneCount === items.length,
  };
}

module.exports = {
  DEFAULT_DESCRIPTION_TEMPLATE,
  CATEGORY_LABELS,
  digitsOnly,
  inferInvoiceCategory,
  competenceOf,
  competenceLabel,
  computeAmounts,
  formatBRL,
  renderDescription,
  isValidCpf,
  isValidCnpj,
  evaluateTaker,
  takerWarnings,
  buildReadiness,
};
