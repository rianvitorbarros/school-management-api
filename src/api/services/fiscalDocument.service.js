const mongoose = require('mongoose');
const { schoolCityCode } = require('../gateways/fiscal/national/ibge');

const FiscalDocument = require('../models/fiscalDocument.model');
const Invoice = require('../models/invoice.model');
const School = require('../models/school.model');
const Student = require('../models/student.model');
const Tutor = require('../models/tutor.model');
const Enrollment = require('../models/enrollment.model');
const { ApiError } = require('../utils/apiError');
const { createFiscalProvider } = require('../gateways/fiscal/fiscalProvider.factory');
const SimulatedFiscalProvider = require('../gateways/fiscal/simulated.provider');
const danfse = require('../gateways/fiscal/national/danfse');
const { NationalFiscalProvider } = require('../gateways/fiscal/national/national.provider');
const {
  CATEGORY_LABELS,
  DEFAULT_DESCRIPTION_TEMPLATE,
  buildReadiness,
  competenceLabel,
  competenceOf,
  computeAmounts,
  digitsOnly,
  evaluateTaker,
  inferInvoiceCategory,
  renderDescription,
  takerWarnings,
} = require('../utils/fiscalInvoice.util');

const REQUESTER_TYPES = ['mother', 'father', 'guardian', 'student', 'school', 'other'];
const CHANNELS = ['whatsapp', 'counter', 'email', 'app', 'phone', 'other'];
const DELIVERY_CHANNELS = ['email', 'whatsapp', 'download'];
const MAX_INVOICES_PER_REQUEST = 24;
const EXTERNAL_PAYMENT_METHODS = ['pix', 'cash', 'transfer', 'card', 'other'];
const EXTERNAL_PAYMENT_LABELS = { pix: 'Pix direto', cash: 'dinheiro', transfer: 'transferência', card: 'cartão', other: 'outro meio' };

/**
 * Pagamentos recebidos fora do sistema (ex.: Pix direto, boleto cancelado),
 * declarados pela gestao para emitir nota de cobranca que nao consta paga.
 * Formato: [{ invoiceId, paidAt, method, amountCents?, note? }].
 */
function normalizeExternalPayments(list) {
  if (!list) return new Map();
  if (!Array.isArray(list)) throw fail('Pagamentos por fora em formato inválido.', 'VALIDATION_ERROR', 400);
  const map = new Map();
  list.forEach((item = {}) => {
    const invoiceId = String(item.invoiceId || '');
    assertObjectId(invoiceId, 'externalPayments.invoiceId');
    const paidAt = new Date(item.paidAt);
    if (!item.paidAt || Number.isNaN(paidAt.getTime()) || paidAt > new Date(Date.now() + 86400000)) {
      throw fail('Informe a data em que o pagamento por fora foi recebido.', 'VALIDATION_ERROR', 400, { field: 'externalPayments.paidAt' });
    }
    const method = EXTERNAL_PAYMENT_METHODS.includes(item.method) ? item.method : 'other';
    let amountCents;
    if (item.amountCents !== undefined && item.amountCents !== null && item.amountCents !== '') {
      amountCents = Math.round(Number(item.amountCents));
      if (!Number.isFinite(amountCents) || amountCents <= 0) {
        throw fail('O valor recebido por fora deve ser maior que zero.', 'VALIDATION_ERROR', 400, { field: 'externalPayments.amountCents' });
      }
    }
    const note = item.note ? String(item.note).trim().slice(0, 300) : undefined;
    map.set(invoiceId, { invoiceId, paidAt, method, amountCents, note });
  });
  return map;
}

const MANUAL_PREFIX = 'manual:';
const MANUAL_CATEGORIES = ['tuition', 'enrollment', 'material', 'uniform', 'event', 'other'];
const MANUAL_NOUNS = {
  tuition: 'Mensalidade', enrollment: 'Matrícula', material: 'Material didático', uniform: 'Uniforme', event: 'Passeio ou evento', other: 'Serviços educacionais',
};
const isManualId = (id) => String(id).startsWith(MANUAL_PREFIX);

/** Mes atual no horario de Brasilia (AAAA-MM). */
function currentCompetence() {
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Meses pagos antes de a escola usar o sistema (nao ha cobranca cadastrada).
 * Formato: [{ competence: 'AAAA-MM', category?, amountCents, paidAt, method, note? }].
 */
function normalizeManualItems(list) {
  if (!list) return [];
  if (!Array.isArray(list)) throw fail('Meses avulsos em formato inválido.', 'VALIDATION_ERROR', 400);
  const byKey = new Map();
  list.forEach((item = {}) => {
    const competence = String(item.competence || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(competence) || competence > currentCompetence() || competence < '2000-01') {
      throw fail('Informe o mês do pagamento avulso (até o mês atual).', 'VALIDATION_ERROR', 400, { field: 'manualItems.competence' });
    }
    const category = MANUAL_CATEGORIES.includes(item.category) ? item.category : 'tuition';
    const amountCents = Math.round(Number(item.amountCents));
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      throw fail('Informe o valor recebido no mês avulso.', 'VALIDATION_ERROR', 400, { field: 'manualItems.amountCents' });
    }
    const paidAt = new Date(item.paidAt);
    if (!item.paidAt || Number.isNaN(paidAt.getTime()) || paidAt > new Date(Date.now() + 86400000)) {
      throw fail('Informe a data em que o mês avulso foi pago.', 'VALIDATION_ERROR', 400, { field: 'manualItems.paidAt' });
    }
    const method = EXTERNAL_PAYMENT_METHODS.includes(item.method) ? item.method : 'other';
    const note = item.note ? String(item.note).trim().slice(0, 300) : undefined;
    const key = `${competence}:${category}`;
    byKey.set(key, { key, id: `${MANUAL_PREFIX}${key}`, competence, category, amountCents, paidAt, method, note });
  });
  return [...byKey.values()];
}

/** Mes avulso visto como uma cobranca paga (so existe na nota). */
function manualInvoice(item, studentId) {
  const [year, month] = item.competence.split('-').map(Number);
  return {
    _id: item.id,
    student: studentId,
    description: `${MANUAL_NOUNS[item.category]} de ${competenceLabel(item.competence)} (antes do sistema)`,
    category: item.category,
    value: item.amountCents,
    paidAmount: item.amountCents,
    status: 'paid',
    dueDate: new Date(Date.UTC(year, month - 1, 10, 15)),
    paidAt: item.paidAt,
    manual: true,
    externalPayment: { paidAt: item.paidAt, method: item.method, note: item.note, amountCents: item.amountCents },
  };
}

/** Meses avulsos que ja tem nota ou que ja existem como cobranca no sistema. */
async function manualIssues(schoolId, studentId, items, canManage) {
  if (!items.length) return [];
  const issues = [];
  if (!canManage) {
    items.forEach((item) => issues.push({ invoiceId: item.id, code: 'MANUAL_ITEM_FORBIDDEN', message: 'Só a direção ou a coordenação pode incluir mês pago antes do sistema.' }));
    return issues;
  }
  const competences = items.map((item) => item.competence).sort();
  const [fy, fm] = competences[0].split('-').map(Number);
  const [ly, lm] = competences[competences.length - 1].split('-').map(Number);
  const [docs, invoices] = await Promise.all([
    FiscalDocument.find({ school_id: schoolId, student: studentId, active: true, manualKeys: { $in: items.map((item) => item.key) } })
      .select('manualKeys number')
      .lean(),
    Invoice.find({
      school_id: schoolId,
      student: studentId,
      dueDate: { $gte: new Date(Date.UTC(fy, fm - 2, 20)), $lt: new Date(Date.UTC(ly, lm, 10)) },
    })
      .select('description category competence dueDate paidAt createdAt paymentMethod status')
      .lean(),
  ]);
  items.forEach((item) => {
    const doc = docs.find((d) => (d.manualKeys || []).includes(item.key));
    if (doc) {
      issues.push({
        invoiceId: item.id,
        code: 'MANUAL_ITEM_ALREADY_HAS_DOCUMENT',
        message: `${MANUAL_NOUNS[item.category]} de ${competenceLabel(item.competence)}: já existe nota ${doc.number ? `nº ${doc.number}` : 'em processamento'}.`,
        fiscalDocumentId: String(doc._id),
      });
    }
    const existing = invoices.find((invoice) => competenceOf(invoice) === item.competence && inferInvoiceCategory(invoice) === item.category);
    if (existing) {
      issues.push({
        invoiceId: item.id,
        code: 'MANUAL_ITEM_EXISTS_IN_SYSTEM',
        message: `${MANUAL_NOUNS[item.category]} de ${competenceLabel(item.competence)}: este mês já está no sistema ("${existing.description}"). Selecione a cobrança na lista${existing.status !== 'paid' ? ' e use "Pago por fora"' : ''}.`,
      });
    }
  });
  return issues;
}

/** Cobranca vista como paga pelo valor declarado por fora (so para a nota; o financeiro nao muda). */
function withExternalPayment(invoice, external) {
  if (!external) return invoice;
  return { ...invoice, paidAmount: external.amountCents ?? invoice.value, paidAt: external.paidAt, externalPayment: external };
}

const fail = (message, code, status = 400, extra = {}) => new ApiError({ message, code, status, ...extra });

function assertObjectId(value, field) {
  if (!mongoose.Types.ObjectId.isValid(String(value || ''))) {
    throw fail(`Identificador inválido em ${field}.`, 'INVALID_ID', 400, { details: [{ field, message: 'id invalido' }] });
  }
}

function normalizeInvoiceIds(invoiceIds, { extra = 0 } = {}) {
  const list = Array.isArray(invoiceIds) ? [...new Set(invoiceIds.map(String))] : [];
  if (list.length === 0 && extra === 0) throw fail('Selecione ao menos uma mensalidade paga.', 'FISCAL_NO_INVOICES');
  if (list.length + extra > MAX_INVOICES_PER_REQUEST) {
    throw fail(`Selecione no maximo ${MAX_INVOICES_PER_REQUEST} mensalidades por vez.`, 'FISCAL_TOO_MANY_INVOICES');
  }
  list.forEach((id) => assertObjectId(id, 'invoiceIds'));
  return list;
}

function addressSnapshot(address = {}) {
  return {
    street: address.street || '',
    number: address.number || '',
    complement: [address.block && `Qd. ${address.block}`, address.lot && `Lt. ${address.lot}`].filter(Boolean).join(' ') || '',
    neighborhood: address.neighborhood || '',
    city: address.city || '',
    state: address.state || '',
    zipCode: digitsOnly(address.cep || address.zipCode),
  };
}

/** Responsavel financeiro do aluno (ou o tutor escolhido, se for do aluno). */
function resolveTaker(student, tutors, takerTutorId) {
  const tutorsById = new Map(tutors.map((tutor) => [String(tutor._id), tutor]));
  const linkedIds = (student.tutors || []).map((link) => String(link.tutorId));
  const relationshipOf = (id) => (student.tutors || []).find((link) => String(link.tutorId) === String(id))?.relationship || null;

  if (takerTutorId) {
    if (!linkedIds.includes(String(takerTutorId)) || !tutorsById.has(String(takerTutorId))) {
      throw fail('O responsável escolhido não está vinculado a este aluno.', 'FISCAL_TAKER_NOT_LINKED');
    }
  }

  if (!takerTutorId && student.financialResp === 'STUDENT') {
    return {
      type: 'student',
      tutorId: null,
      name: student.fullName,
      cpf: digitsOnly(student.cpf),
      email: student.email || '',
      phone: student.phoneNumber || '',
      relationship: 'Próprio aluno',
      address: addressSnapshot(student.address),
    };
  }

  const tutorId = takerTutorId || student.financialTutorId || linkedIds[0];
  const tutor = tutorId ? tutorsById.get(String(tutorId)) : null;
  if (!tutor) return null;
  return {
    type: 'tutor',
    tutorId: String(tutor._id),
    name: tutor.fullName,
    cpf: digitsOnly(tutor.cpf),
    email: tutor.email || '',
    phone: tutor.phoneNumber || '',
    relationship: relationshipOf(tutor._id),
    address: addressSnapshot(tutor.address),
  };
}

function pickEnrollment(enrollments, year) {
  return enrollments.find((item) => Number(item.academicYear) === Number(year)) || enrollments[0] || null;
}

async function loadContext(schoolId, studentId, invoiceIds) {
  assertObjectId(studentId, 'studentId');
  const [school, student, invoices, enrollments, activeDocs] = await Promise.all([
    School.findById(schoolId).select('name legalName cnpj municipalRegistration address fiscalConfig').lean(),
    Student.findOne({ _id: studentId, school_id: schoolId })
      .select('fullName gender cpf email phoneNumber address financialResp financialTutorId tutors')
      .lean(),
    Invoice.find({ _id: { $in: invoiceIds }, school_id: schoolId })
      .select('student tutor description category competence value paidAmount status dueDate paidAt paymentMethod')
      .lean(),
    Enrollment.find({ student: studentId, school_id: schoolId })
      .select('academicYear class status')
      .populate('class', 'name grade shift')
      .sort({ academicYear: -1 })
      .lean(),
    FiscalDocument.find({ school_id: schoolId, invoices: { $in: invoiceIds }, active: true })
      .select('invoices number status')
      .lean(),
  ]);
  if (!school) throw fail('Escola não encontrada.', 'SCHOOL_NOT_FOUND', 404);
  if (!student) throw fail('Aluno não encontrado.', 'STUDENT_NOT_FOUND', 404);

  const tutorIds = (student.tutors || []).map((link) => link.tutorId).filter(Boolean);
  const tutors = tutorIds.length
    ? await Tutor.find({ _id: { $in: tutorIds }, school_id: schoolId })
      .select('fullName cpf email phoneNumber address')
      .lean()
    : [];

  return { school, student, invoices, enrollments, activeDocs, tutors };
}

function invoiceIssues(invoiceIds, invoices, activeDocs, studentId, billableCategories, external = new Map(), canManage = false) {
  const byId = new Map(invoices.map((invoice) => [String(invoice._id), invoice]));
  const issues = [];
  invoiceIds.forEach((id) => {
    const invoice = byId.get(id);
    if (!invoice || String(invoice.student) !== String(studentId)) {
      issues.push({ invoiceId: id, code: 'INVOICE_NOT_FOUND', message: 'Cobrança não encontrada para este aluno.' });
      return;
    }
    if (invoice.status !== 'paid' && external.has(id)) {
      if (!canManage) {
        issues.push({ invoiceId: id, code: 'EXTERNAL_PAYMENT_FORBIDDEN', message: `${invoice.description}: só a direção ou a coordenação pode emitir nota de pagamento recebido por fora.` });
      }
    } else if (invoice.status !== 'paid') {
      issues.push({
        invoiceId: id,
        code: 'INVOICE_NOT_PAID',
        message: `${invoice.description}: não consta como paga. Se o responsável pagou por fora, marque "pagamento recebido por fora".`,
      });
    }
    const category = inferInvoiceCategory(invoice);
    if (!billableCategories.includes(category)) {
      issues.push({ invoiceId: id, code: 'INVOICE_CATEGORY_NOT_BILLABLE', message: `${invoice.description}: este tipo de cobrança (${CATEGORY_LABELS[category]}) não gera nota fiscal.` });
    }
    const existing = activeDocs.find((doc) => doc.invoices.map(String).includes(id));
    if (existing) {
      issues.push({
        invoiceId: id,
        code: 'INVOICE_ALREADY_HAS_DOCUMENT',
        message: `${invoice.description}: ja existe nota ${existing.number ? `nº ${existing.number}` : 'em processamento'}.`,
        fiscalDocumentId: String(existing._id),
      });
    }
    if (computeAmounts(withExternalPayment(invoice, external.get(id))).amountCents <= 0) {
      issues.push({ invoiceId: id, code: 'INVOICE_ZERO_AMOUNT', message: `${invoice.description}: valor zerado.` });
    }
  });
  return issues;
}

function buildDrafts({ school, student, invoices, enrollments, taker, invoiceIds, grouping }) {
  const fiscal = school.fiscalConfig || {};
  const rules = fiscal.rules || {};
  const template = fiscal.descriptionTemplate || DEFAULT_DESCRIPTION_TEMPLATE;
  const ordered = invoiceIds
    .map((id) => invoices.find((invoice) => String(invoice._id) === id))
    .filter(Boolean)
    .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));

  const groups = grouping === 'per_request' ? [ordered] : ordered.map((invoice) => [invoice]);
  return groups.filter((group) => group.length).map((group) => {
    const amounts = group.map((invoice) => computeAmounts(invoice, rules));
    const sum = (key) => amounts.reduce((acc, item) => acc + item[key], 0);
    const competences = [...new Set(group.map(competenceOf))];
    const competence = competences[competences.length - 1];
    const year = Number(competence.slice(0, 4));
    const enrollment = pickEnrollment(enrollments, year);
    const description = renderDescription(template, {
      items: group.map((invoice) => ({ category: inferInvoiceCategory(invoice), competence: competenceOf(invoice) })),
      studentName: student.fullName,
      studentGender: student.gender,
      className: enrollment?.class?.name || '',
      takerName: taker?.name || '',
      academicYear: enrollment?.academicYear || year,
      discountCents: sum('discountCents'),
      showDiscounts: rules.showDiscounts !== false,
    });
    return {
      invoiceIds: group.map((invoice) => String(invoice._id)),
      invoices: group.map((invoice) => ({
        id: String(invoice._id),
        description: invoice.description,
        category: inferInvoiceCategory(invoice),
        competence: competenceOf(invoice),
        paidAt: invoice.paidAt || null,
        status: invoice.status,
        manual: Boolean(invoice.manual),
        externalPayment: invoice.externalPayment
          ? { paidAt: invoice.externalPayment.paidAt, method: invoice.externalPayment.method, note: invoice.externalPayment.note || null }
          : null,
        ...computeAmounts(invoice, rules),
      })),
      competence,
      amountCents: sum('amountCents'),
      originalAmountCents: sum('originalAmountCents'),
      discountCents: sum('discountCents'),
      lateFeesCents: sum('lateFeesCents'),
      description,
    };
  });
}

function readinessIssue(school) {
  const readiness = buildReadiness(school);
  const environment = readiness.environment;
  if (environment === 'production' && !readiness.canIssueProduction) {
    return { code: 'FISCAL_NOT_READY', message: 'A configuração fiscal da escola está incompleta para emitir notas com valor fiscal.' };
  }
  if (environment !== 'production' && readiness.provider === 'national' && !readiness.canIssueNationalTest) {
    return { code: 'FISCAL_NOT_READY', message: `Para emitir no ambiente de testes da Receita, complete: ${readiness.nationalMissing.join(', ')}.` };
  }
  if (environment !== 'production' && !readiness.canIssueSimulation) {
    return { code: 'FISCAL_NOT_READY', message: 'Cadastre a razão social e um CNPJ válido da escola em Configurações antes de emitir.' };
  }
  return null;
}

const isValidCpf = (value) => {
  const d = digitsOnly(value);
  if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false;
  const check = (len) => {
    const sum = d.slice(0, len).split('').reduce((acc, n, i) => acc + Number(n) * (len + 1 - i), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return check(9) === Number(d[9]) && check(10) === Number(d[10]);
};

/**
 * Conferencia fiscal da previa (como no AG Gestao): cada item diz o que vai
 * para a Receita e se ha algo estranho. level: ok | warning | error.
 */
function fiscalChecks(school, taker, drafts) {
  const fiscal = school.fiscalConfig || {};
  const taxation = fiscal.taxation || {};
  const checks = [];
  const add = (level, label, detail) => checks.push({ level, label, detail });
  const regime = taxation.taxRegime;
  const regimeLabel = { simples_nacional: 'Simples Nacional (ME/EPP)', mei: 'MEI', lucro_presumido: 'Lucro presumido', lucro_real: 'Lucro real' }[regime];

  add(regime ? 'ok' : 'error', 'Regime tributário', regimeLabel || 'não informado');
  const rate = Number(taxation.issRate);
  if (regime === 'simples_nacional' || regime === 'mei') {
    add('ok', 'ISS', 'recolhido no DAS do Simples Nacional: a nota não leva alíquota');
  } else if (Number.isFinite(rate) && rate >= 2 && rate <= 5) {
    add('ok', 'ISS', `alíquota de ${String(rate).replace('.', ',')}%`);
  } else {
    add('error', 'ISS', Number.isFinite(rate) ? `alíquota de ${rate}% fora do intervalo legal (2% a 5%)` : 'alíquota não informada');
  }
  add(taxation.issWithheld ? 'warning' : 'ok', 'ISS retido pelo tomador', taxation.issWithheld ? 'Sim: confira com o contador, é raro para pessoa física' : 'Não');

  const national = digitsOnly(taxation.nationalTaxCode);
  const item = digitsOnly(taxation.serviceListItem).padStart(4, '0');
  if (national.length !== 6) add('error', 'Código de tributação nacional', 'não informado (6 dígitos, ex.: 080101)');
  else if (taxation.serviceListItem && national.slice(0, 4) !== item) add('warning', 'Código de tributação nacional', `${national} não corresponde ao item ${taxation.serviceListItem} da LC 116`);
  else add('ok', 'Código de tributação nacional', national);
  const nbs = digitsOnly(taxation.nbsCode);
  add(nbs.length === 9 ? 'ok' : 'warning', 'Código NBS', nbs.length === 9 ? nbs : 'não informado (opcional hoje, pedido pela reforma tributária)');

  const cityCode = schoolCityCode(school);
  add(cityCode ? 'ok' : 'error', 'Município da escola (IBGE)', cityCode || 'não identificado: confira a cidade em Contato e Endereço');
  add(school.municipalRegistration ? 'ok' : 'warning', 'Inscrição municipal', school.municipalRegistration || 'não informada');

  if (!taker?.cpf) add('error', 'CPF do tomador', 'não informado');
  else if (!isValidCpf(taker.cpf)) add('error', 'CPF do tomador', 'CPF inválido: confira o cadastro do responsável');
  else add('ok', 'CPF do tomador', 'válido');
  const address = taker?.address || {};
  const fullAddress = address.street && address.neighborhood && address.city && digitsOnly(address.zipCode).length === 8;
  add(fullAddress ? 'ok' : 'warning', 'Endereço do tomador', fullAddress ? 'completo' : 'incompleto: a nota sai sem endereço do tomador (permitido para CPF)');

  const today = new Date().toISOString().slice(0, 7);
  drafts.forEach((draft) => {
    if (draft.competence > today) add('warning', `Competência ${competenceLabel(draft.competence)}`, 'mês futuro: a nota sai com a data de hoje como competência');
    if (draft.amountCents <= 0) add('error', 'Valor da nota', 'zerado');
  });
  return checks;
}

/** Tudo o que a janela "Emitir nota fiscal" mostra antes de confirmar. */
async function preview(schoolId, { studentId, invoiceIds, grouping, takerTutorId, externalPayments, manualItems } = {}, { canManage = false } = {}) {
  const manual = normalizeManualItems(manualItems);
  const realIds = normalizeInvoiceIds(invoiceIds, { extra: manual.length });
  if (takerTutorId) assertObjectId(takerTutorId, 'takerTutorId');
  const external = normalizeExternalPayments(externalPayments);
  const context = await loadContext(schoolId, studentId, realIds);
  context.invoices = [
    ...context.invoices.map((invoice) => (
      invoice.status !== 'paid' ? withExternalPayment(invoice, external.get(String(invoice._id))) : invoice
    )),
    ...manual.map((item) => manualInvoice(item, studentId)),
  ];
  const ids = [...realIds, ...manual.map((item) => item.id)];
  const fiscal = context.school.fiscalConfig || {};
  const effectiveGrouping = ['per_invoice', 'per_request'].includes(grouping) ? grouping : (fiscal.rules?.grouping || 'per_invoice');
  const billable = fiscal.rules?.billableCategories?.length ? fiscal.rules.billableCategories : ['tuition', 'enrollment', 'negotiation', 'other'];

  const taker = resolveTaker(context.student, context.tutors, takerTutorId);
  const takerIssues = evaluateTaker(taker);
  const invoiceProblems = [
    ...invoiceIssues(ids, context.invoices, context.activeDocs, studentId, billable, external, canManage),
    ...await manualIssues(schoolId, studentId, manual, canManage),
  ];
  const schoolProblem = readinessIssue(context.school);
  const drafts = buildDrafts({ ...context, taker, invoiceIds: ids, grouping: effectiveGrouping });

  return {
    environment: fiscal.environment || 'homologation',
    provider: fiscal.provider || 'simulated',
    grouping: effectiveGrouping,
    issuer: { legalName: context.school.legalName || context.school.name || '', cnpj: digitsOnly(context.school.cnpj) },
    service: { serviceListItem: fiscal.taxation?.serviceListItem || '', series: fiscal.numbering?.series || '1' },
    taker,
    takerOptions: context.tutors.map((tutor) => ({
      tutorId: String(tutor._id),
      name: tutor.fullName,
      relationship: (context.student.tutors || []).find((link) => String(link.tutorId) === String(tutor._id))?.relationship || null,
      isFinancial: String(context.student.financialTutorId || '') === String(tutor._id),
    })),
    takerIssues,
    warnings: [
      ...takerWarnings(taker),
      ...context.invoices.filter((invoice) => invoice.manual).map((invoice) => (
        `${invoice.description}: mês pago antes de a escola usar o sistema (${EXTERNAL_PAYMENT_LABELS[invoice.externalPayment.method]}). Fica registrado só na nota.`
      )),
      ...context.invoices.filter((invoice) => invoice.externalPayment && !invoice.manual).map((invoice) => (
        `${invoice.description}: pagamento recebido por fora (${EXTERNAL_PAYMENT_LABELS[invoice.externalPayment.method]}) em ${invoice.externalPayment.paidAt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}. O financeiro do aluno não muda.`
      )),
    ],
    fiscalChecks: fiscalChecks(context.school, taker, drafts),
    invoiceIssues: invoiceProblems,
    schoolIssue: schoolProblem,
    documents: drafts,
    totalAmountCents: drafts.reduce((acc, draft) => acc + draft.amountCents, 0),
    canIssue: !schoolProblem && takerIssues.length === 0 && invoiceProblems.length === 0 && drafts.length > 0,
  };
}

function normalizeRequest(request = {}) {
  const requesterType = REQUESTER_TYPES.includes(request.requesterType) ? request.requesterType : 'guardian';
  const channel = CHANNELS.includes(request.channel) ? request.channel : 'counter';
  const note = request.note ? String(request.note).trim().slice(0, 500) : undefined;
  const requesterName = request.requesterName ? String(request.requesterName).trim().slice(0, 120) : undefined;
  return { requesterType, channel, note, requesterName };
}

function normalizeDelivery(delivery = {}) {
  const channels = Array.isArray(delivery.channels)
    ? [...new Set(delivery.channels.filter((item) => DELIVERY_CHANNELS.includes(item)))]
    : [];
  return {
    channels,
    status: channels.some((item) => item !== 'download') ? 'pending' : 'not_requested',
  };
}

function issuerSnapshot(school) {
  return {
    legalName: school.legalName || school.name,
    cnpj: digitsOnly(school.cnpj),
    municipalRegistration: school.municipalRegistration || '',
    address: {
      ...addressSnapshot(school.address || {}),
      complement: school.fiscalConfig?.issuer?.addressComplement || '',
      ibgeCityCode: schoolCityCode(school) || '',
    },
  };
}

function serviceSnapshot(school) {
  const taxation = school.fiscalConfig?.taxation || {};
  return {
    serviceListItem: taxation.serviceListItem || '',
    nationalTaxCode: taxation.nationalTaxCode || '',
    cnae: taxation.cnae || '',
    issRate: Number.isFinite(taxation.issRate) ? taxation.issRate : null,
    issWithheld: Boolean(taxation.issWithheld),
    taxRegime: taxation.taxRegime || '',
  };
}

async function sendToProvider(document, school, actorId) {
  const provider = createFiscalProvider(school);
  document.events.push({ type: 'sent_to_provider', actor: actorId });
  let result;
  try {
    // Objetos simples: subdocumento do Mongoose espalhado ({ ...sub }) perde os campos.
    const plain = (value) => (value && typeof value.toObject === 'function' ? value.toObject() : value);
    result = await provider.issue({
      series: document.series,
      competence: document.competence,
      issuer: plain(document.issuer),
      taker: plain(document.taker),
      service: plain(document.service),
      description: document.description,
      amountCents: document.amountCents,
    }, {
      // Emissor Nacional: um envio anterior sem resposta e conferido pelo Id da DPS.
      previousDpsId: document.status === 'processing' ? document.dpsId : undefined,
      onPrepared: async (dpsId) => {
        document.dpsId = dpsId;
        await document.save();
      },
    });
  } catch (error) {
    result = {
      status: 'rejected',
      rejection: { code: error.code || 'PROVIDER_ERROR', message: error.message || 'O emissor não respondeu.' },
    };
  }

  if (result.dpsId) document.dpsId = result.dpsId;
  document.externalId = result.externalId || document.externalId;
  if (result.status === 'issued') {
    document.status = 'issued';
    document.active = true;
    document.number = result.number;
    document.verificationCode = result.verificationCode;
    if (result.accessKey) document.accessKey = result.accessKey;
    document.issuedAt = result.issuedAt || new Date();
    document.pdfUrl = result.pdfUrl || document.pdfUrl;
    if (result.xml) document.xml = result.xml;
    document.rejection = undefined;
    document.events.push({ type: 'issued', actor: actorId, message: `Nota ${result.number}` });
  } else if (result.status === 'processing') {
    // Sem resposta da Receita: continua ativa (a cobranca fica reservada) ate o reenvio conferir.
    document.status = 'processing';
    document.rejection = result.rejection;
  } else {
    document.status = 'rejected';
    document.active = false;
    document.dpsId = undefined;
    document.rejection = result.rejection || { code: 'REJECTED', message: 'A nota foi recusada pelo emissor.' };
    document.events.push({ type: 'rejected', actor: actorId, message: document.rejection.message });
  }
  await document.save();
  return document;
}

/** Emissao manual, a pedido do responsavel. */
async function issue(context, payload = {}) {
  const { schoolId, actorId } = context;
  const check = await preview(schoolId, payload, { canManage: Boolean(context.canManage) });
  if (!check.canIssue) {
    const reasons = [
      check.schoolIssue?.message,
      ...check.takerIssues.map((item) => item.message),
      ...check.invoiceIssues.map((item) => item.message),
    ].filter(Boolean);
    throw fail('Ainda não é possível emitir. Corrija os itens indicados.', 'FISCAL_CANNOT_ISSUE', 422, {
      blockingReasons: reasons,
      meta: { takerIssues: check.takerIssues, invoiceIssues: check.invoiceIssues, schoolIssue: check.schoolIssue },
    });
  }

  const school = await School.findById(schoolId).select('name legalName cnpj municipalRegistration address fiscalConfig').lean();
  // Falha cedo (antes de gravar) se o emissor nao puder ser usado.
  createFiscalProvider(school);

  const request = normalizeRequest(payload.request);
  const delivery = normalizeDelivery(payload.delivery);
  const results = [];

  for (const draft of check.documents) {
    let document;
    try {
      document = await FiscalDocument.create({
        school_id: schoolId,
        student: payload.studentId,
        tutor: check.taker.tutorId || undefined,
        invoices: draft.invoiceIds.filter((id) => !isManualId(id)),
        manualItems: draft.invoices.filter((item) => item.manual).map((item) => ({
          competence: item.competence,
          category: item.category,
          description: item.description,
          amountCents: item.amountCents,
          paidAt: item.externalPayment.paidAt,
          method: item.externalPayment.method,
          note: item.externalPayment.note || undefined,
          declaredBy: actorId,
        })),
        manualKeys: draft.invoices.filter((item) => item.manual).map((item) => `${item.competence}:${item.category}`),
        status: 'processing',
        active: true,
        environment: check.environment,
        provider: check.provider,
        series: school.fiscalConfig?.numbering?.series || '1',
        competence: draft.competence,
        amountCents: draft.amountCents,
        originalAmountCents: draft.originalAmountCents,
        discountCents: draft.discountCents,
        lateFeesCents: draft.lateFeesCents,
        description: draft.description,
        service: serviceSnapshot(school),
        issuer: issuerSnapshot(school),
        taker: {
          type: check.taker.type,
          name: check.taker.name,
          cpf: check.taker.cpf,
          email: check.taker.email,
          phone: check.taker.phone,
          address: check.taker.address,
        },
        request,
        delivery,
        externalPayments: draft.invoices.filter((item) => item.externalPayment && !item.manual).map((item) => ({
          invoice: item.id,
          paidAt: item.externalPayment.paidAt,
          method: item.externalPayment.method,
          amountCents: item.amountCents,
          note: item.externalPayment.note || undefined,
          declaredBy: actorId,
        })),
        events: [
          { type: 'requested', actor: actorId, message: request.note || undefined },
          ...draft.invoices.filter((item) => item.manual).map((item) => ({
            type: 'manual_item_declared',
            actor: actorId,
            message: `${item.description}: pago antes do sistema (${EXTERNAL_PAYMENT_LABELS[item.externalPayment.method]})${item.externalPayment.note ? ` - ${item.externalPayment.note}` : ''}`,
          })),
          ...draft.invoices.filter((item) => item.externalPayment && !item.manual).map((item) => ({
            type: 'external_payment_declared',
            actor: actorId,
            message: `${item.description}: recebido por fora (${EXTERNAL_PAYMENT_LABELS[item.externalPayment.method]})${item.externalPayment.note ? ` - ${item.externalPayment.note}` : ''}`,
          })),
          ...(delivery.status === 'pending' ? [{ type: 'delivery_requested', actor: actorId, message: delivery.channels.join(', ') }] : []),
        ],
        createdBy: actorId,
      });
    } catch (error) {
      if (error?.code === 11000) {
        results.push({ invoiceIds: draft.invoiceIds, error: { code: 'INVOICE_ALREADY_HAS_DOCUMENT', message: 'Outra pessoa acabou de emitir nota para este mês.' } });
        continue;
      }
      throw error;
    }
    results.push(present(await sendToProvider(document, school, actorId)));
  }

  return {
    documents: results.filter((item) => !item.error),
    conflicts: results.filter((item) => item.error),
  };
}

function maskCpf(cpf) {
  const digits = digitsOnly(cpf);
  return digits.length === 11 ? `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**` : null;
}

function present(doc) {
  const raw = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const { xml, __v, ...rest } = raw;
  return {
    ...rest,
    id: String(raw._id),
    hasXml: raw.status === 'issued' || raw.status === 'canceled',
    taker: raw.taker ? { ...raw.taker, cpf: maskCpf(raw.taker.cpf) } : null,
    isSimulation: raw.provider === 'simulated',
  };
}

async function list(schoolId, query = {}) {
  const filter = { school_id: schoolId };
  if (query.studentId) { assertObjectId(query.studentId, 'studentId'); filter.student = query.studentId; }
  if (query.invoiceId) { assertObjectId(query.invoiceId, 'invoiceId'); filter.invoices = query.invoiceId; }
  if (query.status) {
    const statuses = String(query.status).split(',').filter((item) => ['processing', 'issued', 'rejected', 'canceled'].includes(item));
    if (statuses.length) filter.status = { $in: statuses };
  }
  if (query.year && /^\d{4}$/.test(String(query.year))) filter.competence = { $regex: `^${query.year}-` };
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  const page = Math.max(Number(query.page) || 1, 1);

  const [items, total] = await Promise.all([
    FiscalDocument.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('student', 'fullName')
      .populate('createdBy', 'fullName')
      .populate('events.actor', 'fullName')
      .lean(),
    FiscalDocument.countDocuments(filter),
  ]);

  return { items: items.map(present), total, page, limit };
}

async function findOwned(schoolId, id, withXml = false) {
  assertObjectId(id, 'id');
  const query = FiscalDocument.findOne({ _id: id, school_id: schoolId });
  if (withXml) query.select('+xml');
  const document = await query;
  if (!document) throw fail('Nota fiscal não encontrada.', 'FISCAL_DOCUMENT_NOT_FOUND', 404);
  return document;
}

async function getById(schoolId, id) {
  const document = await FiscalDocument.findOne({ _id: id, school_id: schoolId })
    .populate('student', 'fullName')
    .populate('createdBy', 'fullName')
    .populate('events.actor', 'fullName')
    .lean();
  if (!document) throw fail('Nota fiscal não encontrada.', 'FISCAL_DOCUMENT_NOT_FOUND', 404);
  return present(document);
}

async function getXml(schoolId, id) {
  const document = await findOwned(schoolId, id, true);
  if (!document.xml) throw fail('Esta nota ainda não tem XML.', 'FISCAL_XML_NOT_AVAILABLE', 404);
  return { xml: document.xml, fileName: `nfse-${document.number || document._id}.xml` };
}

async function cancel(context, id, { reason, reasonCode } = {}) {
  const text = String(reason || '').trim();
  if (text.length < 15) {
    throw fail('Informe o motivo do cancelamento (pelo menos 15 caracteres).', 'FISCAL_CANCEL_REASON_REQUIRED');
  }
  const document = await findOwned(context.schoolId, id);
  if (document.status !== 'issued') {
    throw fail('Somente notas emitidas podem ser canceladas.', 'FISCAL_CANCEL_INVALID_STATUS', 409);
  }
  const school = await School.findById(context.schoolId).select('name cnpj fiscalConfig').lean();
  document.events.push({ type: 'cancel_requested', actor: context.actorId, message: text });
  // Cancela no ambiente em que a nota saiu, mesmo que a escola ja tenha mudado
  // (nota de homologacao nao pode ir para a producao, nem o contrario).
  const sameEnvironment = { ...school, fiscalConfig: { ...(school.fiscalConfig || {}), environment: document.environment } };
  const provider = document.provider === 'simulated'
    ? new SimulatedFiscalProvider(sameEnvironment)
    : createFiscalProvider(sameEnvironment);
  const code = [1, 2, 9].includes(Number(reasonCode)) ? Number(reasonCode) : 9;
  let result;
  try {
    result = await provider.cancel(document, text, { reasonCode: code });
  } catch (error) {
    result = { status: 'rejected', rejection: { message: error.message } };
  }

  if (result.status !== 'canceled') {
    // Nota de homologacao nao tem valor fiscal: se a Receita nao cancelar,
    // descarta no AcademyHub para liberar os meses (fica registrado).
    if (document.environment !== 'homologation') {
      await document.save();
      throw fail(result.rejection?.message || 'O emissor recusou o cancelamento.', 'FISCAL_CANCEL_REJECTED', 409);
    }
    document.events.push({
      type: 'cancel_rejected',
      actor: context.actorId,
      message: `Receita recusou o cancelamento em homologação (${result.rejection?.message || 'sem detalhe'}). Nota de teste descartada no AcademyHub.`,
    });
    result = { status: 'canceled', canceledAt: new Date() };
  }
  document.status = 'canceled';
  document.active = false;
  document.cancellation = { reason: text, canceledAt: result.canceledAt || new Date(), canceledBy: context.actorId };
  document.events.push({ type: 'canceled', actor: context.actorId, message: text });
  await document.save();
  return getById(context.schoolId, id);
}

/** Tenta de novo uma nota recusada, com os dados atuais do responsavel. */
async function retry(context, id) {
  const document = await findOwned(context.schoolId, id);
  // Envio sem resposta da Receita: confere pelo Id da DPS (nao emite em dobro).
  if (document.status === 'processing' && document.provider === 'national') {
    const school = await School.findById(context.schoolId).select('name legalName cnpj municipalRegistration address fiscalConfig').lean();
    document.events.push({ type: 'retry_requested', actor: context.actorId });
    await sendToProvider(document, school, context.actorId);
    return getById(context.schoolId, id);
  }
  if (document.status !== 'rejected') {
    throw fail('Somente notas recusadas podem ser reenviadas.', 'FISCAL_RETRY_INVALID_STATUS', 409);
  }
  const manualItems = (document.manualItems || []).map((item) => ({
    competence: item.competence, category: item.category, amountCents: item.amountCents, paidAt: item.paidAt, method: item.method, note: item.note,
  }));
  const externalPayments = (document.externalPayments || []).map((item) => ({
    invoiceId: String(item.invoice), paidAt: item.paidAt, method: item.method, amountCents: item.amountCents, note: item.note,
  }));
  // O que a direcao ja declarou na emissao original continua valendo no reenvio.
  const check = await preview(context.schoolId, {
    studentId: String(document.student),
    invoiceIds: document.invoices.map(String),
    grouping: document.invoices.length + manualItems.length > 1 ? 'per_request' : 'per_invoice',
    takerTutorId: document.tutor ? String(document.tutor) : undefined,
    externalPayments,
    manualItems,
  }, { canManage: true });
  if (!check.canIssue) {
    throw fail('Ainda há pendências para reenviar esta nota.', 'FISCAL_CANNOT_ISSUE', 422, {
      blockingReasons: [check.schoolIssue?.message, ...check.takerIssues.map((i) => i.message), ...check.invoiceIssues.map((i) => i.message)].filter(Boolean),
    });
  }
  const school = await School.findById(context.schoolId).select('name legalName cnpj municipalRegistration address fiscalConfig').lean();
  createFiscalProvider(school);
  const draft = check.documents[0];
  Object.assign(document, {
    status: 'processing',
    active: true,
    taker: {
      type: check.taker.type,
      name: check.taker.name,
      cpf: check.taker.cpf,
      email: check.taker.email,
      phone: check.taker.phone,
      address: check.taker.address,
    },
    description: draft.description,
    amountCents: draft.amountCents,
    issuer: issuerSnapshot(school),
    service: serviceSnapshot(school),
    rejection: undefined,
  });
  document.events.push({ type: 'retry_requested', actor: context.actorId });
  try {
    await document.save();
  } catch (error) {
    if (error?.code === 11000) {
      throw fail('Já existe outra nota ativa para esta mensalidade.', 'INVOICE_ALREADY_HAS_DOCUMENT', 409);
    }
    throw error;
  }
  await sendToProvider(document, school, context.actorId);
  return getById(context.schoolId, id);
}

/** PDF (DANFSe) de uma nota do Emissor Nacional, montado a partir do XML autorizado. */
/**
 * Previa em PDF de uma das notas da janela de emissao, montada com os mesmos
 * dados que vao para a Receita. Nada e enviado nem numerado.
 */
async function previewPdf(schoolId, payload = {}, options = {}) {
  const check = await preview(schoolId, payload, options);
  const draft = check.documents[Number(payload.documentIndex) || 0];
  if (!draft) throw fail('Nenhuma nota para pré-visualizar.', 'FISCAL_NOTHING_TO_PREVIEW', 422);
  const school = await School.findById(schoolId).select('name legalName cnpj municipalRegistration address contactEmail contactPhone fiscalConfig').lean();
  const provider = new NationalFiscalProvider(school);
  const xmlText = provider.previewXml({
    series: school.fiscalConfig?.numbering?.series || '1',
    competence: draft.competence,
    taker: check.taker,
    description: draft.description,
    amountCents: draft.amountCents,
  });
  const pdf = await danfse.render(xmlText, { preview: true });
  return { pdf, fileName: `previa-nfse-${draft.competence}.pdf` };
}

async function getPdf(schoolId, id) {
  const document = await findOwned(schoolId, id, true);
  if (document.provider !== 'national' || !document.xml || !['issued', 'canceled'].includes(document.status)) {
    throw fail('O PDF só existe para notas emitidas pelo Emissor Nacional.', 'FISCAL_PDF_NOT_AVAILABLE', 404);
  }
  const pdf = await danfse.render(document.xml, { canceled: document.status === 'canceled' });
  return { pdf, fileName: `nfse-${document.number || document._id}.pdf` };
}

module.exports = {
  getPdf,
  previewPdf,
  fiscalChecks,
  preview,
  issue,
  list,
  getById,
  getXml,
  cancel,
  retry,
  // exportados para testes
  resolveTaker,
  buildDrafts,
  invoiceIssues,
};
