const test = require('node:test');
const assert = require('node:assert/strict');

const service = require('../../api/services/reEnrollment.service');
const Invoice = require('../../api/models/invoice.model');
const ReEnrollmentPeriod = require('../../api/models/reEnrollmentPeriod.model');
const GuardianAccessLink = require('../../api/models/guardianAccessLink.model');

const schoolId = '507f1f77bcf86cd799439011';
const studentId = '507f1f77bcf86cd799439012';
const accountId = '507f1f77bcf86cd799439013';
const tutorId = '507f1f77bcf86cd799439014';

test('financial eligibility only queries overdue open invoices', async () => {
  const originalFind = Invoice.find;
  let filter;
  Invoice.find = (query) => { filter = query; return { select: () => ({ lean: async () => [] }) }; };
  try {
    const result = await service._financialState(schoolId, studentId);
    assert.deepEqual(result, { blocked: false, count: 0 });
    assert.equal(filter.school_id, schoolId);
    assert.equal(filter.student, studentId);
    assert.ok(filter.dueDate.$lt instanceof Date);
    assert.deepEqual(filter.status.$nin, ['paid', 'canceled']);
  } finally { Invoice.find = originalFind; }
});

test('a matching overdue open invoice blocks re-enrollment', async () => {
  const originalFind = Invoice.find;
  Invoice.find = () => ({ select: () => ({ lean: async () => [{ _id: 'invoice-1' }] }) });
  try { assert.deepEqual(await service._financialState(schoolId, studentId), { blocked: true, count: 1 }); }
  finally { Invoice.find = originalFind; }
});

test('a closed period rejects guardian request before any enrollment mutation', async () => {
  const originalFindOne = ReEnrollmentPeriod.findOne;
  ReEnrollmentPeriod.findOne = () => ({ sort: async () => null });
  try {
    await assert.rejects(service.createGuardianRequest({ schoolId, accountId, tutorId, studentId }), (error) => error.code === 'RE_ENROLLMENT_PERIOD_CLOSED');
  } finally { ReEnrollmentPeriod.findOne = originalFindOne; }
});

test('a guardian without an active link cannot request for another student', async () => {
  const originalPeriod = ReEnrollmentPeriod.findOne;
  const originalLink = GuardianAccessLink.findOne;
  ReEnrollmentPeriod.findOne = () => ({ sort: async () => ({ _id: '507f1f77bcf86cd799439015', academicYearFrom: 2026, academicYearTo: 2027 }) });
  GuardianAccessLink.findOne = () => ({ lean: async () => null });
  try {
    await assert.rejects(service.createGuardianRequest({ schoolId, accountId, tutorId, studentId }), (error) => error.code === 'GUARDIAN_STUDENT_FORBIDDEN');
  } finally { ReEnrollmentPeriod.findOne = originalPeriod; GuardianAccessLink.findOne = originalLink; }
});

test('readiness is safely incomplete when no period is configured', async () => {
  const originalFindOne = ReEnrollmentPeriod.findOne;
  ReEnrollmentPeriod.findOne = () => ({ sort: () => ({ lean: async () => null }) });
  try {
    const result = await service.readiness(schoolId);
    assert.equal(result.periodConfigured, false);
    assert.equal(result.ready, false);
    assert.equal(result.issues[0].code, 'PERIOD_NOT_CONFIGURED');
  } finally { ReEnrollmentPeriod.findOne = originalFindOne; }
});

test('a class above a final-grade rule is reported (8º final, 9º ano opened)', () => {
  const { targetClassesAfterFinalGrade } = require('../../api/services/reEnrollment.service');
  const progressions = [
    { level: 'Ensino Fundamental II', fromGrade: '7º Ano', toGrade: '8º Ano', progressionType: 'NEXT_GRADE' },
    { level: 'Ensino Fundamental II', fromGrade: '8º Ano', progressionType: 'TERMINAL' },
    { level: 'Educação Infantil', fromGrade: 'PERIODO', progressionType: 'TERMINAL' },
  ];
  const targetClasses = [
    { level: 'Ensino Fundamental II', grade: '9', name: '9º ano A', shift: 'Matutino' },
    { level: 'Ensino Fundamental II', grade: '8° ANO', name: '8° ANO A', shift: 'Matutino' },
    { level: 'Ensino Fundamental I', grade: '9', name: 'Outro nível', shift: 'Matutino' },
    { level: 'Educação Infantil', grade: 'PERIODO', name: 'II PERIODO A', shift: 'Matutino' },
  ];
  assert.deepEqual(targetClassesAfterFinalGrade(progressions, targetClasses), [
    { level: 'Ensino Fundamental II', finalGrade: '8º Ano', grade: '9º Ano', classes: ['9º ano A'] },
  ]);
  const fixed = progressions.map((rule) => rule.fromGrade === '8º Ano'
    ? { ...rule, progressionType: 'NEXT_GRADE', toGrade: '9º Ano' } : rule)
    .concat({ level: 'Ensino Fundamental II', fromGrade: '9º Ano', progressionType: 'TERMINAL' });
  assert.deepEqual(targetClassesAfterFinalGrade(fixed, targetClasses), []);
});

test('readiness warns when the new 9º ano is behind an 8º ano final rule', async () => {
  const AcademicProgression = require('../../api/models/academicProgression.model');
  const Enrollment = require('../../api/models/enrollment.model');
  const Class = require('../../api/models/class.model');
  const FeePlan = require('../../api/models/academicMonthlyFeePlan.model');
  const originals = [ReEnrollmentPeriod.findOne, AcademicProgression.find, Enrollment.find, Class.find, FeePlan.find];
  ReEnrollmentPeriod.findOne = () => ({ sort: () => ({ lean: async () => ({ academicYearFrom: 2026, academicYearTo: 2027 }) }) });
  AcademicProgression.find = () => ({ lean: async () => [{ level: 'Ensino Fundamental II', fromGrade: '8º Ano', progressionType: 'TERMINAL', active: true }] });
  Enrollment.find = () => ({ populate: () => ({ lean: async () => [] }) });
  Class.find = () => ({ select: () => ({ lean: async () => [{ level: 'Ensino Fundamental II', grade: '9', name: '9º ano A', shift: 'Matutino' }] }) });
  FeePlan.find = () => ({ select: () => ({ lean: async () => [{ level: 'Ensino Fundamental II', grade: '9º Ano', shift: 'Matutino' }] }) });
  try {
    const result = await service.readiness(schoolId);
    const issue = result.issues.find((item) => item.code === 'TARGET_CLASS_AFTER_FINAL_GRADE');
    assert.ok(issue, JSON.stringify(result.issues));
    assert.equal(issue.severity, 'warning');
    assert.match(issue.message, /9º Ano .*9º ano A.*8º Ano está marcado como série final/);
    assert.equal(result.ready, true);
  } finally {
    [ReEnrollmentPeriod.findOne, AcademicProgression.find, Enrollment.find, Class.find, FeePlan.find] = originals;
  }
});
