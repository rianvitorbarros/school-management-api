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

const fail = (message, code, status = 400, extra = {}) => new ApiError({ message, code, status, ...extra });

function assertObjectId(value, field) {
  if (!mongoose.Types.ObjectId.isValid(String(value || ''))) {
    throw fail(`Identificador inválido em ${field}.`, 'INVALID_ID', 400, { details: [{ field, message: 'id invalido' }] });
  }
}

function normalizeInvoiceIds(invoiceIds) {
  const list = Array.isArray(invoiceIds) ? [...new Set(invoiceIds.map(String))] : [];
  if (list.length === 0) throw fail('Selecione ao menos uma mensalidade paga.', 'FISCAL_NO_INVOICES');
  if (list.length > MAX_INVOICES_PER_REQUEST) {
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
      .select('fullName cpf email phoneNumber address financialResp financialTutorId tutors')
      .lean(),
    Invoice.find({ _id: { $in: invoiceIds }, school_id: schoolId })
      .select('student tutor description category value paidAmount status dueDate paidAt paymentMethod')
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

function invoiceIssues(invoiceIds, invoices, activeDocs, studentId, billableCategories) {
  const byId = new Map(invoices.map((invoice) => [String(invoice._id), invoice]));
  const issues = [];
  invoiceIds.forEach((id) => {
    const invoice = byId.get(id);
    if (!invoice || String(invoice.student) !== String(studentId)) {
      issues.push({ invoiceId: id, code: 'INVOICE_NOT_FOUND', message: 'Cobrança não encontrada para este aluno.' });
      return;
    }
    if (invoice.status !== 'paid') {
      issues.push({ invoiceId: id, code: 'INVOICE_NOT_PAID', message: `${invoice.description}: a nota so pode ser emitida depois do pagamento.` });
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
    if (computeAmounts(invoice).amountCents <= 0) {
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
    const categories = [...new Set(group.map(inferInvoiceCategory))];
    const description = renderDescription(template, {
      categoryLabel: categories.map((item) => CATEGORY_LABELS[item]).join(' e '),
      competenceLabel: competences.map(competenceLabel).join(', '),
      studentName: student.fullName,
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

/** Tudo o que a janela "Emitir nota fiscal" mostra antes de confirmar. */
async function preview(schoolId, { studentId, invoiceIds, grouping, takerTutorId } = {}) {
  const ids = normalizeInvoiceIds(invoiceIds);
  if (takerTutorId) assertObjectId(takerTutorId, 'takerTutorId');
  const context = await loadContext(schoolId, studentId, ids);
  const fiscal = context.school.fiscalConfig || {};
  const effectiveGrouping = ['per_invoice', 'per_request'].includes(grouping) ? grouping : (fiscal.rules?.grouping || 'per_invoice');
  const billable = fiscal.rules?.billableCategories?.length ? fiscal.rules.billableCategories : ['tuition', 'enrollment', 'negotiation', 'other'];

  const taker = resolveTaker(context.student, context.tutors, takerTutorId);
  const takerIssues = evaluateTaker(taker);
  const invoiceProblems = invoiceIssues(ids, context.invoices, context.activeDocs, studentId, billable);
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
    warnings: takerWarnings(taker),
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
    result = await provider.issue({
      series: document.series,
      competence: document.competence,
      issuer: document.issuer,
      taker: document.taker,
      service: document.service,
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
  const check = await preview(schoolId, payload);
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
        invoices: draft.invoiceIds,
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
        events: [
          { type: 'requested', actor: actorId, message: request.note || undefined },
          ...(delivery.status === 'pending' ? [{ type: 'delivery_requested', actor: actorId, message: delivery.channels.join(', ') }] : []),
        ],
        createdBy: actorId,
      });
    } catch (error) {
      if (error?.code === 11000) {
        results.push({ invoiceIds: draft.invoiceIds, error: { code: 'INVOICE_ALREADY_HAS_DOCUMENT', message: 'Outra pessoa acabou de emitir nota para esta mensalidade.' } });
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
  // Nota de teste se cancela no emissor de teste, mesmo que a escola ja use outro.
  const provider = document.provider === 'simulated' ? new SimulatedFiscalProvider(school) : createFiscalProvider(school);
  const code = [1, 2, 9].includes(Number(reasonCode)) ? Number(reasonCode) : 9;
  let result;
  try {
    result = await provider.cancel(document, text, { reasonCode: code });
  } catch (error) {
    result = { status: 'rejected', rejection: { message: error.message } };
  }

  if (result.status !== 'canceled') {
    await document.save();
    throw fail(result.rejection?.message || 'O emissor recusou o cancelamento.', 'FISCAL_CANCEL_REJECTED', 409);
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
  const check = await preview(context.schoolId, {
    studentId: String(document.student),
    invoiceIds: document.invoices.map(String),
    grouping: document.invoices.length > 1 ? 'per_request' : 'per_invoice',
    takerTutorId: document.tutor ? String(document.tutor) : undefined,
  });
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
