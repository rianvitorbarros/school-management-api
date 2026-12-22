const mongoose = require('mongoose');
const AcademicProgression = require('../models/academicProgression.model');
const Class = require('../models/class.model');
const Enrollment = require('../models/enrollment.model');
const Invoice = require('../models/invoice.model');
const ReEnrollmentPeriod = require('../models/reEnrollmentPeriod.model');
const ReEnrollmentRequest = require('../models/reEnrollmentRequest.model');
const RegistrationRequest = require('../models/registration-request.model');
const School = require('../models/school.model');
const Student = require('../models/student.model');
const feePlans = require('./academicMonthlyFeePlan.service');
const seats = require('./classSeats.service');
const reEnrollmentService = require('./reEnrollment.service');
const { normalizeAcademicGrade: normalizeGrade } = require('../utils/academicGrade.util');
const { pickCurrentEnrollment } = require('../utils/currentEnrollment.util');
const { withEnrollmentLock } = require('../utils/enrollmentLock.util');
const { brazilDay, currentAcademicYear } = require('../utils/invoiceCompetence.util');

const OPEN_CLASS_STATUS = ['Planejada', 'Ativa'];
const ACTIVE_STATUS = ['PENDING', 'APPROVED'];
// Sem periodo nem turmas do proximo ano, a ficha so oferece a pre-matricula a
// partir deste mes: em fevereiro ninguem quer ver "Pre-matricular para 2028".
const SEASON_START_MONTH = 8;

const idOf = (value) => (value?._id ? String(value._id) : value ? String(value) : null);
const text = (value, max) => String(value || '').trim().slice(0, max);

function httpError(message, statusCode, code, details) {
  return Object.assign(new Error(message), { statusCode, code, details });
}

function classGrade(classDoc) {
  return normalizeGrade(classDoc.grade, classDoc.name);
}

function classSnapshot(classDoc) {
  return classDoc ? {
    id: idOf(classDoc), name: classDoc.name || '', level: classDoc.level || '',
    grade: classGrade(classDoc), shift: classDoc.shift || '',
  } : null;
}

function matchesGrade(classDoc, target) {
  return Boolean(target?.grade) && classDoc.level === target.level
    && [classGrade(classDoc), normalizeGrade(classDoc.grade)].includes(target.grade);
}

class PreEnrollmentService {
  async _context(schoolId, studentId) {
    if (!mongoose.isValidObjectId(studentId)) throw httpError('Aluno inválido.', 400, 'INVALID_STUDENT');
    const [student, enrollments] = await Promise.all([
      Student.findOne({ _id: studentId, school_id: schoolId })
        .select('fullName isActive tutors financialResp financialTutorId academicHistory.schoolYear academicHistory.finalResult')
        .populate('tutors.tutorId', 'fullName').lean(),
      Enrollment.find({ school_id: schoolId, student: studentId })
        .populate('class', 'name level grade shift schoolYear status monthlyFee').lean(),
    ]);
    if (!student) throw httpError('Aluno não encontrado nesta escola.', 404, 'STUDENT_NOT_FOUND');

    const source = pickCurrentEnrollment(enrollments.filter((item) => (
      item.status === 'Ativa' && item.class && item.academicYear <= currentAcademicYear()
    )));
    if (!source) return { student, source: null };

    const targetYear = source.academicYear + 1;
    const [requests, period] = await Promise.all([
      ReEnrollmentRequest.find({ school_id: schoolId, studentId, academicYearTo: targetYear, status: { $in: ACTIVE_STATUS } })
        .sort({ updatedAt: -1 }).lean(),
      ReEnrollmentPeriod.findOne({ school_id: schoolId, academicYearTo: targetYear }).lean(),
    ]);
    return {
      student,
      source,
      targetYear,
      period,
      request: requests.find((item) => item.status === 'APPROVED') || requests[0] || null,
      target: enrollments.find((item) => item.academicYear === targetYear) || null,
      suggestion: await this._suggestion(schoolId, student, source),
    };
  }

  /** Serie sugerida: a proxima da progressao, ou a mesma se foi reprovado. */
  async _suggestion(schoolId, student, source) {
    const current = { level: source.class.level, grade: classGrade(source.class) };
    const finalResult = (student.academicHistory || [])
      .filter((item) => Number(item.schoolYear) === source.academicYear).at(-1)?.finalResult || null;
    const resultClosed = ['Aprovado', 'Reprovado'].includes(finalResult);
    if (finalResult === 'Reprovado') return { kind: 'REPEAT', ...current, finalResult, resultClosed };

    const rules = await AcademicProgression.find({ school_id: schoolId, level: current.level, active: true }).lean();
    const rule = rules.find((item) => normalizeGrade(item.fromGrade) === current.grade)
      || rules.find((item) => normalizeGrade(item.fromGrade) === normalizeGrade(source.class.grade));
    if (!rule) return { kind: 'NOT_CONFIGURED', level: null, grade: null, finalResult, resultClosed };
    if (rule.progressionType === 'TERMINAL') return { kind: 'TERMINAL', level: null, grade: null, finalResult, resultClosed };
    return { kind: 'NEXT', level: rule.toLevel || current.level, grade: normalizeGrade(rule.toGrade), finalResult, resultClosed };
  }

  _state({ request, target }) {
    if (target?.status === 'Ativa') return 'APPROVED';
    if (request?.status === 'APPROVED') return 'APPROVED_WITHOUT_CLASS';
    return request ? 'PENDING' : 'NONE';
  }

  async _fee(schoolId, year, classDoc) {
    const published = await feePlans.publishedForDestination(schoolId, year, {
      level: classDoc.level, grade: classGrade(classDoc), shift: classDoc.shift,
    });
    if (published) return { cents: published.cents, published: true, versionId: published.versionId };
    return { cents: Math.round(Number(classDoc.monthlyFee || 0) * 100), published: false, versionId: null };
  }

  /** Mensalidades do ano de destino ja pagas ou em aberto. */
  async _targetInvoices(schoolId, studentId, year) {
    const rows = await Invoice.find({
      school_id: schoolId,
      student: studentId,
      status: { $ne: 'canceled' },
      $or: [
        { competence: { $regex: `^${year}-` } },
        { competence: null, dueDate: { $gte: new Date(Date.UTC(year, 0, 1)), $lt: new Date(Date.UTC(year + 1, 0, 1)) } },
      ],
    }).select('status').lean();
    const paid = rows.filter((item) => item.status === 'paid').length;
    return { paid, open: rows.length - paid };
  }

  _guardians(student) {
    return (student.tutors || []).filter((link) => link.tutorId?._id).map((link) => ({
      id: idOf(link.tutorId),
      name: link.tutorId.fullName || '',
      relationship: link.relationship || 'Responsável',
      financial: idOf(link.tutorId) === idOf(student.financialTutorId),
    })).sort((a, b) => Number(b.financial) - Number(a.financial));
  }

  /** Resumo para o selo da ficha, sem carregar turmas. */
  async summary(schoolId, studentId) {
    return this._serialize(await this._context(schoolId, studentId));
  }

  _serialize(context) {
    const { student, source, request, target, targetYear, suggestion } = context;
    const base = { student: { id: idOf(student), fullName: student.fullName || '' } };
    if (!source) return { ...base, state: 'NO_CURRENT_ENROLLMENT', targetYear: null, current: null };
    const activeTarget = target?.status === 'Ativa' ? target : null;
    return {
      ...base,
      state: this._state(context),
      sourceYear: source.academicYear,
      targetYear,
      current: classSnapshot(source.class),
      suggestion,
      target: activeTarget
        ? { enrollmentId: idOf(activeTarget), class: classSnapshot(activeTarget.class), agreedFeeCents: Math.round(Number(activeTarget.agreedFee || 0) * 100) }
        : null,
      request: request ? {
        id: idOf(request), status: request.status, origin: request.origin, createdAt: request.createdAt,
        guardianId: idOf(request.guardianId), guardianName: request.guardianNameSnapshot || '',
        targetClassId: idOf(request.targetClassId), targetGrade: request.targetGradeName || '',
        targetShift: request.targetShiftName || '', notes: request.notes || '',
        gradeChangeReason: request.gradeChangeReason || '',
      } : null,
    };
  }

  /** Se a ficha deve oferecer a pre-matricula agora. */
  async _offered(schoolId, context) {
    const { state, targetYear } = this._serialize(context);
    if (state === 'NO_CURRENT_ENROLLMENT') return false;
    const school = await School.findById(schoolId).select('educationModel').lean();
    if (!school || school.educationModel === 'technical_apprenticeship') return false;
    if (state !== 'NONE' || context.period || targetYear <= currentAcademicYear()) return true;
    if (Number(brazilDay(new Date()).slice(5, 7)) >= SEASON_START_MONTH) return true;
    return Boolean(await Class.exists({ school_id: schoolId, schoolYear: targetYear, status: { $in: OPEN_CLASS_STATUS } }));
  }

  async status(schoolId, studentId) {
    const context = await this._context(schoolId, studentId);
    return { ...this._serialize(context), offered: await this._offered(schoolId, context) };
  }

  /** Tudo que o modal da ficha precisa: progressao, turmas, vagas e avisos. */
  async options(schoolId, studentId, { canChooseOtherGrade = false } = {}) {
    const context = await this._context(schoolId, studentId);
    const base = { ...this._serialize(context), canChooseOtherGrade };
    if (!context.source) return { ...base, classes: [], guardians: [] };

    const { source, student, targetYear, suggestion } = context;
    const docs = await Class.find({ school_id: schoolId, schoolYear: targetYear, status: { $in: OPEN_CLASS_STATUS } })
      .select('name level grade shift capacity monthlyFee').lean();
    const [occupied, waiting, registrations, overdue, invoices, fees] = await Promise.all([
      seats.occupied(schoolId, docs.map((item) => item._id), { exceptStudentId: studentId }),
      ReEnrollmentRequest.find({
        school_id: schoolId, academicYearTo: targetYear, status: { $in: ACTIVE_STATUS },
        approvalEnrollmentId: null, studentId: { $ne: studentId },
      }).select('status targetClassId targetGradeName targetLevelName').lean(),
      RegistrationRequest.find({ school_id: schoolId, status: 'PENDING', selectedClassId: { $in: docs.map((item) => item._id) } })
        .select('selectedClassId').lean(),
      reEnrollmentService._financialState(schoolId, studentId),
      this._targetInvoices(schoolId, studentId, targetYear),
      Promise.all(docs.map((item) => this._fee(schoolId, targetYear, item))),
    ]);

    const currentTargetId = idOf(base.target?.class?.id);
    const classes = docs.map((item, index) => {
      const capacity = item.capacity > 0 ? item.capacity : null;
      const used = occupied.get(idOf(item)) || 0;
      const available = capacity == null ? null : Math.max(0, capacity - used);
      return {
        ...classSnapshot(item),
        capacity,
        occupied: used,
        available,
        full: available === 0,
        // Pedidos em analise que escolheram a turma: ainda nao ocupam vaga.
        pending: [...waiting.map((request) => request.targetClassId), ...registrations.map((request) => request.selectedClassId)]
          .filter((id) => idOf(id) === idOf(item)).length,
        sameShift: item.shift === source.class.shift,
        suggested: matchesGrade(item, suggestion),
        selected: idOf(item) === currentTargetId,
        monthlyFeeCents: fees[index].cents,
        feePublished: fees[index].published,
      };
    }).sort((a, b) => Number(b.sameShift) - Number(a.sameShift)
      || a.name.localeCompare(b.name, 'pt-BR', { numeric: true }));

    return {
      ...base,
      classes,
      // Aprovados na serie que ainda nao escolheram turma: vao disputar as vagas.
      waitingForClass: waiting.filter((request) => request.status === 'APPROVED' && !request.targetClassId
        && request.targetLevelName === suggestion.level
        && normalizeGrade(request.targetGradeName) === suggestion.grade).length,
      guardians: this._guardians(student),
      overdueInvoices: overdue.count,
      targetInvoices: invoices,
    };
  }

  /**
   * Faz a pre-matricula, define a turma de uma rematricula ja aprovada, aprova
   * o pedido dos pais ou troca a turma. Nunca toca na matricula do ano atual.
   */
  confirm(input) {
    return withEnrollmentLock(input.schoolId, () => this._confirm(input));
  }

  async _confirm({
    schoolId, actorId, studentId, targetYear, targetClassId, expectedClassId = null, guardianId = null,
    notes = null, gradeChangeReason = '', canChooseOtherGrade = false,
  }) {
    if (!mongoose.isValidObjectId(targetClassId)) throw httpError('Escolha uma turma.', 400, 'TARGET_CLASS_REQUIRED');
    const context = await this._context(schoolId, studentId);
    const { student, source, target, suggestion } = context;
    if (!source || student.isActive === false) {
      throw httpError('O aluno não tem matrícula ativa para fazer a pré-matrícula.', 409, 'NO_ACTIVE_ENROLLMENT');
    }
    if (Number(targetYear) !== context.targetYear) {
      throw httpError(`A pré-matrícula deste aluno é para ${context.targetYear}. Atualize a tela.`, 409, 'INVALID_TARGET_YEAR');
    }

    const activeTarget = target?.status === 'Ativa' ? target : null;
    const currentClassId = idOf(activeTarget?.class);
    if (currentClassId && currentClassId === String(targetClassId) && context.request?.status === 'APPROVED') {
      return { ...this._serialize(context), changed: false };
    }
    if ((expectedClassId || null) !== currentClassId) {
      throw httpError(
        activeTarget
          ? `Este aluno já está pré-matriculado em ${activeTarget.class?.name || 'outra turma'}. Atualize a tela antes de trocar.`
          : 'A pré-matrícula deste aluno foi cancelada por outra pessoa. Atualize a tela.',
        409, 'PRE_ENROLLMENT_CHANGED'
      );
    }

    const classDoc = await Class.findOne({ _id: targetClassId, school_id: schoolId }).lean();
    if (!classDoc) throw httpError('Turma não encontrada nesta escola.', 404, 'TARGET_CLASS_NOT_FOUND');
    if (classDoc.schoolYear !== context.targetYear || !OPEN_CLASS_STATUS.includes(classDoc.status)) {
      throw httpError(`Escolha uma turma aberta de ${context.targetYear}.`, 409, 'INVALID_TARGET_CLASS');
    }
    const reason = text(gradeChangeReason, 300);
    const followsSuggestion = matchesGrade(classDoc, suggestion);
    if (!followsSuggestion) {
      if (!canChooseOtherGrade) {
        throw httpError('Somente a administração, a direção ou a coordenação pode escolher outra série.', 403, 'OTHER_GRADE_FORBIDDEN');
      }
      if (!reason) throw httpError('Informe a justificativa para escolher outra série.', 400, 'GRADE_CHANGE_REASON_REQUIRED');
    }
    await seats.assertSeat({ schoolId, classDoc, studentId });

    const fee = await this._fee(schoolId, context.targetYear, classDoc);
    const request = await this._requestFor(context, { schoolId, guardianId });
    const previous = {
      status: request.isNew ? null : request.status,
      targetClass: activeTarget ? classSnapshot(activeTarget.class) : null,
    };
    const enrollment = await this._placeInClass({ schoolId, studentId, context, classDoc, fee, request });

    const snapshot = classSnapshot(classDoc);
    Object.assign(request, {
      status: 'APPROVED',
      reviewedBy: actorId,
      reviewedAt: new Date(),
      targetGradeName: snapshot.grade,
      targetLevelName: snapshot.level,
      targetShiftName: snapshot.shift,
      targetClassId: classDoc._id,
      targetClassSnapshot: snapshot,
      monthlyFeeSnapshotCents: fee.cents,
      pricingAcademicYear: context.targetYear,
      pricingVersionId: fee.versionId,
      approvalEnrollmentId: enrollment.doc._id,
      enrollmentCreatedAt: request.enrollmentCreatedAt || new Date(),
      enrollmentCreatedBy: request.enrollmentCreatedBy || actorId,
      gradeChangeReason: followsSuggestion ? '' : reason,
    });
    if (notes !== null) request.notes = text(notes, 500);
    // Pedido dos pais aprovado com turma sem mensalidade publicada.
    if (!fee.versionId && request.origin !== 'SCHOOL') request.pricingVersionId = context.request.pricingVersionId;
    const created = request.isNew;
    try {
      await request.save();
    } catch (error) {
      await enrollment.undo();
      if (error?.code === 11000) throw httpError('Já existe uma rematrícula ativa para este aluno. Atualize a tela.', 409, 'PRE_ENROLLMENT_CHANGED');
      throw error;
    }

    await reEnrollmentService.audit({
      schoolId, actorId, request, action: created ? 'CREATE' : 'UPDATE',
      event: previous.targetClass ? 'PRE_ENROLLMENT_CLASS_CHANGED' : 'PRE_ENROLLMENT_CONFIRMED',
      previous,
      current: { status: 'APPROVED', targetClass: snapshot, enrollmentId: idOf(enrollment.doc), gradeChangeReason: request.gradeChangeReason },
    });
    return { ...(await this.summary(schoolId, studentId)), changed: true };
  }

  /** O pedido existente do aluno para o ano, ou um novo feito pela escola. */
  async _requestFor({ student, source, targetYear, request, period, suggestion }, { schoolId, guardianId }) {
    if (request) return ReEnrollmentRequest.findOne({ _id: request._id, school_id: schoolId });
    const guardians = this._guardians(student);
    const guardian = guardians.find((item) => item.id === String(guardianId || '')) || guardians[0] || null;
    if (guardianId && guardian?.id !== String(guardianId)) {
      throw httpError('O responsável escolhido não está vinculado ao aluno.', 409, 'GUARDIAN_NOT_LINKED');
    }
    const overdue = await reEnrollmentService._financialState(schoolId, student._id);
    return new ReEnrollmentRequest({
      school_id: schoolId,
      studentId: student._id,
      studentNameSnapshot: student.fullName,
      guardianId: guardian?.id || null,
      guardianNameSnapshot: guardian?.name || student.fullName,
      currentEnrollmentId: source._id,
      academicYearFrom: source.academicYear,
      academicYearTo: targetYear,
      currentClassId: source.class._id,
      currentClassSnapshot: classSnapshot(source.class),
      targetGradeName: suggestion.grade,
      targetLevelName: suggestion.level,
      periodId: period?._id || null,
      financialStatusAtRequest: overdue.blocked ? 'OVERDUE' : 'CLEAR',
      financialOverdueCountAtRequest: overdue.count,
      origin: 'SCHOOL',
    });
  }

  /** Cria ou move a matricula do ano de destino. `undo` desfaz se algo falhar. */
  async _placeInClass({ schoolId, studentId, context, classDoc, fee, request }) {
    const { target, targetYear } = context;
    const agreedFee = fee.cents / 100;
    if (!target) {
      const doc = await new Enrollment({
        student: studentId, class: classDoc._id, academicYear: targetYear, school_id: schoolId, agreedFee, status: 'Ativa',
      }).save();
      return { doc, undo: () => Enrollment.deleteOne({ _id: doc._id }) };
    }
    // Valor combinado a parte (desconto, bolsa) nao muda com a troca de turma.
    const wasStandardFee = Math.round(Number(target.agreedFee || 0) * 100) === request.monthlyFeeSnapshotCents;
    const doc = await Enrollment.findOneAndUpdate(
      { _id: target._id, school_id: schoolId },
      { $set: { class: classDoc._id, status: 'Ativa', ...(wasStandardFee || target.status !== 'Ativa' ? { agreedFee } : {}) } },
      { new: true, runValidators: true }
    );
    const before = { class: idOf(target.class), status: target.status, agreedFee: target.agreedFee };
    return { doc, undo: () => Enrollment.updateOne({ _id: target._id }, { $set: before }) };
  }

  /** Cancela a pre-matricula e libera a vaga. A matricula atual nao muda. */
  cancel(input) {
    return withEnrollmentLock(input.schoolId, () => this._cancel(input));
  }

  async _cancel({ schoolId, actorId, studentId, targetYear, reason = '', acknowledgeInvoices = false }) {
    const context = await this._context(schoolId, studentId);
    const { request, target } = context;
    const activeTarget = target?.status === 'Ativa' ? target : null;
    if (Number(targetYear) !== context.targetYear || (request?.status !== 'APPROVED' && !activeTarget)) {
      throw httpError('Não há pré-matrícula ativa para cancelar. Atualize a tela.', 409, 'PRE_ENROLLMENT_NOT_FOUND');
    }
    if (context.targetYear <= currentAcademicYear()) {
      throw httpError(`O ano letivo de ${context.targetYear} já começou. Use a transferência ou o encerramento da matrícula.`, 409, 'TARGET_YEAR_STARTED');
    }
    const invoices = await this._targetInvoices(schoolId, studentId, context.targetYear);
    if ((invoices.paid || invoices.open) && !acknowledgeInvoices) {
      throw httpError(
        `Este aluno tem mensalidade de ${context.targetYear} registrada. Confirme que deseja cancelar mesmo assim.`,
        409, 'TARGET_YEAR_INVOICES', invoices
      );
    }

    const entity = request || activeTarget;
    if (activeTarget) await Enrollment.deleteOne({ _id: activeTarget._id, school_id: schoolId });
    if (request) {
      try {
        await ReEnrollmentRequest.updateOne({ _id: request._id, school_id: schoolId }, { $set: {
          status: 'CANCELLED', approvalEnrollmentId: null, cancelledBy: actorId, cancelledAt: new Date(),
          cancellationReason: text(reason, 300),
        } });
      } catch (error) {
        if (activeTarget) {
          await Enrollment.collection.insertOne({ ...activeTarget, class: activeTarget.class?._id || activeTarget.class });
        }
        throw error;
      }
    }
    await reEnrollmentService.audit({
      schoolId, actorId, request: entity, action: request ? 'UPDATE' : 'DELETE', event: 'PRE_ENROLLMENT_CANCELLED',
      reason: text(reason, 300),
      previous: {
        status: request?.status || null,
        targetClass: activeTarget ? classSnapshot(activeTarget.class) : request?.targetClassSnapshot || null,
        enrollment: activeTarget ? { ...activeTarget, class: idOf(activeTarget.class) } : null,
      },
      current: { status: 'CANCELLED', invoices },
    });
    return this.summary(schoolId, studentId);
  }
}

module.exports = new PreEnrollmentService();
