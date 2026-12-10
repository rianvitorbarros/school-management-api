const test = require('node:test');
const assert = require('node:assert/strict');
const {
  findMissingAttendance, summarizeAttendance, summarizeGrades, upcomingBirthdays, dateKeyInZone, isoWeekday,
} = require('../../api/services/teacherOverview.service');

// 2026-12-10 e quinta-feira (4).
const today = '2026-12-10';
const lessons = [
  { classId: 'c7b', className: '7º Ano B', subjectName: 'Matemática', dayOfWeek: 3, startTime: '09:30', endTime: '10:20' },
  { classId: 'c8a', className: '8º Ano A', subjectName: 'Matemática', dayOfWeek: 4, startTime: '10:40', endTime: '11:30' },
  { classId: 'c8a', className: '8º Ano A', subjectName: 'Matemática', dayOfWeek: 4, startTime: '07:30', endTime: '08:20' },
];

test('weekday and timezone helpers', () => {
  assert.equal(isoWeekday(today), 4);
  assert.equal(isoWeekday('2026-12-13'), 7);
  assert.equal(dateKeyInZone(new Date('2026-12-11T02:00:00Z'), 'America/Sao_Paulo'), '2026-12-10');
});

test('missing attendance: past lesson days without chamada, today only after last lesson ends', () => {
  const keys = new Map([['c8a', new Set(['2026-12-03'])]]);
  const before = findMissingAttendance({ lessons, attendanceKeysByClass: keys, todayKey: today, nowMinutes: 10 * 60, termStartKey: '2026-10-01', lookbackDays: 7 });
  // 09/12 (quarta) 7º B sem chamada; 03/12 (quinta) 8º A ja registrado; hoje 8º A ainda em aula.
  assert.deepEqual(before.map((m) => `${m.classId}@${m.date}`), ['c7b@2026-12-09']);

  const after = findMissingAttendance({ lessons, attendanceKeysByClass: keys, todayKey: today, nowMinutes: 12 * 60, termStartKey: '2026-10-01', lookbackDays: 7 });
  const todayEntry = after.find((m) => m.date === today);
  assert.equal(todayEntry.classId, 'c8a');
  assert.equal(todayEntry.startTime, '07:30', 'first lesson of the day');
});

test('missing attendance respects term start and holidays', () => {
  const out = findMissingAttendance({ lessons, attendanceKeysByClass: new Map(), todayKey: today, nowMinutes: 0, termStartKey: '2026-12-08', holidayKeys: new Set(['2026-12-09']) });
  assert.deepEqual(out, []);
});

test('attendance summary: class rate, students below 75% and weekly trend', () => {
  const rec = (s, p) => ({ studentId: s, status: p ? 'PRESENT' : 'ABSENT' });
  const docs = ['2026-12-01', '2026-12-02', '2026-12-08', '2026-12-09'].map((d, i) => ({
    classId: 'c7b', date: new Date(`${d}T00:00:00Z`), records: [rec('s1', true), rec('s2', i === 0)],
  }));
  docs.push({ classId: 'c7b', date: new Date('2026-09-01T00:00:00Z'), records: [rec('s2', false)] }); // fora do periodo
  const out = summarizeAttendance({ docs, todayKey: today, termStartKey: '2026-10-01', studentNames: new Map([['s2', 'Pedro Lima']]) });
  const c = out.classes.get('c7b');
  assert.equal(c.rate, 62.5);
  assert.deepEqual(c.atRisk, [{ studentId: 's2', name: 'Pedro Lima', rate: 25 }]);
  assert.equal(out.weeklyRates.length, 8);
  assert.equal(out.weeklyRates[7], 50);
  assert.equal(out.weeklyRates[6], 75);
});

test('grades: average normalized to 10 and applied evaluations without grades', () => {
  const evaluations = [
    { _id: 'e1', title: 'Prova 1', classInfo: 'c9a', date: new Date('2026-11-20'), maxScore: 20 },
    { _id: 'e2', title: 'Lista 4', classInfo: 'c9a', date: new Date('2026-12-01'), maxScore: 10 },
    { _id: 'e3', title: 'Trabalho futuro', classInfo: 'c9a', date: new Date('2026-12-20'), maxScore: 10 },
  ];
  const grades = [{ evaluation: 'e1', value: 16 }, { evaluation: 'e1', value: 12 }];
  const out = summarizeGrades({ evaluations, grades, todayKey: today });
  assert.equal(out.classes.get('c9a').average, 7);
  assert.equal(out.classes.get('c9a').graded, 1);
  assert.deepEqual(out.ungraded.map((u) => u.title), ['Lista 4']);
});

test('birthdays: today first, wraps the year and computes the age turned', () => {
  const students = [
    { _id: 'a', fullName: 'Lucas Andrade', birthDate: new Date('2013-12-10T00:00:00Z'), classId: 'c7b', className: '7º Ano B' },
    { _id: 'b', fullName: 'Marina Costa', birthDate: new Date('2012-12-12T00:00:00Z') },
    { _id: 'c', fullName: 'Ana Velha', birthDate: new Date('2012-12-09T00:00:00Z') },
    { _id: 'd', fullName: 'Rui Janeiro', birthDate: new Date('2014-01-05T00:00:00Z') },
    { _id: 'e', fullName: 'Sem data' },
  ];
  const out = upcomingBirthdays({ students, todayKey: today });
  assert.deepEqual(out.map((b) => [b.name, b.inDays, b.turningAge]), [['Lucas Andrade', 0, 13], ['Marina Costa', 2, 14], ['Rui Janeiro', 26, 13]]);
});

test('getOverview assembles agenda, classes, pendencies, events and birthdays', async () => {
  const models = {
    Periodo: require('../../api/models/periodo.model'),
    Enrollment: require('../../api/models/enrollment.model'),
    Attendance: require('../../api/models/attendance.model'),
    Evaluation: require('../../api/models/evaluation.model'),
    Grade: require('../../api/models/grade.model'),
    Exam: require('../../api/models/exam.model'),
    Evento: require('../../api/models/evento.model'),
    ActivityCorrection: require('../../api/models/activityCorrection.model'),
  };
  const query = (rows) => { const q = { populate: () => q, select: () => q, sort: () => q, lean: async () => rows }; return q; };
  const data = {
    Periodo: [{ _id: 't4', titulo: '4º Bimestre', tipo: 'Letivo', dataInicio: new Date('2026-10-01T00:00:00Z'), dataFim: new Date('2026-12-19T00:00:00Z') }],
    Horarios: [
      { _id: 'h1', classId: { _id: 'c7b', name: '7º Ano B' }, subjectId: { _id: 'm', name: 'Matemática' }, dayOfWeek: 3, startTime: '09:30', endTime: '10:20', room: 'Sala 12' },
      { _id: 'h2', classId: { _id: 'c8a', name: '8º Ano A' }, subjectId: { _id: 'm', name: 'Matemática' }, dayOfWeek: 4, startTime: '10:40', endTime: '11:30' },
    ],
    Enrollment: [{ student: { _id: 's1', fullName: 'Lucas Andrade', birthDate: new Date('2013-12-10T00:00:00Z') }, class: 'c7b' }],
    Attendance: [{ classId: 'c7b', date: new Date('2026-12-02T00:00:00Z'), records: [{ studentId: 's1', status: 'PRESENT' }] }],
    Evaluation: [{ _id: 'e1', title: 'Lista 4', classInfo: 'c8a', date: new Date('2026-12-01T00:00:00Z'), maxScore: 10 }],
    Grade: [],
    Exam: [{ _id: 'x1', title: 'Prova bimestral', class_id: 'c8a', applicationDate: new Date('2026-12-10T00:00:00Z') }],
    Evento: [{ _id: 'v1', title: 'Conselho de classe', eventType: 'Evento Escolar', date: new Date('2026-12-12T00:00:00Z'), startTime: '14:00' }],
  };
  const originals = [];
  const horarioService = require('../../api/services/horario.service');
  let horarioFilter = null;
  originals.push([horarioService, 'resolveEffectiveHorarios', horarioService.resolveEffectiveHorarios]);
  horarioService.resolveEffectiveHorarios = async (filter) => { horarioFilter = filter; return data.Horarios; };
  for (const [name, model] of Object.entries(models)) {
    if (name === 'ActivityCorrection') { originals.push([model, 'aggregate', model.aggregate]); model.aggregate = async () => [{ _id: 'c7b', count: 12, className: '7º Ano B' }]; continue; }
    originals.push([model, 'find', model.find]);
    model.find = () => query(data[name]);
  }
  try {
    const { getOverview } = require('../../api/services/teacherOverview.service');
    // 10/12/2026 12:00 em Sao Paulo.
    const out = await getOverview({ schoolId: '64b000000000000000000001', teacherId: '64b000000000000000000002', now: new Date('2026-12-10T15:00:00Z') });
    assert.deepEqual(horarioFilter, { teacherId: '64b000000000000000000002', termId: 't4' }, 'usa a grade efetiva do periodo');
    assert.equal(out.today, '2026-12-10');
    assert.equal(out.term.title, '4º Bimestre');
    assert.equal(out.term.daysLeft, 9);
    assert.equal(out.lessons.length, 2);
    assert.deepEqual(out.classes.map((c) => c.name), ['7º Ano B', '8º Ano A']);
    assert.equal(out.classes[0].studentCount, 1);
    assert.equal(out.classes[0].attendanceRate, 100);
    assert.equal(out.classes[0].pendingCorrections, 12);
    assert.ok(out.pending.missingAttendance.some((m) => m.classId === 'c7b' && m.date === '2026-12-09'));
    assert.ok(out.pending.missingAttendance.some((m) => m.classId === 'c8a' && m.date === '2026-12-10'), 'aula de hoje ja terminou');
    assert.deepEqual(out.pending.ungradedEvaluations.map((u) => u.title), ['Lista 4']);
    assert.deepEqual(out.pending.draftExams.map((e) => e.className), ['8º Ano A']);
    assert.equal(out.events[0].title, 'Conselho de classe');
    assert.equal(out.birthdays[0].turningAge, 13);
    assert.equal(out.birthdays[0].className, '7º Ano B');
  } finally {
    for (const [model, key, fn] of originals) model[key] = fn;
  }
});
