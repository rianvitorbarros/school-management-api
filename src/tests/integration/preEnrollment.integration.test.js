/**
 * Pre-matricula contra um MongoDB de verdade: vagas, concorrencia e indices nao
 * aparecem em testes com mocks. Roda so com um banco descartavel:
 *   TEST_MONGO_URI=mongodb://127.0.0.1:27099/test_pre_enrollment node --test <este arquivo>
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const uri = process.env.TEST_MONGO_URI || '';
const enabled = /\/test_[\w-]+(\?|$)/.test(uri);
const suite = enabled ? test : test.skip;

const service = require('../../api/services/preEnrollment.service');
const reEnrollment = require('../../api/services/reEnrollment.service');
const publicReEnrollment = require('../../api/services/publicReEnrollment.service');
const enrollmentService = require('../../api/services/enrollment.service');
const occupancy = require('../../api/services/classOccupancy.service');
const competence = require('../../api/services/invoiceCompetence.service');
const { ensureReEnrollmentIndexes } = require('../../loaders/reEnrollmentIndexes');
const { currentAcademicYear } = require('../../api/utils/invoiceCompetence.util');
const M = Object.fromEntries(['school', 'class', 'enrollment', 'student', 'tutor', 'invoice', 'auditLog',
  'academicProgression', 'academicMonthlyFeePlan', 'reEnrollmentPeriod', 'reEnrollmentRequest', 'appNotification']
  .map((name) => [name, require(`../../api/models/${name}.model`)]));

const YEAR = currentAcademicYear();
const NEXT = YEAR + 1;
const LEVEL = 'Ensino Fundamental II';
const actorId = new mongoose.Types.ObjectId();
const oid = () => new mongoose.Types.ObjectId();
let schoolId;

test.before(async () => {
  if (!enabled) return;
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();
  await Promise.all([M.enrollment.init(), M.class.init(), M.reEnrollmentRequest.init()]);
  await ensureReEnrollmentIndexes();
});
test.after(async () => {
  if (!enabled) return;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const makeClass = (name, grade, extra = {}) => M.class.create({
  school_id: schoolId, name, grade, level: LEVEL, shift: 'Matutino', schoolYear: NEXT, monthlyFee: 500, capacity: 30, status: 'Planejada', ...extra,
});

async function makeStudent(fullName, classDoc, extra = {}) {
  const tutor = oid();
  await M.tutor.collection.insertOne({ _id: tutor, fullName: `Mãe de ${fullName}`, school_id: schoolId });
  const _id = oid();
  await M.student.collection.insertOne({
    _id, fullName, school_id: schoolId, isActive: true, birthDate: new Date('2012-01-01'), financialResp: 'TUTOR',
    financialTutorId: tutor, tutors: [{ tutorId: tutor, relationship: 'Mãe' }], academicHistory: [], ...extra,
  });
  const enrollment = await M.enrollment.create({ student: _id, class: classDoc._id, academicYear: classDoc.schoolYear, school_id: schoolId, agreedFee: 480 });
  return { _id, tutor, enrollment };
}

/** Escola nova por teste: 8º A deste ano e turmas de 8º e 9º do proximo. */
async function scenario({ seats = 30 } = {}) {
  schoolId = oid();
  await M.school.collection.insertOne({ _id: schoolId, name: 'Escola Teste', educationModel: 'regular' });
  const eighth = await makeClass('8º ano A', '8º Ano', { schoolYear: YEAR, status: 'Ativa' });
  const [ninthA, ninthB, eighthNext] = await Promise.all([
    makeClass('9º ano A', '9º Ano', { capacity: seats }), makeClass('9º ano B', '9', { shift: 'Vespertino' }), makeClass('8º ano A', '8º Ano'),
  ]);
  await M.academicProgression.create([
    { school_id: schoolId, level: LEVEL, fromGrade: '8º Ano', toGrade: '9º Ano' },
    { school_id: schoolId, level: LEVEL, fromGrade: '9º Ano', progressionType: 'TERMINAL' },
  ]);
  const period = await M.reEnrollmentPeriod.create({
    school_id: schoolId, academicYearFrom: YEAR, academicYearTo: NEXT, status: 'OPEN',
    startDate: new Date(Date.now() - 864e5), endDate: new Date(Date.now() + 30 * 864e5),
  });
  return { eighth, ninthA, ninthB, eighthNext, period };
}

const publishFee = (shift = 'Matutino', cents = 62000) => M.academicMonthlyFeePlan.collection.insertOne({
  school_id: schoolId, academicYear: NEXT, level: LEVEL, grade: '9º Ano', shift, publishedCents: cents, publishedAt: new Date(), publishedVersion: 1,
});
const confirm = (student, classDoc, extra = {}) => service.confirm({
  schoolId, actorId, studentId: String(student._id), targetYear: NEXT, targetClassId: String(classDoc._id), canChooseOtherGrade: true, ...extra,
});
const cancel = (student, extra = {}) => service.cancel({ schoolId, actorId, studentId: String(student._id), targetYear: NEXT, ...extra });
const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };
const guardianRequest = (student, { eighth, period }, extra = {}) => M.reEnrollmentRequest.create({
  school_id: schoolId, studentId: student._id, studentNameSnapshot: 'Aluno', guardianId: student.tutor, guardianNameSnapshot: 'Mãe',
  currentEnrollmentId: student.enrollment._id, academicYearFrom: YEAR, academicYearTo: NEXT, currentClassId: eighth._id,
  currentClassSnapshot: { name: '8º ano A' }, targetGradeName: '9º Ano', targetLevelName: LEVEL, targetShiftName: 'Matutino',
  periodId: period._id, financialStatusAtRequest: 'CLEAR', monthlyFeeSnapshotCents: 62000, pricingAcademicYear: NEXT, pricingVersionId: oid(), ...extra,
});

/** Tudo que nao pode mudar no ano atual. */
const currentYearSnapshot = async (student) => JSON.stringify([
  await M.enrollment.find({ student: student._id, academicYear: YEAR }).lean(),
  await M.invoice.find({ student: student._id, competence: { $regex: `^${YEAR}` } }).lean(),
  await M.student.findById(student._id).lean(),
]);

suite('8º ano sem rematrícula: sugere só o 9º ano, com o turno do aluno primeiro', async () => {
  const { eighth, ninthB } = await scenario();
  await publishFee();
  const student = await makeStudent('Aluno Um', eighth);
  await makeStudent('Já no nono', ninthB);
  const result = await service.options(schoolId, String(student._id), { canChooseOtherGrade: true });
  assert.equal(result.state, 'NONE');
  assert.equal(result.targetYear, NEXT);
  assert.deepEqual([result.suggestion.kind, result.suggestion.grade, result.suggestion.resultClosed], ['NEXT', '9º Ano', false]);
  const suggested = result.classes.filter((item) => item.suggested);
  assert.deepEqual(suggested.map((item) => [item.name, item.sameShift, item.occupied, item.available]), [['9º ano A', true, 0, 30], ['9º ano B', false, 1, 29]]);
  assert.deepEqual([suggested[0].monthlyFeeCents, suggested[0].feePublished], [62000, true]);
  assert.equal(result.guardians[0].financial, true);
});

suite('confirmar: ficha, Rematrículas, Ocupação e cobrança do próximo ano ficam iguais', async () => {
  const { eighth, ninthA } = await scenario();
  await publishFee();
  const student = await makeStudent('Aluno Um', eighth);
  await M.invoice.collection.insertOne({ school_id: schoolId, student: student._id, competence: `${YEAR}-11`, status: 'pending', value: 48000, dueDate: new Date(Date.now() - 20 * 864e5) });
  const before = await currentYearSnapshot(student);
  const invoices = await M.invoice.countDocuments({});

  await assert.rejects(competence.assertYearAllowed({ schoolId, studentId: student._id, year: NEXT }));
  const result = await confirm(student, ninthA, { notes: 'Pediu manhã' });

  assert.equal(result.state, 'APPROVED');
  assert.equal(result.target.class.name, '9º ano A');
  const [listed] = await reEnrollment.listAdminRequests(schoolId, {});
  assert.deepEqual([listed.status, listed.origin, listed.targetClassSnapshot.name, listed.notes], ['APPROVED', 'SCHOOL', '9º ano A', 'Pediu manhã']);
  const panel = await occupancy.load(schoolId, NEXT);
  const row = panel.rows.find((item) => item.id === String(ninthA._id));
  assert.deepEqual([row.confirmed, row.approved, row.available], [1, 0, 29]);
  const options = await service.options(schoolId, String(student._id));
  const reserved = options.classes.find((item) => item.selected);
  assert.deepEqual([reserved.name, reserved.available], ['9º ano A', row.available]);

  await competence.assertYearAllowed({ schoolId, studentId: student._id, year: NEXT });
  const billing = await competence.billingContext(schoolId, student._id);
  assert.deepEqual([billing.years[1].className, billing.years[1].valueCents], ['9º ano A', 62000]);

  assert.equal(await currentYearSnapshot(student), before, 'dados do ano atual intactos');
  assert.equal(await M.invoice.countDocuments({}), invoices, 'nenhuma cobrança criada');
  assert.equal(await M.appNotification.countDocuments({}), 0, 'nenhum aviso aos pais');
  const [log] = await M.auditLog.find({ school: schoolId }).lean();
  assert.deepEqual([String(log.actor), log.action, log.reason, log.changes.current.targetClass.name], [String(actorId), 'CREATE', 'PRE_ENROLLMENT_CONFIRMED', '9º ano A']);
});

suite('última vaga com 10 confirmações simultâneas: só um aluno entra', async () => {
  const { eighth, ninthA } = await scenario({ seats: 3 });
  await makeStudent('Ocupa 1', ninthA);
  await makeStudent('Ocupa 2', ninthA);
  const students = await Promise.all(Array.from({ length: 10 }, (_, i) => makeStudent(`Disputa ${i}`, eighth)));
  const results = await Promise.allSettled(students.map((student) => confirm(student, ninthA)));
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  results.filter((item) => item.status === 'rejected').forEach((item) => code('TARGET_CLASS_FULL')(item.reason));
  assert.equal(await M.enrollment.countDocuments({ class: ninthA._id }), 3);
  assert.equal(await M.reEnrollmentRequest.countDocuments({ school_id: schoolId }), 1);
});

suite('última vaga disputada pela ficha, pela aba Rematrículas e pela matrícula comum', async () => {
  const ctx = await scenario({ seats: 1 });
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((name) => makeStudent(name, ctx.eighth)));
  const request = await guardianRequest(b, ctx);
  const results = await Promise.allSettled([
    confirm(a, ctx.ninthA),
    reEnrollment.approveRequest(request._id, schoolId, actorId, { targetClassId: ctx.ninthA._id }),
    enrollmentService.createEnrollment({ studentId: c._id, classId: ctx.ninthA._id }, schoolId),
  ]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1, JSON.stringify(results.map((r) => r.reason?.message)));
  assert.equal(await M.enrollment.countDocuments({ class: ctx.ninthA._id }), 1);
});

suite('o mesmo aluno confirmado 10 vezes ao mesmo tempo não duplica', async () => {
  const { eighth, ninthA } = await scenario();
  const student = await makeStudent('Aluno Um', eighth);
  await Promise.allSettled(Array.from({ length: 10 }, () => confirm(student, ninthA)));
  assert.equal(await M.enrollment.countDocuments({ student: student._id, academicYear: NEXT }), 1);
  assert.equal(await M.reEnrollmentRequest.countDocuments({ studentId: student._id }), 1);
  assert.equal(await M.auditLog.countDocuments({ school: schoolId }), 1);
});

suite('pedido enviado pelos pais é aprovado, não duplicado', async () => {
  const ctx = await scenario();
  const student = await makeStudent('Aluno Um', ctx.eighth);
  const request = await guardianRequest(student, ctx);
  assert.equal((await service.status(schoolId, String(student._id))).state, 'PENDING');
  await confirm(student, ctx.ninthB);
  const all = await M.reEnrollmentRequest.find({ studentId: student._id }).lean();
  assert.equal(all.length, 1);
  assert.deepEqual([String(all[0]._id), all[0].status, all[0].origin, all[0].targetClassSnapshot.name], [String(request._id), 'APPROVED', 'GUARDIAN_PORTAL', '9º ano B']);
  await assert.rejects(guardianRequest(student, ctx), (error) => error.code === 11000);
});

suite('rematrícula aprovada sem turma recebe a turma pela ficha', async () => {
  const ctx = await scenario();
  const student = await makeStudent('Aluno Um', ctx.eighth);
  await guardianRequest(student, ctx, { status: 'APPROVED' });
  const other = await makeStudent('Aluno Dois', ctx.eighth);
  await guardianRequest(other, ctx, { status: 'APPROVED' });
  const options = await service.options(schoolId, String(student._id));
  assert.deepEqual([options.state, options.waitingForClass], ['APPROVED_WITHOUT_CLASS', 1]);
  assert.equal((await confirm(student, ctx.ninthA)).state, 'APPROVED');
});

suite('trocar turma e cancelar devolvem a vaga certa', async () => {
  const { eighth, ninthA, ninthB } = await scenario();
  await publishFee();
  await publishFee('Vespertino', 62000);
  const student = await makeStudent('Aluno Um', eighth);
  const before = await currentYearSnapshot(student);
  const taken = async () => {
    const { rows } = await occupancy.load(schoolId, NEXT);
    return [ninthA, ninthB].map((item) => rows.find((row) => row.id === String(item._id)).confirmed);
  };
  await confirm(student, ninthA);
  assert.deepEqual(await taken(), [1, 0]);
  await assert.rejects(confirm(student, ninthB), code('PRE_ENROLLMENT_CHANGED'));
  await confirm(student, ninthB, { expectedClassId: String(ninthA._id) });
  assert.deepEqual(await taken(), [0, 1]);
  assert.equal((await cancel(student, { reason: 'Mudança de cidade' })).state, 'NONE');
  assert.deepEqual(await taken(), [0, 0]);
  assert.equal((await M.reEnrollmentRequest.findOne({ studentId: student._id })).status, 'CANCELLED');
  await assert.rejects(competence.assertYearAllowed({ schoolId, studentId: student._id, year: NEXT }));
  await confirm(student, ninthA);
  assert.deepEqual(await taken(), [1, 0]);
  assert.equal(await currentYearSnapshot(student), before);
  const events = (await M.auditLog.find({ school: schoolId }).sort({ createdAt: 1 }).lean()).map((item) => item.reason.split(':')[0]);
  assert.deepEqual(events, ['PRE_ENROLLMENT_CONFIRMED', 'PRE_ENROLLMENT_CLASS_CHANGED', 'PRE_ENROLLMENT_CANCELLED', 'PRE_ENROLLMENT_CONFIRMED']);
});

suite('cancelar com mensalidade do próximo ano exige confirmação e não apaga o pagamento', async () => {
  const { eighth, ninthA } = await scenario();
  const student = await makeStudent('Aluno Um', eighth);
  await confirm(student, ninthA);
  await M.invoice.collection.insertOne({ school_id: schoolId, student: student._id, competence: `${NEXT}-01`, status: 'paid', value: 60000, dueDate: new Date(Date.UTC(NEXT, 0, 10)) });
  await assert.rejects(cancel(student), (error) => { code('TARGET_YEAR_INVOICES')(error); assert.deepEqual(error.details, { paid: 1, open: 0 }); return true; });
  assert.equal((await service.status(schoolId, String(student._id))).state, 'APPROVED');
  await cancel(student, { acknowledgeInvoices: true });
  assert.equal(await M.invoice.countDocuments({ student: student._id, status: 'paid' }), 1);
});

suite('progressão: reprovado repete, última série avisa e outra série exige justificativa', async () => {
  const { eighth, ninthA, ninthB, eighthNext } = await scenario();
  const failed = await makeStudent('Reprovado', eighth, { academicHistory: [{ schoolYear: YEAR, finalResult: 'Reprovado' }] });
  const repeat = await service.options(schoolId, String(failed._id));
  assert.deepEqual([repeat.suggestion.kind, repeat.suggestion.grade, repeat.suggestion.resultClosed], ['REPEAT', '8º Ano', true]);
  assert.deepEqual(repeat.classes.filter((item) => item.suggested).map((item) => item.name), ['8º ano A']);

  const ninthNow = await makeClass('9º ano A', '9º Ano', { schoolYear: YEAR, status: 'Ativa' });
  const last = await makeStudent('Última série', ninthNow);
  assert.equal((await service.options(schoolId, String(last._id))).suggestion.kind, 'TERMINAL');

  const student = await makeStudent('Aluno Um', eighth);
  await assert.rejects(confirm(student, eighthNext, { canChooseOtherGrade: false, gradeChangeReason: 'x' }), code('OTHER_GRADE_FORBIDDEN'));
  await assert.rejects(confirm(student, eighthNext), code('GRADE_CHANGE_REASON_REQUIRED'));
  await confirm(student, eighthNext, { gradeChangeReason: 'Pedido da família' });
  assert.equal((await M.reEnrollmentRequest.findOne({ studentId: student._id })).gradeChangeReason, 'Pedido da família');
  await assert.rejects(confirm(student, eighth, { expectedClassId: String(eighthNext._id) }), code('INVALID_TARGET_CLASS'));
  assert.ok(ninthA && ninthB);
});

suite('fatura vencida não bloqueia a escola, mas segue bloqueando o pedido dos pais', async () => {
  const ctx = await scenario();
  await publishFee();
  const student = await makeStudent('Aluno Um', ctx.eighth);
  await M.invoice.collection.insertOne({ school_id: schoolId, student: student._id, competence: `${YEAR}-10`, status: 'pending', value: 48000, dueDate: new Date(Date.now() - 40 * 864e5) });
  assert.equal((await service.options(schoolId, String(student._id))).overdueInvoices, 1);
  const eligibility = await reEnrollment._buildEligibility({ schoolId, tutorId: student.tutor, studentId: student._id, period: ctx.period, verifiedTutor: true });
  assert.equal(eligibility.eligibility, 'FINANCIAL_BLOCK');
  const request = await guardianRequest(student, ctx);
  const { enrollment } = await reEnrollment.approveRequest(request._id, schoolId, actorId, { targetClassId: ctx.ninthA._id });
  assert.equal(String(enrollment.class), String(ctx.ninthA._id));
  assert.ok(publicReEnrollment);
});

suite('sem mensalidade publicada usa o valor da turma; desconto combinado sobrevive à troca', async () => {
  const { eighth, ninthA, ninthB } = await scenario();
  const student = await makeStudent('Aluno Um', eighth);
  const result = await confirm(student, ninthA);
  assert.equal(result.target.agreedFeeCents, 50000);
  await M.enrollment.updateOne({ _id: result.target.enrollmentId }, { agreedFee: 390 });
  const changed = await confirm(student, ninthB, { expectedClassId: String(ninthA._id) });
  assert.equal(changed.target.agreedFeeCents, 39000);
});

suite('falha ao gravar o pedido desfaz a matrícula criada', async () => {
  const { eighth, ninthA } = await scenario();
  const student = await makeStudent('Aluno Um', eighth);
  const original = M.reEnrollmentRequest.prototype.save;
  M.reEnrollmentRequest.prototype.save = async () => { throw new Error('queda'); };
  try { await assert.rejects(confirm(student, ninthA), /queda/); } finally { M.reEnrollmentRequest.prototype.save = original; }
  assert.equal(await M.enrollment.countDocuments({ student: student._id, academicYear: NEXT }), 0);
  assert.equal((await confirm(student, ninthA)).state, 'APPROVED');
});

suite('aluno de outra escola não é encontrado', async () => {
  const { eighth, ninthA } = await scenario();
  const student = await makeStudent('Aluno Um', eighth);
  await scenario();
  await assert.rejects(confirm(student, ninthA), code('STUDENT_NOT_FOUND'));
});
