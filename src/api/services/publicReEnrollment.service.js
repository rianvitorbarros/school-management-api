// Public re-enrollment link (/rematricula/:schoolId).
// The guardian types the child's full name, picks one of the registered
// guardians (shown with the last 3 CPF digits) and confirms with that CPF.
// A short-lived token then allows listing the next-year classes and sending
// the same ReEnrollmentRequest the guardian app creates.
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const School = require('../models/school.model');
const Student = require('../models/student.model');
const Tutor = require('../models/tutor.model');
const Class = require('../models/class.model');
const Enrollment = require('../models/enrollment.model');
const ReEnrollmentRequest = require('../models/reEnrollmentRequest.model');
const reEnrollmentService = require('./reEnrollment.service');
const academicMonthlyFeePlanService = require('./academicMonthlyFeePlan.service');
const { normalizeName, normalizeCpf } = require('../utils/guardianAccess.util');
const { normalizeAcademicGrade: normalizeGrade } = require('../utils/academicGrade.util');

const TOKEN_AUDIENCE = 'public-re-enrollment';
const TOKEN_TTL = '20m';
const WINDOW_MS = 15 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;
const MAX_IDENTIFY_ATTEMPTS = 20;
const FEW_SEATS = 3;

function httpError(message, statusCode = 400, code = null, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function secret() {
  const value = process.env.PUBLIC_RE_ENROLLMENT_SECRET || process.env.JWT_SECRET;
  if (!value) throw httpError('Serviço indisponível.', 500, 'MISSING_SECRET');
  return value;
}

// In-memory sliding window. Enough for a single API instance; attempts reset
// on restart, which only makes the limit more lenient, never stricter.
const attempts = new Map();
function hit(key, max) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now - entry.start > WINDOW_MS) {
    attempts.set(key, { start: now, count: 1 });
    if (attempts.size > 20000) attempts.delete(attempts.keys().next().value);
    return { allowed: true, left: max - 1 };
  }
  entry.count += 1;
  return { allowed: entry.count <= max, left: Math.max(0, max - entry.count) };
}
function peek(key, max) {
  const entry = attempts.get(key);
  if (!entry || Date.now() - entry.start > WINDOW_MS) return { blocked: false, left: max };
  return { blocked: entry.count >= max, left: Math.max(0, max - entry.count) };
}
function resetAttempts() { attempts.clear(); }

function idOf(value) { return value?._id ? String(value._id) : value ? String(value) : null; }
function firstName(fullName) { return String(fullName || '').trim().split(/\s+/)[0] || ''; }
function escapeRegex(value) { return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function protocolOf(request) { return request ? `RM${request.academicYearTo}-${String(request._id).slice(-6).toUpperCase()}` : null; }
function maskedCpf(digits) { return digits ? `***.***.*${digits.slice(-5, -2)}-${digits.slice(-2)}` : null; }
function assertObjectId(value, message, code) {
  if (!value || !mongoose.isValidObjectId(value)) throw httpError(message, 400, code);
}

class PublicReEnrollmentService {
  async _school(schoolId) {
    assertObjectId(schoolId, 'Escola não encontrada.', 'SCHOOL_NOT_FOUND');
    const school = await School.findById(schoolId).select('name logoUrl logo.contentType contactPhone').lean();
    if (!school) throw httpError('Escola não encontrada.', 404, 'SCHOOL_NOT_FOUND');
    return school;
  }

  async _period(schoolId) {
    const period = await reEnrollmentService._openPeriod(schoolId);
    if (!period) throw httpError('A rematrícula online não está aberta nesta escola.', 409, 'RE_ENROLLMENT_PERIOD_CLOSED');
    return period;
  }

  async context(schoolId) {
    const school = await this._school(schoolId);
    const period = await reEnrollmentService._openPeriod(schoolId);
    return {
      school: {
        id: String(school._id),
        name: school.name,
        logoUrl: school.logoUrl || (school.logo?.contentType ? `/api/schools/${school._id}/logo` : null),
        contactPhone: school.contactPhone || null,
      },
      period: period ? { academicYearFrom: period.academicYearFrom, academicYearTo: period.academicYearTo, startDate: period.startDate, endDate: period.endDate } : null,
    };
  }

  async identify({ schoolId, studentName, ip }) {
    await this._school(schoolId);
    const limit = hit(`identify:${schoolId}:${ip || 'unknown'}`, MAX_IDENTIFY_ATTEMPTS);
    if (!limit.allowed) throw httpError('Muitas tentativas. Aguarde alguns minutos e tente novamente.', 429, 'TOO_MANY_ATTEMPTS');
    const normalized = normalizeName(studentName);
    if (!normalized || normalized.split(' ').length < 2) throw httpError('Digite o nome completo da criança.', 400, 'INVALID_STUDENT_NAME');
    await this._period(schoolId);
    const students = await Student.find({
      school_id: schoolId,
      isActive: true,
      $or: [
        { fullNameNormalized: normalized },
        { fullName: { $regex: `^\\s*${escapeRegex(String(studentName).trim()).replace(/\s+/g, '\\s+')}\\s*$`, $options: 'i' } },
      ],
    }).select('fullName tutors').populate('tutors.tutorId', 'fullName cpf cpfNormalized').lean();
    if (!students.length) {
      throw httpError('Não encontramos uma criança com esse nome. Confira se digitou o nome completo, como no cadastro da escola.', 404, 'STUDENT_NOT_FOUND');
    }
    const guardians = [];
    for (const student of students) {
      for (const link of student.tutors || []) {
        const tutor = link.tutorId;
        const cpf = tutor?.cpfNormalized || normalizeCpf(tutor?.cpf);
        if (!tutor?._id || !cpf) continue;
        guardians.push({
          studentId: String(student._id),
          tutorId: String(tutor._id),
          name: tutor.fullName || '',
          relationship: link.relationship || 'Responsável',
          cpfEnd: cpf.slice(-3),
        });
      }
    }
    if (!guardians.length) {
      throw httpError('Nenhum responsável com CPF cadastrado para esta criança. Fale com a secretaria da escola.', 409, 'NO_GUARDIAN_WITH_CPF');
    }
    return { student: { firstName: firstName(students[0].fullName) }, guardians };
  }

  async verify({ schoolId, studentId, tutorId, cpf }) {
    assertObjectId(studentId, 'Aluno inválido.', 'INVALID_STUDENT');
    assertObjectId(tutorId, 'Responsável inválido.', 'INVALID_GUARDIAN');
    await this._school(schoolId);
    const key = `verify:${schoolId}:${studentId}`;
    const state = peek(key, MAX_VERIFY_ATTEMPTS);
    if (state.blocked) throw httpError('Muitas tentativas com CPF incorreto. Aguarde 15 minutos ou fale com a secretaria.', 429, 'TOO_MANY_ATTEMPTS', { attemptsLeft: 0 });
    const [student, tutor] = await Promise.all([
      Student.findOne({ _id: studentId, school_id: schoolId, isActive: true }).select('tutors').lean(),
      Tutor.findOne({ _id: tutorId, school_id: schoolId }).select('cpf cpfNormalized').lean(),
    ]);
    const linked = student?.tutors?.some((item) => String(item.tutorId) === String(tutorId));
    const expected = tutor?.cpfNormalized || normalizeCpf(tutor?.cpf);
    const typed = normalizeCpf(cpf);
    if (!linked || !expected || !typed || typed !== expected) {
      const result = hit(key, MAX_VERIFY_ATTEMPTS);
      throw httpError('O CPF não confere com o responsável escolhido.', 401, result.left > 0 ? 'CPF_MISMATCH' : 'TOO_MANY_ATTEMPTS', { attemptsLeft: result.left });
    }
    attempts.delete(key);
    const token = jwt.sign({ schoolId: String(schoolId), studentId: String(studentId), tutorId: String(tutorId) }, secret(), { audience: TOKEN_AUDIENCE, expiresIn: TOKEN_TTL });
    return { token, ...(await this._options({ schoolId: String(schoolId), studentId: String(studentId), tutorId: String(tutorId) })) };
  }

  decodeToken(token, schoolId) {
    try {
      const payload = jwt.verify(String(token || ''), secret(), { audience: TOKEN_AUDIENCE });
      if (String(payload.schoolId) !== String(schoolId)) throw new Error('school mismatch');
      return payload;
    } catch (_) {
      throw httpError('Sua confirmação expirou. Confirme o CPF novamente.', 401, 'SESSION_EXPIRED');
    }
  }

  async options({ token, schoolId }) {
    return this._options(this.decodeToken(token, schoolId));
  }

  async _destinationClasses(schoolId, period, next, currentShift) {
    const candidates = await Class.find({ school_id: schoolId, schoolYear: period.academicYearTo, level: next.level, status: { $in: ['Planejada', 'Ativa'] } })
      .select('name level grade shift capacity').sort({ shift: 1, name: 1 }).lean();
    const classes = candidates.filter((item) => normalizeGrade(item.grade, item.name) === next.grade || normalizeGrade(item.grade) === next.grade);
    if (!classes.length) return [];
    const ids = classes.map((item) => item._id);
    const [enrollments, pending] = await Promise.all([
      Enrollment.find({ school_id: schoolId, class: { $in: ids }, academicYear: period.academicYearTo, status: 'Ativa' }).select('class').lean(),
      ReEnrollmentRequest.find({ school_id: schoolId, targetClassId: { $in: ids }, academicYearTo: period.academicYearTo, status: { $in: ['PENDING', 'APPROVED'] }, approvalEnrollmentId: null }).select('targetClassId').lean(),
    ]);
    const taken = new Map();
    for (const item of enrollments) taken.set(String(item.class), (taken.get(String(item.class)) || 0) + 1);
    for (const item of pending) taken.set(String(item.targetClassId), (taken.get(String(item.targetClassId)) || 0) + 1);
    const priceByShift = new Map();
    for (const shift of new Set(classes.map((item) => item.shift))) {
      priceByShift.set(shift, await academicMonthlyFeePlanService.publishedForDestination(schoolId, period.academicYearTo, { level: next.level, grade: next.grade, shift }));
    }
    return classes.map((item) => {
      const capacity = Number.isFinite(item.capacity) ? item.capacity : null;
      const used = taken.get(String(item._id)) || 0;
      const available = capacity == null ? null : Math.max(0, capacity - used);
      const pricing = priceByShift.get(item.shift);
      return {
        id: String(item._id),
        name: item.name,
        shift: item.shift || '',
        capacity,
        occupied: used,
        available,
        status: available === 0 ? 'FULL' : available != null && available <= FEW_SEATS ? 'FEW' : 'OPEN',
        sameShift: Boolean(currentShift && item.shift === currentShift),
        monthlyFee: pricing?.value ?? null,
        monthlyFeeCents: pricing?.cents ?? null,
        _pricing: pricing,
        _doc: item,
      };
    });
  }

  async _options({ schoolId, studentId, tutorId }) {
    const period = await this._period(schoolId);
    const item = await reEnrollmentService._buildEligibility({ schoolId, tutorId, studentId, period, verifiedTutor: true });
    const currentClass = item.currentClass || null;
    const next = item.suggestedNextGrade;
    const classes = next && ['ELIGIBLE', 'FINANCIAL_BLOCK', 'NO_PUBLISHED_MONTHLY_FEE'].includes(item.eligibility)
      ? await this._destinationClasses(schoolId, period, next, currentClass?.shift)
      : [];
    const guardian = await Tutor.findById(tutorId).select('cpf cpfNormalized').lean();
    // The suggested shift may lack a published fee while another shift of the
    // same grade has one: the guardian can still choose that class.
    let eligibility = item.eligibility;
    if (eligibility === 'NO_PUBLISHED_MONTHLY_FEE' && classes.some((entry) => entry._pricing)) eligibility = item.financial?.blocked ? 'FINANCIAL_BLOCK' : 'ELIGIBLE';
    return {
      eligibility,
      period: { academicYearFrom: period.academicYearFrom, academicYearTo: period.academicYearTo, endDate: period.endDate },
      student: { id: idOf(item.student), fullName: item.student?.fullName || '', firstName: firstName(item.student?.fullName) },
      guardian: { id: String(tutorId), fullName: item.guardian?.fullName || '', firstName: firstName(item.guardian?.fullName), maskedCpf: maskedCpf(guardian?.cpfNormalized || normalizeCpf(guardian?.cpf)) },
      currentClass: currentClass ? { id: idOf(currentClass), name: currentClass.name || '', grade: normalizeGrade(currentClass.grade, currentClass.name), level: currentClass.level || '', shift: currentClass.shift || '' } : null,
      target: next ? { academicYear: period.academicYearTo, level: next.level, grade: next.grade } : null,
      financial: { blocked: Boolean(item.financial?.blocked), overdueCount: item.financial?.count || 0 },
      request: item.request ? { id: idOf(item.request), status: item.request.status, protocol: protocolOf(item.request), targetClassName: item.request.targetClassSnapshot?.name || '', createdAt: item.request.createdAt } : null,
      classes: classes.map(({ _pricing, _doc, ...rest }) => rest),
    };
  }

  async submit({ token, schoolId, targetClassId }) {
    const { studentId, tutorId } = this.decodeToken(token, schoolId);
    assertObjectId(targetClassId, 'Escolha uma turma.', 'TARGET_CLASS_REQUIRED');
    const period = await this._period(schoolId);
    const item = await reEnrollmentService._buildEligibility({ schoolId, tutorId, studentId, period, verifiedTutor: true });
    if (item.eligibility === 'ALREADY_REQUESTED') return { request: item.request, created: false, protocol: protocolOf(item.request) };
    if (item.eligibility === 'FINANCIAL_BLOCK' || item.financial?.blocked) throw httpError('Existe mensalidade em aberto que impede a rematrícula online. Fale com a secretaria.', 409, 'RE_ENROLLMENT_FINANCIAL_BLOCK');
    if (!['ELIGIBLE', 'NO_PUBLISHED_MONTHLY_FEE'].includes(item.eligibility)) throw httpError('Este aluno não está elegível para a rematrícula online.', 409, item.eligibility);
    const classes = await this._destinationClasses(schoolId, period, item.suggestedNextGrade, item.currentClass?.shift);
    const chosen = classes.find((entry) => entry.id === String(targetClassId));
    if (!chosen) throw httpError('Essa turma não está disponível para a série da criança.', 409, 'INVALID_TARGET_CLASS');
    if (chosen.status === 'FULL') throw httpError('Essa turma acabou de lotar. Escolha outra turma.', 409, 'TARGET_CLASS_FULL');
    if (!chosen._pricing) throw httpError('A mensalidade de 2027 para esta turma ainda não foi publicada pela escola.', 409, 'NO_PUBLISHED_MONTHLY_FEE');
    const finance = item.financial || { blocked: false, count: 0 };
    const snapshot = { id: chosen.id, name: chosen._doc.name || '', level: chosen._doc.level || '', grade: normalizeGrade(chosen._doc.grade, chosen._doc.name), shift: chosen._doc.shift || '' };
    try {
      const request = await new ReEnrollmentRequest({
        school_id: schoolId,
        studentId,
        studentNameSnapshot: item.student.fullName || '',
        guardianId: tutorId,
        guardianNameSnapshot: item.guardian.fullName || '',
        currentEnrollmentId: item.currentEnrollment._id,
        academicYearFrom: period.academicYearFrom,
        academicYearTo: period.academicYearTo,
        currentClassId: item.currentClass._id,
        currentClassSnapshot: { id: idOf(item.currentClass), name: item.currentClass.name || '', level: item.currentClass.level || '', grade: normalizeGrade(item.currentClass.grade, item.currentClass.name), shift: item.currentClass.shift || '' },
        targetGradeName: item.suggestedNextGrade.grade,
        targetLevelName: item.suggestedNextGrade.level,
        targetShiftName: chosen.shift,
        targetClassId: chosen.id,
        targetClassSnapshot: snapshot,
        periodId: period._id,
        financialStatusAtRequest: finance.blocked ? 'OVERDUE' : 'CLEAR',
        financialOverdueCountAtRequest: finance.count || 0,
        monthlyFeeSnapshotCents: chosen._pricing.cents,
        pricingAcademicYear: period.academicYearTo,
        pricingVersionId: chosen._pricing.versionId,
        origin: 'PUBLIC_LINK',
      }).save();
      return { request, created: true, protocol: protocolOf(request) };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const existing = await ReEnrollmentRequest.findOne({ school_id: schoolId, studentId, academicYearTo: period.academicYearTo, status: { $in: ['PENDING', 'APPROVED'] } });
      if (existing) return { request: existing, created: false, protocol: protocolOf(existing) };
      throw error;
    }
  }
}

module.exports = new PublicReEnrollmentService();
module.exports.protocolOf = protocolOf;
module.exports.resetAttempts = resetAttempts;
module.exports.MAX_VERIFY_ATTEMPTS = MAX_VERIFY_ATTEMPTS;
