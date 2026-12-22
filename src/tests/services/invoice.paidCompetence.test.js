const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

const Invoice = require('../../api/models/invoice.model');
const Student = require('../../api/models/student.model');
const Tutor = require('../../api/models/tutor.model');
const School = require('../../api/models/school.model');
const AuditLog = require('../../api/models/auditLog.model');
const FiscalDocument = require('../../api/models/fiscalDocument.model');
const GatewayFactory = require('../../api/gateways/gateway.factory');
const appEmitter = require('../../loaders/eventEmitter');
const NotificationService = require('../../api/services/notification.service');
const scoreService = require('../../api/services/tutorFinancialScore.service');
const competenceService = require('../../api/services/invoiceCompetence.service');
const InvoiceService = require('../../api/services/invoice.service');
const webhookController = require('../../api/controllers/webhook.controller');
const invoiceRoutes = require('../../api/routes/invoice.routes');
const {
  competenceFromDueDate, currentAcademicYear, dueDateFor, sameCharge,
} = require('../../api/utils/invoiceCompetence.util');

const SCHOOL = '64b000000000000000000001';
const STUDENT = '64b000000000000000000002';
const TUTOR = '64b000000000000000000003';
const ADMIN = { id: '64b000000000000000000004', school_id: SCHOOL, roles: ['Coordenador'] };
const YEAR = currentAcademicYear();
const NEXT = YEAR + 1;

const query = (value) => {
  const chain = {
    select: () => chain, populate: () => chain, sort: () => chain,
    lean: async () => (value && value.toObject ? value.toObject() : value),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
};

/** Banco em memoria com a regra do indice unico; nenhum banco real e chamado. */
async function withStore(options, fn) {
  const state = { invoices: [], audits: [], gatewayCalls: [], scores: 0, queued: 0, events: [] };
  const originals = [];
  const patch = (target, key, value) => { originals.push([target, key, target[key]]); target[key] = value; };
  const get = (doc, path) => path.split('.').reduce((acc, key) => acc?.[key], doc);

  patch(Invoice, 'find', (filter) => query(state.invoices
    .filter((doc) => String(doc.student) === String(filter.student) && doc.status !== 'canceled')
    .map((doc) => doc.toObject())));
  patch(Invoice, 'findOne', (filter) => query(state.invoices.find((doc) => (
    filter.$or ? filter.$or.some((item) => Object.entries(item).every(([key, value]) => get(doc, key) === value))
      : String(doc._id) === String(filter._id)
  )) || null));
  patch(Invoice.prototype, 'save', async function save() {
    await this.validate();
    if (this.status === 'canceled') this.activeCompetenceKey = undefined;
    const clash = state.invoices.find((doc) => doc !== this && this.activeCompetenceKey
      && String(doc.student) === String(this.student) && doc.activeCompetenceKey === this.activeCompetenceKey);
    if (clash) throw Object.assign(new Error('E11000 activeCompetenceKey'), { code: 11000, keyPattern: { activeCompetenceKey: 1 } });
    if (!state.invoices.includes(this)) state.invoices.push(this);
    return this;
  });
  patch(Student, 'findOne', () => query(options.student || {
    _id: STUDENT, fullName: 'Aluna Teste', financialResp: 'TUTOR', address: {},
    financialTutorId: options.populatedTutor
      ? { _id: TUTOR, fullName: 'Mae Teste', cpf: '52998224725', email: 'mae@example.com' } : TUTOR,
    tutors: [{ tutorId: TUTOR }],
  }));
  patch(Tutor, 'findOne', () => query({ _id: TUTOR, fullName: 'Mae Teste', cpf: '52998224725', email: 'mae@example.com' }));
  patch(School, 'findById', () => query({ _id: SCHOOL }));
  patch(AuditLog, 'create', async (entry) => { state.audits.push(entry); });
  patch(FiscalDocument, 'exists', async () => options.hasFiscalDocument || null);
  patch(GatewayFactory, 'create', async (_school, name) => {
    const gateway = String(name).toLowerCase();
    return {
      createInvoice: async (data) => {
        state.gatewayCalls.push(`create:${gateway}`);
        if (options.onGatewayCreate) await options.onGatewayCreate(state, data);
        return { gateway, external_id: `ext_${state.gatewayCalls.length}` };
      },
      cancelInvoice: async (id) => {
        state.gatewayCalls.push(`cancel:${gateway}:${id}`);
        return options.cancelFails ? null : { status: 'cancelled' };
      },
    };
  });
  patch(competenceService, 'findSchoolYearId', async () => undefined);
  patch(competenceService, '_nextYearLinks', async () => (
    options.reEnrolled === false ? { enrollment: null, request: null } : { enrollment: null, request: { status: 'APPROVED' } }
  ));
  patch(scoreService, 'calculateTutorScore', async () => { state.scores += 1; });
  patch(NotificationService, 'enqueueInvoiceManually', async () => { state.queued += 1; return { ok: true }; });
  patch(NotificationService, 'isEligibleForSending', () => false);
  patch(InvoiceService, 'getInvoiceById', async (id) => state.invoices.find((doc) => String(doc._id) === String(id)));
  patch(appEmitter, 'emit', (name) => { state.events.push(name); return true; });
  try {
    await fn(state);
  } finally {
    originals.reverse().forEach(([target, key, value]) => { target[key] = value; });
  }
}

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const paid = (over = {}) => ({
  studentId: STUDENT, tutorId: TUTOR, competence: `${NEXT}-01`, category: 'tuition',
  method: 'pix', paidAt: today(), amount: '55000', ...over,
});
const charge = (competence, over = {}) => ({
  studentId: STUDENT, tutorId: TUTOR, value: 55000, dueDate: `${competence}-10T00:00:00.000`,
  description: 'Mensalidade - Aluna Teste', gateway: 'cora', ...over,
});
const legacy = (competence, over = {}) => new Invoice({
  student: STUDENT, school_id: SCHOOL, value: 50000, status: 'pending', gateway: 'cora', external_id: 'legacy_1',
  description: 'Mensalidade Janeiro - Aluna Teste', dueDate: new Date(`${competence}-10T00:00:00.000Z`), ...over,
});

test('registra janeiro do próximo ano como pago sem criar boleto, Pix, mensagem ou score', async () => {
  await withStore({}, async (state) => {
    const invoice = await InvoiceService.registerPaidInvoice(paid({ note: 'Transferido' }), SCHOOL, ADMIN);
    assert.equal(invoice.status, 'paid');
    assert.equal(invoice.competence, `${NEXT}-01`);
    assert.equal(invoice.academicYear, NEXT);
    assert.equal(invoice.description, `Mensalidade Janeiro/${NEXT} - Aluna Teste`);
    assert.equal(invoice.value, 55000);
    assert.equal(invoice.paidAmount, 55000);
    assert.equal(String(invoice.tutor), TUTOR);
    assert.equal(invoice.gateway, 'manual');
    assert.equal(invoice.external_id, undefined);
    // Caixa na data do pagamento; competencia no mes de referencia.
    assert.equal(invoice.paidAt.toISOString().slice(0, 10), today());
    assert.equal(invoice.dueDate.toISOString().slice(0, 7), `${NEXT}-01`);
    assert.deepEqual(state.gatewayCalls, []);
    assert.equal(state.queued, 0);
    assert.equal(state.scores, 0);
    assert.equal(state.audits.length, 1);
    assert.equal(state.audits[0].actor, ADMIN.id);
    assert.equal(state.audits[0].changes.current.paidAmount, 55000);
  });
});

test('gerar o ano seguinte depois pula janeiro pago e cria os demais meses', async () => {
  await withStore({ populatedTutor: true }, async (state) => {
    await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN);
    const skipped = [];
    for (let month = 1; month <= 12; month += 1) {
      const competence = `${NEXT}-${String(month).padStart(2, '0')}`;
      try {
        await InvoiceService.createInvoice(charge(competence), SCHOOL);
      } catch (error) {
        assert.equal(error.code, 'COMPETENCE_ALREADY_PAID');
        assert.equal(error.status, 409);
        skipped.push(competence);
      }
    }
    assert.deepEqual(skipped, [`${NEXT}-01`]);
    assert.equal(state.gatewayCalls.length, 11);
    assert.equal(state.invoices.length, 12);
  });
});

test('registrar a mesma competência de novo é bloqueado', async () => {
  await withStore({}, async (state) => {
    await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN);
    await assert.rejects(InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN), { code: 'COMPETENCE_ALREADY_PAID', status: 409 });
    assert.equal(state.invoices.length, 1);
  });
});

test('requisições simultâneas gravam uma única mensalidade', async () => {
  await withStore({}, async (state) => {
    const results = await Promise.allSettled([1, 2, 3].map(() => InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN)));
    assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
    results.filter((item) => item.status === 'rejected').forEach((item) => assert.equal(item.reason.status, 409));
    assert.equal(state.invoices.length, 1);
  });
});

test('boleto criado em corrida com outro lançamento é cancelado no banco', async () => {
  const onGatewayCreate = async () => { await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN); };
  await withStore({ populatedTutor: false, onGatewayCreate }, async (state) => {
    await assert.rejects(InvoiceService.createInvoice(charge(`${NEXT}-01`), SCHOOL), { code: 'COMPETENCE_ALREADY_PAID' });
    assert.deepEqual(state.gatewayCalls, ['create:cora', 'cancel:cora:ext_1']);
    assert.equal(state.invoices.length, 1);
  });
});

test('meses do ano atual não bloqueiam os mesmos meses do próximo ano', async () => {
  await withStore({}, async (state) => {
    state.invoices.push(legacy(`${YEAR}-01`));
    const invoice = await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN);
    assert.equal(invoice.competence, `${NEXT}-01`);
    assert.equal(state.invoices[0].competence, undefined);
    assert.equal(state.invoices[0].status, 'pending');
  });
});

test('fatura antiga em aberto na mesma competência devolve o id para dar baixa', async () => {
  await withStore({}, async (state) => {
    const open = legacy(`${NEXT}-01`);
    state.invoices.push(open);
    await assert.rejects(InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN), (error) => {
      assert.equal(error.code, 'COMPETENCE_ALREADY_OPEN');
      assert.equal(error.details.invoiceId, String(open._id));
      return true;
    });
  });
});

test('fatura cancelada não bloqueia e tipo diferente não conflita', async () => {
  await withStore({}, async (state) => {
    state.invoices.push(legacy(`${NEXT}-01`, { status: 'canceled' }));
    state.invoices.push(legacy(`${NEXT}-01`, { description: 'Taxa de Material - Janeiro' }));
    await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN);
    assert.equal(state.invoices.length, 3);
  });
  assert.equal(sameCharge({ description: 'Colégio - Janeiro' }, { category: 'tuition' }), true);
  assert.equal(sameCharge({ description: 'Colégio', category: 'other' }, { category: 'tuition' }), false);
});

test('Pix e boleto do ano atual continuam sendo gerados e avisados', async () => {
  for (const gateway of ['cora', 'mercadopago']) {
    await withStore({ populatedTutor: true }, async (state) => {
      const invoice = await InvoiceService.createInvoice(charge(`${YEAR}-12`, { gateway, sendNow: true, tutorId: undefined }), SCHOOL);
      assert.equal(invoice.status, 'pending');
      assert.equal(invoice.gateway, gateway);
      assert.equal(invoice.competence, `${YEAR}-12`);
      assert.equal(invoice.category, 'tuition');
      assert.deepEqual(state.gatewayCalls, [`create:${gateway}`]);
      assert.equal(state.queued, 1);
    });
  }
});

test('valida ano sem rematrícula, data futura, valor, tipo e responsável de outro aluno', async () => {
  await withStore({ reEnrolled: false }, async () => {
    await assert.rejects(InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN), { code: 'ACADEMIC_YEAR_NOT_ALLOWED' });
    await assert.rejects(InvoiceService.registerPaidInvoice(paid({ competence: `${NEXT + 1}-01` }), SCHOOL, ADMIN), { code: 'ACADEMIC_YEAR_NOT_ALLOWED' });
  });
  await withStore({}, async (state) => {
    await assert.rejects(InvoiceService.registerPaidInvoice(paid({ paidAt: `${NEXT}-12-31` }), SCHOOL, ADMIN), { code: 'MANUAL_PAYMENT_PAID_AT_FUTURE' });
    await assert.rejects(InvoiceService.registerPaidInvoice(paid({ amount: 0 }), SCHOOL, ADMIN), { code: 'MANUAL_PAYMENT_AMOUNT_INVALID' });
    await assert.rejects(InvoiceService.registerPaidInvoice(paid({ competence: 'Jan' }), SCHOOL, ADMIN), { code: 'INVOICE_COMPETENCE_INVALID' });
    await assert.rejects(InvoiceService.registerPaidInvoice(paid({ category: 'x' }), SCHOOL, ADMIN), { code: 'INVOICE_CATEGORY_INVALID' });
    await assert.rejects(InvoiceService.registerPaidInvoice(paid({ tutorId: '64b0000000000000000000ff' }), SCHOOL, ADMIN), { code: 'FINANCIAL_TUTOR_INVALID' });
    assert.equal(state.invoices.length, 0);
  });
});

test('baixa cancela também o Pix do Mercado Pago e avisa quando o cancelamento falha', async () => {
  for (const cancelFails of [false, true]) {
    await withStore({ cancelFails }, async (state) => {
      const open = legacy(`${NEXT}-01`, { gateway: 'mercadopago', external_id: 'mp_1' });
      state.invoices.push(open);
      const result = await InvoiceService.registerManualPayment(open._id, SCHOOL, paid(), ADMIN);
      assert.deepEqual(state.gatewayCalls, ['cancel:mercadopago:mp_1']);
      assert.equal(result.invoice.status, 'paid');
      assert.equal(result.gatewayCancelStatus, cancelFails ? 'failed' : 'success');
      if (cancelFails) assert.match(result.gatewayWarning, /Pix do Mercado Pago ainda pode estar ativo/);
      else assert.equal(result.gatewayWarning, null);
    });
  }
});

test('aviso de cancelamento do banco após a baixa não cancela a fatura nem envia agradecimento', async () => {
  await withStore({}, async (state) => {
    const open = legacy(`${NEXT}-01`);
    state.invoices.push(open);
    await InvoiceService.registerManualPayment(open._id, SCHOOL, paid(), ADMIN);
    const res = { status: () => res, send: () => res, json: () => res };
    const notify = (type) => webhookController.handleCoraWebhook(
      { headers: { 'webhook-event-type': type, 'webhook-resource-id': 'legacy_1' }, body: {} }, res
    );
    await notify('invoice.canceled');
    assert.equal(open.status, 'paid');
    const paidAt = open.paidAt.getTime();
    await notify('invoice.paid');
    assert.equal(open.paidAt.getTime(), paidAt);
    assert.match(open.gatewaySync.lastError, /pagamento em dobro/);
    assert.deepEqual(state.events, []);
  });
});

test('estorno exige motivo, guarda o histórico e libera o mês', async () => {
  await withStore({}, async (state) => {
    const invoice = await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN);
    await assert.rejects(InvoiceService.reverseManualPayment(invoice._id, SCHOOL, {}, ADMIN), { code: 'REVERSAL_REASON_REQUIRED' });
    await InvoiceService.reverseManualPayment(invoice._id, SCHOOL, { reason: 'Valor errado' }, ADMIN);
    assert.equal(invoice.status, 'canceled');
    assert.equal(invoice.manualPayment.amount, 55000);
    assert.equal(invoice.manualPayment.reversalReason, 'Valor errado');
    assert.equal(String(invoice.manualPayment.reversedBy), ADMIN.id);
    assert.equal(state.audits.at(-1).reason, 'MANUAL_PAYMENT_REVERSED');
    await assert.rejects(InvoiceService.reverseManualPayment(invoice._id, SCHOOL, { reason: 'x' }, ADMIN), { code: 'MANUAL_PAYMENT_NOT_FOUND' });
    await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN);
    assert.equal(state.invoices.length, 2);
  });
  await withStore({ hasFiscalDocument: { _id: 'nf' } }, async () => {
    const invoice = await InvoiceService.registerPaidInvoice(paid(), SCHOOL, ADMIN);
    await assert.rejects(InvoiceService.reverseManualPayment(invoice._id, SCHOOL, { reason: 'x' }, ADMIN), { code: 'INVOICE_HAS_FISCAL_DOCUMENT' });
    assert.equal(invoice.status, 'paid');
  });
});

test('competência usa o mês digitado e respeita o último dia do mês', () => {
  assert.equal(competenceFromDueDate('2027-01-01T00:00:00.000'), '2027-01');
  assert.equal(competenceFromDueDate(new Date('2027-01-01T00:00:00Z')), '2027-01');
  assert.equal(dueDateFor('2027-02', 31).toISOString().slice(0, 10), '2027-02-28');
});

test('API: só administração e coordenação registram, dão baixa e estornam; repetido devolve 409', async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret';
  const app = express();
  app.use(express.json());
  app.use('/api/invoices', invoiceRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const call = async (path, user, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/invoices${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(user ? { Authorization: `Bearer ${jwt.sign(user, 'test-secret')}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    await withStore({}, async (state) => {
      const denied = [{ ...ADMIN, roles: ['Staff'] }, { ...ADMIN, roles: ['Professor'] }, { id: STUDENT, school_id: SCHOOL, role: 'student' }];
      for (const user of denied) {
        for (const path of ['/paid', '/x/manual-payment', '/x/manual-payment/reverse']) {
          assert.equal((await call(path, user, paid())).status, 403);
        }
      }
      assert.equal((await call('/paid', null, paid())).status, 401);
      assert.equal(state.invoices.length, 0);

      const created = await call('/paid', ADMIN, paid());
      assert.equal(created.status, 201);
      assert.equal(created.body.invoice.status, 'paid');
      const repeated = await call('/paid', ADMIN, paid());
      assert.equal(repeated.status, 409);
      assert.equal(repeated.body.code, 'COMPETENCE_ALREADY_PAID');
      const boleto = await call('/', ADMIN, charge(`${NEXT}-01`));
      assert.equal(boleto.status, 409);
      assert.equal(boleto.body.code, 'COMPETENCE_ALREADY_PAID');
      assert.deepEqual(state.gatewayCalls, []);
    });
  } finally {
    await new Promise((resolve) => { server.close(resolve); });
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret;
  }
});

test('billing-context diz se o próximo ano vem de rematrícula aprovada ou de matrícula', async () => {
  const Enrollment = require('../../api/models/enrollment.model');
  const Adhesion = require('../../api/models/earlyPaymentAdhesion.model');
  const Request = require('../../api/models/reEnrollmentRequest.model');
  const originals = [[Enrollment, 'findOne'], [Request, 'findOne'], [Adhesion, 'find']]
    .map(([model, key]) => [model, key, model[key]]);
  let approved = { monthlyFeeSnapshotCents: 60000, targetGradeName: '4º Ano' };
  let nextEnrollment = null;
  Enrollment.findOne = ({ academicYear }) => query(academicYear === NEXT ? nextEnrollment : { agreedFee: 560 });
  Request.findOne = () => query(approved);
  Adhesion.find = () => query([]);
  try {
    const withRequest = await competenceService.billingContext(SCHOOL, STUDENT);
    assert.equal(withRequest.years[1].reEnrollmentApproved, true);
    assert.equal(withRequest.years[1].valueCents, 60000);

    approved = null;
    nextEnrollment = { agreedFee: 610, class: { name: '4º Ano A', grade: '4º Ano' } };
    const withEnrollment = await competenceService.billingContext(SCHOOL, STUDENT);
    assert.equal(withEnrollment.years[1].reEnrollmentApproved, false);

    nextEnrollment = null;
    assert.equal((await competenceService.billingContext(SCHOOL, STUDENT)).years.length, 1);
  } finally {
    originals.forEach(([model, key, value]) => { model[key] = value; });
  }
});
