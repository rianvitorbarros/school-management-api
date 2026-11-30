const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const examService = require('../../api/services/exam.service');
const Exam = require('../../api/models/exam.model');
const ExamSheet = require('../../api/models/exam-sheet.model');
const ClassGrade = require('../../api/models/grade.model');
const AuditLog = require('../../api/models/auditLog.model');
const Class = require('../../api/models/class.model');
const Horario = require('../../api/models/horario.model');

const oid = () => new mongoose.Types.ObjectId();

async function withStubs(stubs, run) {
  const originals = stubs.map(([target, key]) => [target, key, target[key]]);
  for (const [target, key, value] of stubs) target[key] = value;
  try {
    await run();
  } finally {
    for (const [target, key, value] of originals) target[key] = value;
  }
}

function printedExam({ schoolId, teacherId, status = 'PRINTED', evaluationId = null }) {
  const exam = new Exam({
    school_id: schoolId,
    class_id: oid(),
    subject_id: oid(),
    teacher_id: teacherId,
    title: 'Prova de Ciencias',
    applicationDate: new Date('2026-11-20'),
    totalValue: 10,
    correctionType: 'BUBBLE_SHEET',
    questions: [{ type: 'OBJECTIVE', text: 'Q1', options: ['a', 'b'], correctAnswer: 'A', weight: 10 }],
    status,
    printedAt: new Date('2026-11-25T10:00:00Z'),
    settings: { evaluationId },
  });
  return exam;
}

/**
 * Cenario controlado: as folhas e notas existentes sao informadas e o que o
 * servico grava (prova, auditoria, folhas removidas) fica registrado.
 */
function scenario({ exam, sheetsWithResults = false, gradedEvaluation = false, privileged = false }) {
  const calls = { saved: [], audits: [], deletedSheetsFilter: null };
  const stubs = [
    [Exam, 'findOne', async () => exam],
    [Class, 'findOne', () => ({ select: async () => ({ _id: exam.class_id, school_id: exam.school_id }) })],
    [Horario, 'exists', async () => true],
    [ExamSheet, 'distinct', async () => (sheetsWithResults ? [exam._id] : [])],
    [ClassGrade, 'distinct', async () =>
      (gradedEvaluation ? [exam.settings.evaluationId] : [])],
    [ExamSheet, 'deleteMany', async (filter) => {
      calls.deletedSheetsFilter = filter;
      return { deletedCount: 23 };
    }],
    [AuditLog, 'create', async (doc) => { calls.audits.push(doc); return doc; }],
    [Exam.prototype, 'save', async function save() { calls.saved.push(this.toObject()); return this; }],
    [examService, 'getExamByIdForResponse', async () => ({ _id: String(exam._id), status: exam.status })],
  ];
  const actor = privileged
    ? { id: String(oid()), roles: ['Coordenador'] }
    : { id: String(exam.teacher_id), roles: ['Professor'] };
  return { calls, stubs, actor };
}

test('reabre prova impressa sem resultados: volta a rascunho, invalida folhas e audita', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid() });
  const { calls, stubs, actor } = scenario({ exam });

  await withStubs(stubs, async () => {
    const result = await examService.reopenExamForEditing(String(exam._id), schoolId, actor, {
      reason: 'Impressao cancelada: pagina em branco',
    });

    assert.equal(exam.status, 'DRAFT');
    assert.equal(exam.printedAt, null);
    assert.equal(exam.printRevision, 1);
    assert.equal(result.invalidatedSheets, 23);
    assert.equal(result.printRevision, 1);

    // So folhas sem nenhum resultado sao removidas.
    assert.deepEqual(calls.deletedSheetsFilter.status, 'PENDING');
    assert.equal(calls.deletedSheetsFilter.grade, null);
    assert.deepEqual(calls.deletedSheetsFilter['answers.0'], { $exists: false });

    assert.equal(exam.reopenHistory.length, 1);
    assert.equal(exam.reopenHistory[0].previousStatus, 'PRINTED');
    assert.equal(exam.reopenHistory[0].invalidatedSheets, 23);

    assert.equal(calls.audits.length, 1);
    const audit = calls.audits[0];
    assert.equal(audit.entity, 'Exam');
    assert.equal(String(audit.entityId), String(exam._id));
    assert.equal(audit.changes.previous.status, 'PRINTED');
    assert.equal(audit.changes.current.status, 'DRAFT');
    assert.equal(audit.reason, 'Impressao cancelada: pagina em branco');
  });
});

test('nao reabre prova com folha lida ou corrigida', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid() });
  const { calls, stubs, actor } = scenario({ exam, sheetsWithResults: true });

  await withStubs(stubs, async () => {
    await assert.rejects(
      examService.reopenExamForEditing(String(exam._id), schoolId, actor),
      (error) => error.code === 'EXAM_HAS_RESULTS' && error.statusCode === 409,
    );
    assert.equal(exam.status, 'PRINTED');
    assert.equal(calls.deletedSheetsFilter, null);
    assert.equal(calls.saved.length, 0);
    assert.equal(calls.audits.length, 0);
  });
});

test('nao reabre prova com nota lancada no Diario', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid(), evaluationId: oid() });
  const { calls, stubs, actor } = scenario({ exam, gradedEvaluation: true });

  await withStubs(stubs, async () => {
    await assert.rejects(
      examService.reopenExamForEditing(String(exam._id), schoolId, actor),
      (error) => error.code === 'EXAM_HAS_RESULTS',
    );
    assert.equal(exam.status, 'PRINTED');
    assert.equal(calls.saved.length, 0);
  });
});

test('nao reabre prova corrigida (GRADED)', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid(), status: 'GRADED' });
  const { stubs, actor } = scenario({ exam });

  await withStubs(stubs, async () => {
    await assert.rejects(
      examService.reopenExamForEditing(String(exam._id), schoolId, actor),
      (error) => error.code === 'EXAM_HAS_RESULTS',
    );
    assert.equal(exam.status, 'GRADED');
  });
});

test('outro professor nao reabre; a coordenacao pode', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid() });
  const { stubs } = scenario({ exam });

  await withStubs(stubs, async () => {
    await assert.rejects(
      examService.reopenExamForEditing(String(exam._id), schoolId, { id: String(oid()), roles: ['Professor'] }),
      (error) => error.statusCode === 403,
    );
    assert.equal(exam.status, 'PRINTED');

    await examService.reopenExamForEditing(String(exam._id), schoolId, { id: String(oid()), roles: ['Coordenador'] });
    assert.equal(exam.status, 'DRAFT');
  });
});

test('prova em rascunho nao precisa ser reaberta', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid(), status: 'DRAFT' });
  const { stubs, actor } = scenario({ exam });

  await withStubs(stubs, async () => {
    await assert.rejects(
      examService.reopenExamForEditing(String(exam._id), schoolId, actor),
      (error) => error.code === 'EXAM_NOT_LOCKED',
    );
  });
});

test('o servidor recusa editar o conteudo de prova impressa', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid() });
  const saved = [];

  await withStubs([
    [Exam, 'findOne', async () => exam],
    [Exam.prototype, 'save', async function save() { saved.push(this); return this; }],
  ], async () => {
    await assert.rejects(
      examService.updateExam(String(exam._id), { questions: [], title: 'Outra' }, schoolId),
      (error) => error.code === 'EXAM_LOCKED' && error.statusCode === 409,
    );
    assert.equal(saved.length, 0);
    assert.equal(exam.title, 'Prova de Ciencias');
  });
});

test('prova impressa aceita so a regularizacao do bimestre', async () => {
  const schoolId = oid();
  const termId = oid();
  const exam = printedExam({ schoolId, teacherId: oid() });

  await withStubs([
    [Exam, 'findOne', async () => exam],
    [Exam.prototype, 'save', async function save() { return this; }],
    [examService, 'resolveExamTermContext', async ({ termId: requested }) => ({
      termId: requested,
      termResolution: { status: 'resolved', source: 'explicit', resolvedAt: new Date(), message: null },
    })],
    [examService, '_attachOmrLayoutToExamIfNeeded', async () => {}],
    [examService, '_syncGradebookEvaluation', async () => {}],
    [examService, 'getExamByIdForResponse', async () => ({ ok: true })],
  ], async () => {
    await examService.updateExam(String(exam._id), { termId: String(termId) }, schoolId);
    assert.equal(String(exam.termId), String(termId));
    assert.equal(exam.status, 'PRINTED');
    assert.equal(exam.questions.length, 1);
  });
});

test('o status nao vem do cliente: impressa nao vira rascunho pelo PUT', async () => {
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid() });

  await withStubs([
    [Exam, 'findOne', async () => exam],
    [Exam.prototype, 'save', async function save() { return this; }],
    [examService, '_attachOmrLayoutToExamIfNeeded', async () => {}],
    [examService, '_syncGradebookEvaluation', async () => {}],
    [examService, 'getExamByIdForResponse', async () => ({ ok: true })],
  ], async () => {
    await examService.updateExam(String(exam._id), { status: 'DRAFT', sharing: 'private' }, schoolId);
    assert.equal(exam.status, 'PRINTED');
    assert.equal(exam.sharing, 'private');
  });

  const draft = printedExam({ schoolId, teacherId: oid(), status: 'DRAFT' });
  await withStubs([
    [Exam, 'findOne', async () => draft],
    [Exam.prototype, 'save', async function save() { return this; }],
    [examService, '_attachOmrLayoutToExamIfNeeded', async () => {}],
    [examService, '_syncGradebookEvaluation', async () => {}],
    [examService, 'getExamByIdForResponse', async () => ({ ok: true })],
  ], async () => {
    await examService.updateExam(String(draft._id), { status: 'PRINTED', title: 'Nova' }, schoolId);
    assert.equal(draft.status, 'DRAFT');
    assert.equal(draft.title, 'Nova');
  });
});

test('prova de notas do modo Canva (corrigida) continua aceitando titulo e valor', async () => {
  // ensureAssessmentExam atualiza titulo/disciplina/valor a cada lancamento
  // de notas. Se a trava valesse aqui, o servidor criaria outra prova de
  // notas e as notas lancadas ficariam na antiga.
  const schoolId = oid();
  const exam = printedExam({ schoolId, teacherId: oid(), status: 'GRADED' });
  exam.activityDesignId = oid();

  await withStubs([
    [Exam, 'findOne', async () => exam],
    [Exam.prototype, 'save', async function save() { return this; }],
    [examService, '_attachOmrLayoutToExamIfNeeded', async () => {}],
    [examService, '_syncGradebookEvaluation', async () => {}],
    [examService, 'getExamByIdForResponse', async () => ({ ok: true })],
  ], async () => {
    await examService.updateExam(String(exam._id), { title: 'Avaliacao de Artes', totalValue: 8 }, schoolId);
    assert.equal(exam.title, 'Avaliacao de Artes');
    assert.equal(exam.totalValue, 8);
    assert.equal(exam.status, 'GRADED');
  });
});
