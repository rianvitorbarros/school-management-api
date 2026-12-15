const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const service = require('../../api/services/reportCard.service');
const ReportCard = require('../../api/models/reportCard.model');

const oid = () => new mongoose.Types.ObjectId();

// Reproduz o boletim do 1º ANO B / 4º Bimestre: uma disciplina teve a nota
// removida (testScoreSource salvo como null) e a regeracao do boletim falhava
// com "subjects.N.testScoreSource: Cast to Object failed for value null".
function hydrateCard(subjects) {
  return ReportCard.hydrate({
    _id: oid(), enrollmentId: oid(), studentId: oid(), classId: oid(), termId: oid(),
    schoolYear: 2026, school_id: oid(), subjects,
  });
}

const subjectEntry = (extra = {}) => ({
  _id: oid(), subjectId: oid(), teacherId: oid(), subjectNameSnapshot: 'DISCIPLINA', ...extra,
});

test('regerar boletim com testScoreSource nulo salvo não quebra a validação', () => {
  const cleared = subjectEntry({ testScoreSource: null, score: null, observation: 'nota removida' });
  const untouched = subjectEntry({ score: 8, testScore: 8 });
  const card = hydrateCard([cleared, untouched]);

  const generated = [
    { subjectId: untouched.subjectId, teacherId: untouched.teacherId, subjectNameSnapshot: 'DISCIPLINA', score: null },
    { subjectId: cleared.subjectId, teacherId: cleared.teacherId, subjectNameSnapshot: 'DISCIPLINA', score: null },
    { subjectId: oid(), teacherId: oid(), subjectNameSnapshot: 'NOVA', score: null, testScoreSource: null },
  ];

  card.subjects = service._mergeSubjects(card.subjects, generated, 6);
  assert.equal(card.validateSync(), undefined);
  assert.equal(card.subjects[0].score, 8);
});

test('disciplina removida do horário com testScoreSource nulo continua válida', () => {
  const orphan = subjectEntry({ testScoreSource: null, observation: 'manter' });
  const card = hydrateCard([orphan]);
  card.subjects[0].testScoreSource; // leitura feita pelo fluxo real antes de regerar
  card.subjects = service._mergeSubjects(card.subjects, [
    { subjectId: oid(), teacherId: oid(), subjectNameSnapshot: 'OUTRA', score: null },
  ], 6);
  assert.equal(card.validateSync(), undefined);
  assert.equal(card.subjects.length, 2);
});

test('origem de importação real é preservada ao regerar', () => {
  const examId = oid();
  const imported = subjectEntry({
    testScore: 9,
    testScoreSource: { type: 'exam_result_import', examId, examTitle: 'Prova 1' },
  });
  const card = hydrateCard([imported]);
  card.subjects = service._mergeSubjects(card.subjects, [
    { subjectId: imported.subjectId, teacherId: imported.teacherId, subjectNameSnapshot: 'DISCIPLINA', score: null },
  ], 6);
  assert.equal(card.validateSync(), undefined);
  assert.equal(String(card.subjects[0].testScoreSource.examId), String(examId));
  assert.equal(card.subjects[0].testScoreSource.examTitle, 'Prova 1');
});
