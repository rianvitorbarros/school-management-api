const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const School = require('../../api/models/school.model');
const Student = require('../../api/models/student.model');
const Tutor = require('../../api/models/tutor.model');
const Invoice = require('../../api/models/invoice.model');
const Enrollment = require('../../api/models/enrollment.model');
const FiscalDocument = require('../../api/models/fiscalDocument.model');
const service = require('../../api/services/fiscalDocument.service');

const id = () => new mongoose.Types.ObjectId();
const VALID_CPF = '52998224725';

/** Imita a cadeia do mongoose (select/populate/sort/lean...) e resolve com `value`. */
function chain(value) {
  const proxy = new Proxy(function noop() {}, {
    get(_target, prop) {
      if (prop === 'then') return (resolve, reject) => Promise.resolve(typeof value === 'function' ? value() : value).then(resolve, reject);
      return () => proxy;
    },
  });
  return proxy;
}

function fixture() {
  const schoolId = id();
  const studentId = id();
  const motherId = id();
  const fatherId = id();
  const paidNov = { _id: id(), student: studentId, description: 'Mensalidade Novembro - Ana', value: 85000, status: 'paid', dueDate: new Date('2026-11-10T12:00:00Z'), paidAt: new Date('2026-11-08T12:00:00Z') };
  const paidOct = { _id: id(), student: studentId, description: 'Mensalidade Outubro - Ana', value: 90000, paidAmount: 85000, status: 'paid', dueDate: new Date('2026-10-10T12:00:00Z') };
  const openDec = { _id: id(), student: studentId, description: 'Mensalidade Dezembro - Ana', value: 85000, status: 'pending', dueDate: new Date('2026-12-10T12:00:00Z') };
  const uniform = { _id: id(), student: studentId, description: 'Uniforme', value: 12000, status: 'paid', dueDate: new Date('2026-03-10T12:00:00Z') };
  return {
    schoolId,
    studentId,
    motherId,
    fatherId,
    invoices: { paidNov, paidOct, openDec, uniform },
    school: {
      _id: schoolId,
      name: 'Escola Teste',
      legalName: 'Escola Teste Ltda',
      cnpj: '11222333000181',
      municipalRegistration: '123',
      address: { street: 'Rua B', number: '1', neighborhood: 'Centro', city: 'Parauapebas', state: 'PA', zipCode: '68515000' },
      fiscalConfig: { environment: 'homologation', provider: 'simulated', rules: { billableCategories: ['tuition', 'enrollment', 'negotiation', 'other'] } },
    },
    student: {
      _id: studentId,
      fullName: 'Ana Clara Oliveira',
      gender: 'Feminino',
      financialResp: 'TUTOR',
      financialTutorId: motherId,
      tutors: [{ tutorId: motherId, relationship: 'Mãe' }, { tutorId: fatherId, relationship: 'Pai' }],
      address: { street: 'Rua A', neighborhood: 'Centro', city: 'Parauapebas', state: 'PA', cep: '68515-000' },
    },
    tutors: [
      { _id: motherId, fullName: 'Maria Oliveira', cpf: '529.982.247-25', email: 'maria@example.com', phoneNumber: '94999990000', address: { street: 'Rua A', number: '120', neighborhood: 'Centro', city: 'Parauapebas', state: 'PA', cep: '68515-000' } },
      { _id: fatherId, fullName: 'Joao Oliveira', cpf: '', address: { street: 'Rua A', neighborhood: 'Centro', city: 'Parauapebas', state: 'PA', cep: '' } },
    ],
    enrollments: [{ academicYear: 2026, class: { name: '2º Ano A' } }],
  };
}

async function withStubs(data, fn, { activeDocs = [], onCreate } = {}) {
  const originals = {
    schoolFindById: School.findById,
    schoolUpdate: School.findByIdAndUpdate,
    studentFindOne: Student.findOne,
    tutorFind: Tutor.find,
    invoiceFind: Invoice.find,
    enrollmentFind: Enrollment.find,
    docFind: FiscalDocument.find,
    docCreate: FiscalDocument.create,
    docFindOne: FiscalDocument.findOne,
  };
  let simulated = 0;
  const created = [];
  School.findById = () => chain(data.school);
  School.findByIdAndUpdate = () => chain(() => { simulated += 1; return { fiscalConfig: { numbering: { simulatedLast: simulated } } }; });
  Student.findOne = () => chain(data.student);
  Tutor.find = () => chain(data.tutors);
  Invoice.find = (filter) => chain(Object.values(data.invoices).filter((inv) => (filter._id
    ? filter._id.$in.map(String).includes(String(inv._id))
    : String(inv.student) === String(filter.student) && inv.dueDate >= filter.dueDate.$gte && inv.dueDate < filter.dueDate.$lt)));
  Enrollment.find = () => chain(data.enrollments);
  FiscalDocument.find = (filter = {}) => chain(filter.manualKeys
    ? activeDocs.filter((doc) => (doc.manualKeys || []).some((key) => filter.manualKeys.$in.includes(key)))
    : activeDocs.filter((doc) => !filter.invoices || (doc.invoices || []).some((inv) => filter.invoices.$in.map(String).includes(String(inv)))));
  FiscalDocument.create = async (payload) => {
    if (onCreate) onCreate(payload);
    const doc = new FiscalDocument(payload);
    doc.save = async () => doc;
    created.push(doc);
    return doc;
  };
  FiscalDocument.findOne = (filter) => chain(created.find((doc) => String(doc._id) === String(filter._id)) || null);
  try {
    await fn({ created });
  } finally {
    School.findById = originals.schoolFindById;
    School.findByIdAndUpdate = originals.schoolUpdate;
    Student.findOne = originals.studentFindOne;
    Tutor.find = originals.tutorFind;
    Invoice.find = originals.invoiceFind;
    Enrollment.find = originals.enrollmentFind;
    FiscalDocument.find = originals.docFind;
    FiscalDocument.create = originals.docCreate;
    FiscalDocument.findOne = originals.docFindOne;
  }
}

test('previa: responsavel financeiro, valores e uma nota por mensalidade', async () => {
  const data = fixture();
  await withStubs(data, async () => {
    const result = await service.preview(String(data.schoolId), {
      studentId: String(data.studentId),
      invoiceIds: [String(data.invoices.paidNov._id), String(data.invoices.paidOct._id)],
    });
    assert.equal(result.canIssue, true);
    assert.equal(result.taker.name, 'Maria Oliveira');
    assert.equal(result.taker.cpf, VALID_CPF);
    assert.equal(result.taker.address.zipCode, '68515000');
    assert.equal(result.documents.length, 2);
    // ordenadas pelo vencimento: outubro primeiro
    assert.equal(result.documents[0].competence, '2026-10');
    assert.equal(result.documents[0].amountCents, 85000);
    assert.equal(result.documents[0].discountCents, 5000);
    assert.match(result.documents[0].description, /mensalidade de outubro de 2026 da aluna Ana Clara Oliveira, 2º Ano A/);
    assert.match(result.documents[0].description, /Desconto concedido: R\$ 50,00/);
    assert.equal(result.totalAmountCents, 170000);
    assert.equal(result.issuer.legalName, 'Escola Teste Ltda');
    assert.equal(result.service.series, '1');
  });
});

test('previa agrupada: uma nota com as duas mensalidades', async () => {
  const data = fixture();
  await withStubs(data, async () => {
    const result = await service.preview(String(data.schoolId), {
      studentId: String(data.studentId),
      invoiceIds: [String(data.invoices.paidNov._id), String(data.invoices.paidOct._id)],
      grouping: 'per_request',
    });
    assert.equal(result.documents.length, 1);
    assert.equal(result.documents[0].amountCents, 170000);
    assert.equal(result.documents[0].competence, '2026-11');
    assert.match(result.documents[0].description, /às mensalidades de outubro e novembro de 2026 da aluna/);
  });
});

test('previa bloqueia mensalidade em aberto, uniforme e nota repetida', async () => {
  const data = fixture();
  const activeDocs = [{ _id: id(), invoices: [data.invoices.paidNov._id], number: 'SIM-000001', status: 'issued' }];
  await withStubs(data, async () => {
    const result = await service.preview(String(data.schoolId), {
      studentId: String(data.studentId),
      invoiceIds: [data.invoices.paidNov._id, data.invoices.openDec._id, data.invoices.uniform._id].map(String),
    });
    assert.equal(result.canIssue, false);
    const codes = result.invoiceIssues.map((issue) => issue.code).sort();
    assert.deepEqual(codes, ['INVOICE_ALREADY_HAS_DOCUMENT', 'INVOICE_CATEGORY_NOT_BILLABLE', 'INVOICE_NOT_PAID']);
  }, { activeDocs });
});

test('previa com o pai como tomador aponta CPF e CEP faltando', async () => {
  const data = fixture();
  await withStubs(data, async () => {
    const result = await service.preview(String(data.schoolId), {
      studentId: String(data.studentId),
      invoiceIds: [String(data.invoices.paidNov._id)],
      takerTutorId: String(data.fatherId),
    });
    assert.equal(result.canIssue, false);
    assert.deepEqual(result.takerIssues.map((issue) => issue.code), ['TAKER_CPF_MISSING', 'TAKER_ZIPCODE_MISSING']);
    await assert.rejects(
      service.preview(String(data.schoolId), { studentId: String(data.studentId), invoiceIds: [String(data.invoices.paidNov._id)], takerTutorId: String(id()) }),
      (error) => error.code === 'FISCAL_TAKER_NOT_LINKED'
    );
  });
});

test('emissao no ambiente de testes gera numero SIM e registra quem pediu', async () => {
  const data = fixture();
  const actorId = String(id());
  await withStubs(data, async ({ created }) => {
    const result = await service.issue({ schoolId: String(data.schoolId), actorId }, {
      studentId: String(data.studentId),
      invoiceIds: [String(data.invoices.paidNov._id), String(data.invoices.paidOct._id)],
      request: { requesterType: 'mother', channel: 'whatsapp', note: 'Para declaracao do IR' },
      delivery: { channels: ['email', 'whatsapp', 'invalido'] },
    });
    assert.equal(result.documents.length, 2);
    assert.equal(result.conflicts.length, 0);
    const [first, second] = result.documents;
    assert.equal(first.status, 'issued');
    assert.equal(first.number, 'SIM-000001');
    assert.equal(second.number, 'SIM-000002');
    assert.equal(first.isSimulation, true);
    assert.equal(first.taker.cpf, '***.982.247-**');
    assert.equal(first.request.channel, 'whatsapp');
    assert.deepEqual(first.delivery.channels, ['email', 'whatsapp']);
    assert.equal(first.delivery.status, 'pending');
    assert.deepEqual(first.events.map((event) => event.type), ['requested', 'delivery_requested', 'sent_to_provider', 'issued']);
    assert.match(created[0].xml, /Documento de teste sem valor fiscal/);
    assert.equal(created[0].taker.cpf, VALID_CPF);
  });
});

test('emissao recusa quando ha pendencias', async () => {
  const data = fixture();
  await withStubs(data, async ({ created }) => {
    await assert.rejects(
      service.issue({ schoolId: String(data.schoolId), actorId: String(id()) }, {
        studentId: String(data.studentId),
        invoiceIds: [String(data.invoices.openDec._id)],
      }),
      (error) => error.code === 'FISCAL_CANNOT_ISSUE' && error.status === 422 && error.blockingReasons.length === 1
    );
    assert.equal(created.length, 0);
  });
});

test('emissao em producao com emissor de testes e bloqueada antes de gravar', async () => {
  const data = fixture();
  data.school.fiscalConfig.environment = 'production';
  await withStubs(data, async ({ created }) => {
    await assert.rejects(
      service.issue({ schoolId: String(data.schoolId), actorId: String(id()) }, {
        studentId: String(data.studentId),
        invoiceIds: [String(data.invoices.paidNov._id)],
      }),
      (error) => error.code === 'FISCAL_CANNOT_ISSUE'
    );
    assert.equal(created.length, 0);
  });
});

test('rotas: secretaria emite, mas so a direcao altera a configuracao', async () => {
  process.env.JWT_SECRET = 'fiscal-routes-isolated-secret';
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/fiscal', require('../../api/routes/fiscal.routes'));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/fiscal`;
  const data = fixture();
  const token = (roles) => jwt.sign({ id: String(id()), school_id: String(data.schoolId), roles }, process.env.JWT_SECRET);
  const call = (path, roles, method = 'GET', body) => fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token(roles)}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  try {
    await withStubs(data, async () => {
      const denied = await call('/config', ['Staff'], 'PATCH', { taxation: { issRate: 2 } });
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).code, 'FISCAL_PERMISSION_DENIED');

      const professor = await call('/documents?studentId=' + data.studentId, ['Professor']);
      assert.equal(professor.status, 403);

      const preview = await call('/documents/preview', ['Staff'], 'POST', {
        studentId: String(data.studentId),
        invoiceIds: [String(data.invoices.paidNov._id)],
      });
      assert.equal(preview.status, 200);
      assert.equal((await preview.json()).canIssue, true);

      const config = await call('/config', ['Staff']);
      assert.equal(config.status, 200);
      const body = await config.json();
      assert.equal(body.environment, 'homologation');
      assert.equal(body.readiness.canIssueSimulation, true);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cancelamento exige motivo e libera a mensalidade', async () => {
  const data = fixture();
  const ctx = { schoolId: String(data.schoolId), actorId: String(id()) };
  await withStubs(data, async ({ created }) => {
    const { documents } = await service.issue(ctx, { studentId: String(data.studentId), invoiceIds: [String(data.invoices.paidNov._id)] });
    await assert.rejects(service.cancel(ctx, documents[0].id, { reason: 'erro' }), (e) => e.code === 'FISCAL_CANCEL_REASON_REQUIRED');
    const canceled = await service.cancel(ctx, documents[0].id, { reason: 'Responsavel pediu a nota em outro CPF' });
    assert.equal(canceled.status, 'canceled');
    assert.equal(created[0].active, false);
    assert.equal(canceled.cancellation.reason, 'Responsavel pediu a nota em outro CPF');
    await assert.rejects(service.cancel(ctx, documents[0].id, { reason: 'Responsavel pediu de novo, segunda vez' }), (e) => e.code === 'FISCAL_CANCEL_INVALID_STATUS');
  });
});

test('cancelamento recusado: nota de homologação é descartada, de produção não', async () => {
  const SimulatedFiscalProvider = require('../../api/gateways/fiscal/simulated.provider');
  const original = SimulatedFiscalProvider.prototype.cancel;
  SimulatedFiscalProvider.prototype.cancel = async () => ({ status: 'rejected', rejection: { message: 'E9999: recusado' } });
  try {
    const data = fixture();
    const ctx = { schoolId: String(data.schoolId), actorId: String(id()) };
    await withStubs(data, async ({ created }) => {
      const { documents } = await service.issue(ctx, { studentId: String(data.studentId), invoiceIds: [String(data.invoices.paidNov._id)] });
      created[0].environment = 'production';
      await assert.rejects(service.cancel(ctx, documents[0].id, { reason: 'Responsavel pediu a nota em outro CPF' }), (e) => e.code === 'FISCAL_CANCEL_REJECTED');
      assert.equal(created[0].active, true);

      created[0].environment = 'homologation';
      const canceled = await service.cancel(ctx, documents[0].id, { reason: 'Nota de teste, sera emitida em producao' });
      assert.equal(canceled.status, 'canceled');
      assert.equal(created[0].active, false);
      assert.ok(created[0].events.some((e) => e.type === 'cancel_rejected' && /E9999/.test(e.message)));
    });
  } finally {
    SimulatedFiscalProvider.prototype.cancel = original;
  }
});

test('nota recusada pelo emissor fica no historico e pode ser reenviada', async () => {
  const data = fixture();
  const ctx = { schoolId: String(data.schoolId), actorId: String(id()) };
  const Simulated = require('../../api/gateways/fiscal/simulated.provider');
  const originalIssue = Simulated.prototype.issue;
  let fail = true;
  Simulated.prototype.issue = async function issue(payload) {
    if (fail) return { status: 'rejected', rejection: { code: 'E160', message: 'CEP do tomador invalido' } };
    return originalIssue.call(this, payload);
  };
  try {
    await withStubs(data, async ({ created }) => {
      const { documents } = await service.issue(ctx, { studentId: String(data.studentId), invoiceIds: [String(data.invoices.paidNov._id)] });
      assert.equal(documents[0].status, 'rejected');
      assert.equal(documents[0].rejection.message, 'CEP do tomador invalido');
      assert.equal(created[0].active, false);
      fail = false;
      const retried = await service.retry(ctx, documents[0].id);
      assert.equal(retried.status, 'issued');
      assert.equal(retried.number, 'SIM-000001');
      assert.deepEqual(retried.events.map((e) => e.type), ['requested', 'sent_to_provider', 'rejected', 'retry_requested', 'sent_to_provider', 'issued']);
    });
  } finally {
    Simulated.prototype.issue = originalIssue;
  }
});

test('pago por fora: a gestao declara e a nota sai pelo valor recebido', async () => {
  const data = fixture();
  const canceled = { _id: id(), student: data.studentId, description: 'Mensalidade Setembro - Ana', value: 85000, status: 'canceled', dueDate: new Date('2026-09-10T12:00:00Z') };
  data.invoices.canceled = canceled;
  const externalPayments = [
    { invoiceId: String(data.invoices.openDec._id), paidAt: '2026-12-05', method: 'pix', note: 'Pix direto na conta da escola' },
    { invoiceId: String(canceled._id), paidAt: '2026-09-08', method: 'cash', amountCents: 80000 },
  ];
  const body = { studentId: String(data.studentId), invoiceIds: [String(data.invoices.openDec._id), String(canceled._id)], externalPayments };

  await withStubs(data, async ({ created }) => {
    // Secretaria nao pode declarar pagamento por fora.
    const staff = await service.preview(String(data.schoolId), body, { canManage: false });
    assert.equal(staff.canIssue, false);
    assert.deepEqual(staff.invoiceIssues.map((item) => item.code), ['EXTERNAL_PAYMENT_FORBIDDEN', 'EXTERNAL_PAYMENT_FORBIDDEN']);

    const manager = await service.preview(String(data.schoolId), body, { canManage: true });
    assert.equal(manager.canIssue, true);
    assert.deepEqual(manager.documents.map((doc) => doc.amountCents), [80000, 85000]);
    assert.equal(manager.documents[0].invoices[0].externalPayment.method, 'cash');
    assert.ok(manager.warnings.some((text) => /recebido por fora \(Pix direto\)/.test(text)));

    const result = await service.issue({ schoolId: String(data.schoolId), actorId: String(id()), canManage: true }, body);
    assert.equal(result.documents.length, 2);
    assert.equal(created[1].externalPayments[0].method, 'pix');
    assert.equal(created[1].externalPayments[0].note, 'Pix direto na conta da escola');
    assert.ok(created[1].events.some((event) => event.type === 'external_payment_declared'));
  });

  // Sem a declaracao, continua bloqueado com a explicacao.
  await withStubs(data, async () => {
    const result = await service.preview(String(data.schoolId), { ...body, externalPayments: undefined }, { canManage: true });
    assert.equal(result.invoiceIssues[0].code, 'INVOICE_NOT_PAID');
    assert.match(result.invoiceIssues[0].message, /pagou por fora/);
  });
  await assert.rejects(
    () => service.preview(String(data.schoolId), { ...body, externalPayments: [{ invoiceId: String(canceled._id) }] }, { canManage: true }),
    /data em que o pagamento/
  );
});

test('mes avulso: mes pago antes do sistema entra na nota so pela gestao', async () => {
  const data = fixture();
  const manualItems = [{ competence: '2026-01', amountCents: 40000, paidAt: '2026-01-08', method: 'cash', note: 'Pago na secretaria antes do sistema' }];
  const body = { studentId: String(data.studentId), invoiceIds: [String(data.invoices.paidNov._id)], manualItems, grouping: 'per_request' };

  await withStubs(data, async ({ created }) => {
    const staff = await service.preview(String(data.schoolId), body, { canManage: false });
    assert.equal(staff.canIssue, false);
    assert.equal(staff.invoiceIssues[0].code, 'MANUAL_ITEM_FORBIDDEN');

    const manager = await service.preview(String(data.schoolId), body, { canManage: true });
    assert.equal(manager.canIssue, true);
    const [draft] = manager.documents;
    assert.equal(draft.amountCents, 125000);
    assert.equal(draft.invoices[0].manual, true);
    assert.equal(draft.invoices[0].competence, '2026-01');
    assert.match(draft.description, /às mensalidades de janeiro e novembro de 2026 da aluna/);
    assert.ok(manager.warnings.some((text) => /antes de a escola usar o sistema/.test(text)));

    const result = await service.issue({ schoolId: String(data.schoolId), actorId: String(id()), canManage: true }, body);
    assert.equal(result.documents.length, 1);
    assert.deepEqual(created[0].invoices.map(String), [String(data.invoices.paidNov._id)]);
    assert.deepEqual([...created[0].manualKeys], ['2026-01:tuition']);
    assert.equal(created[0].manualItems[0].method, 'cash');
    assert.equal(created[0].manualItems[0].amountCents, 40000);
    assert.ok(created[0].events.some((event) => event.type === 'manual_item_declared'));
    assert.equal(created[0].externalPayments.length, 0);
  });

  // So o mes avulso (sem cobranca nenhuma) tambem pode.
  await withStubs(data, async () => {
    const only = await service.preview(String(data.schoolId), { studentId: String(data.studentId), invoiceIds: [], manualItems }, { canManage: true });
    assert.equal(only.canIssue, true);
    assert.equal(only.documents[0].amountCents, 40000);
  });

  // Mes que ja tem nota avulsa, ou que ja existe como cobranca, e bloqueado.
  await withStubs(data, async () => {
    const result = await service.preview(String(data.schoolId), { ...body, manualItems: [...manualItems, { competence: '2026-10', amountCents: 85000, paidAt: '2026-10-05', method: 'pix' }] }, { canManage: true });
    const codes = result.invoiceIssues.map((item) => item.code);
    assert.ok(codes.includes('MANUAL_ITEM_ALREADY_HAS_DOCUMENT'));
    assert.ok(codes.includes('MANUAL_ITEM_EXISTS_IN_SYSTEM'));
    assert.equal(result.canIssue, false);
  }, { activeDocs: [{ _id: id(), number: '130', invoices: [], manualKeys: ['2026-01:tuition'] }] });

  await assert.rejects(
    () => service.preview(String(data.schoolId), { ...body, manualItems: [{ competence: '2026-01', paidAt: '2026-01-08' }] }, { canManage: true }),
    /valor recebido no mês avulso/
  );
});

test('conferencia fiscal: Simples sem aliquota, codigo incoerente e CPF invalido', () => {
  const school = {
    municipalRegistration: '36721',
    address: { city: 'Parauapebas', state: 'PA' },
    fiscalConfig: { taxation: { taxRegime: 'simples_nacional', serviceListItem: '8.01', nationalTaxCode: '080201', nbsCode: '122012000', issRate: 0 } },
  };
  const checks = service.fiscalChecks(school, { cpf: '111.111.111-11', address: {} }, [{ competence: '2026-11', amountCents: 40000 }]);
  const byLabel = Object.fromEntries(checks.map((item) => [item.label, item]));
  assert.equal(byLabel.ISS.level, 'ok');
  assert.match(byLabel.ISS.detail, /DAS/);
  assert.equal(byLabel['Código de tributação nacional'].level, 'warning');
  assert.equal(byLabel['CPF do tomador'].level, 'error');
  assert.equal(byLabel['Município da escola (IBGE)'].detail, '1505536');
  assert.equal(byLabel['Endereço do tomador'].level, 'warning');

  const presumido = service.fiscalChecks({ ...school, fiscalConfig: { taxation: { taxRegime: 'lucro_presumido', nationalTaxCode: '080101', issRate: 7 } } }, { cpf: VALID_CPF }, []);
  assert.equal(presumido.find((item) => item.label === 'ISS').level, 'error');
});

test('previa em PDF: mesmos dados da nota, sem numero e com a tributacao', async () => {
  const data = fixture();
  data.school.fiscalConfig = {
    ...data.school.fiscalConfig,
    provider: 'national',
    taxation: { taxRegime: 'simples_nacional', serviceListItem: '8.01', nationalTaxCode: '080101', nbsCode: '122012000', issRate: 0 },
    numbering: { series: '1', nextNumber: 125 },
  };
  await withStubs(data, async () => {
    const { pdf, fileName } = await service.previewPdf(String(data.schoolId), {
      studentId: String(data.studentId),
      invoiceIds: [String(data.invoices.paidNov._id)],
    });
    assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    assert.equal(fileName, 'previa-nfse-2026-11.pdf');
  });
  // O XML da previa traz o que o PDF mostra.
  const { NationalFiscalProvider } = require('../../api/gateways/fiscal/national/national.provider');
  const danfse = require('../../api/gateways/fiscal/national/danfse');
  const provider = new NationalFiscalProvider({ ...data.school, fiscalConfig: { ...data.school.fiscalConfig, provider: 'national', taxation: { taxRegime: 'simples_nacional', nationalTaxCode: '080101', nbsCode: '122012000' }, numbering: { series: '1', nextNumber: 125 } } });
  const extracted = danfse.extract(provider.previewXml({ series: '1', competence: '2026-11', taker: { name: 'Maria', cpf: VALID_CPF }, description: 'Mensalidade', amountCents: 85000 }));
  assert.equal(extracted.number, '');
  assert.equal(extracted.dpsNumber, '125');
  assert.equal(extracted.values.service, '850.00');
  assert.equal(extracted.taxation.simplesOption, '3');
  assert.equal(extracted.taxation.nbsCode, '122012000');
  assert.equal(extracted.issuer.municipalRegistration, '123');
});
