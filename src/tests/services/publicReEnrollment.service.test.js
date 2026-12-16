const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || require('node:crypto').randomBytes(24).toString('hex');

const service = require('../../api/services/publicReEnrollment.service');
const reEnrollmentService = require('../../api/services/reEnrollment.service');
const School = require('../../api/models/school.model');
const Student = require('../../api/models/student.model');
const Tutor = require('../../api/models/tutor.model');
const Class = require('../../api/models/class.model');
const Enrollment = require('../../api/models/enrollment.model');
const ReEnrollmentRequest = require('../../api/models/reEnrollmentRequest.model');
const feePlans = require('../../api/services/academicMonthlyFeePlan.service');

const schoolId = '507f1f77bcf86cd799439011';
const studentId = '507f1f77bcf86cd799439012';
const tutorId = '507f1f77bcf86cd799439014';
const otherTutorId = '507f1f77bcf86cd799439016';
const period = { _id: '507f1f77bcf86cd799439015', academicYearFrom: 2026, academicYearTo: 2027, startDate: new Date('2026-11-01'), endDate: new Date('2027-01-20') };

function stub(target, key, value, restore) { const original = target[key]; target[key] = value; restore.push(() => { target[key] = original; }); }
function chain(result) {
  const query = { select: () => query, populate: () => query, sort: () => query, lean: async () => result };
  return query;
}
function withSchool(restore) {
  stub(School, 'findById', () => chain({ _id: schoolId, name: 'Escola Sossego da Mamãe' }), restore);
  stub(reEnrollmentService, '_openPeriod', async () => period, restore);
}

test('identify requires the full name of the child', async () => {
  const restore = []; service.resetAttempts();
  try {
    withSchool(restore);
    await assert.rejects(service.identify({ schoolId, studentName: 'Ana', ip: '1.1.1.1' }), (error) => error.code === 'INVALID_STUDENT_NAME');
  } finally { restore.reverse().forEach((fn) => fn()); }
});

test('identify lists guardians with only the last 3 CPF digits', async () => {
  const restore = []; service.resetAttempts();
  try {
    withSchool(restore);
    let filter;
    stub(Student, 'find', (query) => { filter = query; return chain([{ _id: studentId, fullName: 'Ana Clara Souza', tutors: [
      { relationship: 'Mãe', tutorId: { _id: tutorId, fullName: 'Mariana Souza', cpfNormalized: '12345678909' } },
      { relationship: 'Pai', tutorId: { _id: otherTutorId, fullName: 'Sem CPF', cpfNormalized: null } },
    ] }]); }, restore);
    const result = await service.identify({ schoolId, studentName: '  ana   clara SOUZA ', ip: '1.1.1.1' });
    assert.equal(filter.fullNameNormalized, undefined);
    assert.equal(filter.$or[0].fullNameNormalized, 'ana clara souza');
    assert.deepEqual(result, { student: { firstName: 'Ana' }, guardians: [{ studentId, tutorId, name: 'Mariana Souza', relationship: 'Mãe', cpfEnd: '909' }] });
    assert.ok(!JSON.stringify(result).includes('12345678909'));
  } finally { restore.reverse().forEach((fn) => fn()); }
});

test('identify answers not found without leaking anything', async () => {
  const restore = []; service.resetAttempts();
  try {
    withSchool(restore);
    stub(Student, 'find', () => chain([]), restore);
    await assert.rejects(service.identify({ schoolId, studentName: 'Pessoa Inexistente', ip: '1.1.1.1' }), (error) => error.code === 'STUDENT_NOT_FOUND' && error.statusCode === 404);
  } finally { restore.reverse().forEach((fn) => fn()); }
});

test('verify counts wrong CPFs and locks after the limit', async () => {
  const restore = []; service.resetAttempts();
  try {
    withSchool(restore);
    stub(Student, 'findOne', () => chain({ _id: studentId, tutors: [{ tutorId }] }), restore);
    stub(Tutor, 'findOne', () => chain({ _id: tutorId, cpfNormalized: '12345678909' }), restore);
    const lefts = [];
    for (let i = 0; i < service.MAX_VERIFY_ATTEMPTS; i += 1) {
      await assert.rejects(service.verify({ schoolId, studentId, tutorId, cpf: '111.111.111-11' }), (error) => { lefts.push(error.attemptsLeft); return error.statusCode === 401; });
    }
    assert.deepEqual(lefts, [4, 3, 2, 1, 0]);
    await assert.rejects(service.verify({ schoolId, studentId, tutorId, cpf: '123.456.789-09' }), (error) => error.code === 'TOO_MANY_ATTEMPTS' && error.statusCode === 429);
  } finally { restore.reverse().forEach((fn) => fn()); service.resetAttempts(); }
});

test('verify refuses a tutor who is not linked to the student', async () => {
  const restore = []; service.resetAttempts();
  try {
    withSchool(restore);
    stub(Student, 'findOne', () => chain({ _id: studentId, tutors: [{ tutorId: otherTutorId }] }), restore);
    stub(Tutor, 'findOne', () => chain({ _id: tutorId, cpfNormalized: '12345678909' }), restore);
    await assert.rejects(service.verify({ schoolId, studentId, tutorId, cpf: '12345678909' }), (error) => error.code === 'CPF_MISMATCH');
  } finally { restore.reverse().forEach((fn) => fn()); service.resetAttempts(); }
});

test('verify with the right CPF returns a school-scoped token', async () => {
  const restore = []; service.resetAttempts();
  try {
    withSchool(restore);
    stub(Student, 'findOne', () => chain({ _id: studentId, tutors: [{ tutorId }] }), restore);
    stub(Tutor, 'findOne', () => chain({ _id: tutorId, cpfNormalized: '12345678909' }), restore);
    stub(service, '_options', async (payload) => ({ eligibility: 'ELIGIBLE', payload }), restore);
    const result = await service.verify({ schoolId, studentId, tutorId, cpf: '123.456.789-09' });
    assert.equal(result.eligibility, 'ELIGIBLE');
    assert.deepEqual(service.decodeToken(result.token, schoolId).studentId, studentId);
    assert.throws(() => service.decodeToken(result.token, otherTutorId), (error) => error.code === 'SESSION_EXPIRED');
  } finally { restore.reverse().forEach((fn) => fn()); }
});

function eligibilityFixture(overrides = {}) {
  return {
    eligibility: 'ELIGIBLE',
    student: { _id: studentId, fullName: 'Ana Clara Souza' },
    guardian: { _id: tutorId, fullName: 'Mariana Souza' },
    currentEnrollment: { _id: '507f1f77bcf86cd799439020' },
    currentClass: { _id: '507f1f77bcf86cd799439021', name: '2º Ano A', level: 'Ensino Fundamental I', grade: '2º Ano', shift: 'Matutino' },
    suggestedNextGrade: { level: 'Ensino Fundamental I', grade: '3º Ano', shift: 'Matutino' },
    financial: { blocked: false, count: 0 },
    request: null,
    ...overrides,
  };
}
const fullClass = { _id: '507f1f77bcf86cd799439031', name: '3º Ano A', level: 'Ensino Fundamental I', grade: '3º Ano', shift: 'Matutino', capacity: 1 };
const openClass = { _id: '507f1f77bcf86cd799439032', name: '3º Ano B', level: 'Ensino Fundamental I', grade: '3º Ano', shift: 'Vespertino', capacity: 25 };

function withDestination(restore, eligibility = eligibilityFixture()) {
  withSchool(restore);
  stub(reEnrollmentService, '_buildEligibility', async (args) => { assert.equal(args.verifiedTutor, true); return eligibility; }, restore);
  stub(Class, 'find', () => chain([fullClass, openClass, { ...openClass, _id: '507f1f77bcf86cd799439033', grade: '4º Ano', name: '4º Ano A' }]), restore);
  stub(Enrollment, 'find', () => chain([{ class: fullClass._id }]), restore);
  stub(ReEnrollmentRequest, 'find', () => chain([]), restore);
  stub(feePlans, 'publishedForDestination', async () => ({ value: 890, cents: 89000, versionId: '507f1f77bcf86cd799439040', version: 1 }), restore);
  stub(Tutor, 'findById', () => chain({ cpfNormalized: '12345678909' }), restore);
}

test('options list only the next grade classes with seats and fee', async () => {
  const restore = [];
  try {
    withDestination(restore);
    const token = require('jsonwebtoken').sign({ schoolId, studentId, tutorId }, process.env.JWT_SECRET, { audience: 'public-re-enrollment', expiresIn: '5m' });
    const result = await service.options({ token, schoolId });
    assert.equal(result.eligibility, 'ELIGIBLE');
    assert.equal(result.guardian.maskedCpf, '***.***.*789-09');
    assert.deepEqual(result.classes.map((item) => [item.name, item.status, item.available, item.sameShift, item.monthlyFee]), [
      ['3º Ano A', 'FULL', 0, true, 890],
      ['3º Ano B', 'OPEN', 25, false, 890],
    ]);
  } finally { restore.reverse().forEach((fn) => fn()); }
});

test('submit refuses a full class and creates a PUBLIC_LINK request for an open one', async () => {
  const restore = [];
  try {
    withDestination(restore);
    let saved;
    stub(ReEnrollmentRequest.prototype, 'save', async function save() { saved = this; return this; }, restore);
    const token = require('jsonwebtoken').sign({ schoolId, studentId, tutorId }, process.env.JWT_SECRET, { audience: 'public-re-enrollment', expiresIn: '5m' });
    await assert.rejects(service.submit({ token, schoolId, targetClassId: fullClass._id }), (error) => error.code === 'TARGET_CLASS_FULL');
    const result = await service.submit({ token, schoolId, targetClassId: openClass._id });
    assert.equal(result.created, true);
    assert.equal(saved.origin, 'PUBLIC_LINK');
    assert.equal(String(saved.targetClassId), openClass._id);
    assert.equal(saved.targetShiftName, 'Vespertino');
    assert.equal(saved.monthlyFeeSnapshotCents, 89000);
    assert.match(result.protocol, /^RM2027-[0-9A-F]{6}$/);
  } finally { restore.reverse().forEach((fn) => fn()); }
});

test('submit is blocked by overdue invoices', async () => {
  const restore = [];
  try {
    withDestination(restore, eligibilityFixture({ eligibility: 'FINANCIAL_BLOCK', financial: { blocked: true, count: 2 } }));
    const token = require('jsonwebtoken').sign({ schoolId, studentId, tutorId }, process.env.JWT_SECRET, { audience: 'public-re-enrollment', expiresIn: '5m' });
    await assert.rejects(service.submit({ token, schoolId, targetClassId: openClass._id }), (error) => error.code === 'RE_ENROLLMENT_FINANCIAL_BLOCK');
  } finally { restore.reverse().forEach((fn) => fn()); }
});

test('the 2027 link preview uses the 1080x1080 illustrated art', async () => {
  const og = require('../../api/services/publicReEnrollmentOg.service');
  const buffer = await og.render({ schoolName: 'Escola Sossego da Mamãe', academicYear: 2027 });
  assert.equal(buffer[0], 0xff); assert.equal(buffer[1], 0xd8);
  const { loadImage } = require('@napi-rs/canvas');
  const image = await loadImage(buffer);
  assert.equal(image.width, 1080); assert.equal(image.height, 1080);
});

test('a year without art falls back to the drawn 1000x1000 layout', async () => {
  const og = require('../../api/services/publicReEnrollmentOg.service');
  const { loadImage } = require('@napi-rs/canvas');
  const image = await loadImage(await og.render({ schoolName: 'Escola Teste', academicYear: 2028 }));
  assert.equal(image.width, 1000); assert.equal(image.height, 1000);
});

test('the preview uses the school logo stored as a BSON Binary (lean query)', async () => {
  const { Binary } = require('mongodb');
  const { createCanvas } = require('@napi-rs/canvas');
  const og = require('../../api/services/publicReEnrollmentOg.service');
  const canvas = createCanvas(32, 32);
  canvas.getContext('2d').fillRect(0, 0, 32, 32);
  const jpeg = await canvas.encode('jpeg');
  const logo = await og.fetchSchoolLogo({ logo: { data: new Binary(jpeg), contentType: 'image/jpeg' } });
  assert.ok(logo);
  assert.equal(logo.width, 32);
});
