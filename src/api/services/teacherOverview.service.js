// src/api/services/teacherOverview.service.js
//
// Painel do Professor: junta numa unica resposta o que o professor logado
// precisa ver ao abrir o sistema (agenda, turmas, pendencias, calendario e
// aniversariantes). As regras ficam em funcoes puras, testadas sem banco.

const horarioService = require('./horario.service');
const Periodo = require('../models/periodo.model');
const Attendance = require('../models/attendance.model');
const Enrollment = require('../models/enrollment.model');
const Evaluation = require('../models/evaluation.model');
const Grade = require('../models/grade.model');
const Exam = require('../models/exam.model');
const Evento = require('../models/evento.model');
const ActivityCorrection = require('../models/activityCorrection.model');

const TIME_ZONE = process.env.SCHOOL_TIME_ZONE || process.env.ATTENDANCE_TIME_ZONE || 'America/Sao_Paulo';
const DAY_MS = 24 * 3600 * 1000;
const MISSING_ATTENDANCE_LOOKBACK_DAYS = 7;
const TREND_WEEKS = 8;
const AT_RISK_RATE = 75;
const AT_RISK_MIN_RECORDS = 4;
const BIRTHDAY_WINDOW_DAYS = 31;
const EVENT_WINDOW_DAYS = 30;

const idOf = (value) => (value && value._id ? String(value._id) : value ? String(value) : null);

// --- datas como "AAAA-MM-DD" no fuso da escola --------------------------------

function dateKeyInZone(date, timeZone = TIME_ZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(date));
  const by = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${by.year}-${by.month}-${by.day}`;
}

function minutesInZone(date, timeZone = TIME_ZONE) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(date));
  const by = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return Number(by.hour) * 60 + Number(by.minute);
}

// Datas guardadas como meia-noite (UTC no servidor) ou como instante: a chave
// do dia e lida em UTC, que e como o restante da API grava frequencia/eventos.
const storedDateKey = (date) => new Date(date).toISOString().slice(0, 10);

const keyToUtc = (key) => new Date(`${key}T00:00:00.000Z`);
const addDaysKey = (key, days) => new Date(keyToUtc(key).getTime() + days * DAY_MS).toISOString().slice(0, 10);
const diffDays = (fromKey, toKey) => Math.round((keyToUtc(toKey) - keyToUtc(fromKey)) / DAY_MS);

// 1 = segunda ... 7 = domingo (igual ao DateTime.weekday do Flutter).
function isoWeekday(key) {
  const day = keyToUtc(key).getUTCDay();
  return day === 0 ? 7 : day;
}
const sameWeekday = (horarioDay, weekday) => Number(horarioDay) === weekday || (weekday === 7 && Number(horarioDay) === 0);

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm || '0:0').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

// --- regras puras -------------------------------------------------------------

/**
 * Aulas dadas nos ultimos dias (dentro do periodo letivo) cuja turma nao tem
 * chamada registrada. Hoje so conta depois que a ultima aula da turma terminou.
 */
function findMissingAttendance({ lessons, attendanceKeysByClass, todayKey, nowMinutes, termStartKey, holidayKeys = new Set(), lookbackDays = MISSING_ATTENDANCE_LOOKBACK_DAYS }) {
  const missing = [];
  for (let offset = 0; offset <= lookbackDays; offset += 1) {
    const key = addDaysKey(todayKey, -offset);
    if (termStartKey && key < termStartKey) break;
    if (holidayKeys.has(key)) continue;
    const weekday = isoWeekday(key);
    const byClass = new Map();
    for (const lesson of lessons) {
      if (!sameWeekday(lesson.dayOfWeek, weekday)) continue;
      const list = byClass.get(lesson.classId) || [];
      list.push(lesson);
      byClass.set(lesson.classId, list);
    }
    for (const [classId, dayLessons] of byClass) {
      if (attendanceKeysByClass.get(classId)?.has(key)) continue;
      const sorted = dayLessons.sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));
      const last = sorted[sorted.length - 1];
      if (offset === 0 && toMinutes(last.endTime) > nowMinutes) continue;
      missing.push({
        classId,
        className: sorted[0].className,
        subjectName: sorted[0].subjectName,
        date: key,
        startTime: sorted[0].startTime,
        daysAgo: offset,
      });
    }
  }
  return missing;
}

/** Frequencia por turma, alunos abaixo do limite e tendencia semanal. */
function summarizeAttendance({ docs, todayKey, termStartKey, studentNames = new Map(), weeks = TREND_WEEKS }) {
  const perClass = new Map();
  const weekly = Array.from({ length: weeks }, () => ({ present: 0, total: 0 }));
  for (const doc of docs) {
    const key = storedDateKey(doc.date);
    const classId = idOf(doc.classId);
    const ago = diffDays(key, todayKey);
    const week = Math.floor(ago / 7);
    const inTerm = !termStartKey || key >= termStartKey;
    const entry = perClass.get(classId) || { present: 0, total: 0, students: new Map() };
    for (const record of doc.records || []) {
      const present = record.status === 'PRESENT' ? 1 : 0;
      if (week >= 0 && week < weeks) {
        weekly[weeks - 1 - week].present += present;
        weekly[weeks - 1 - week].total += 1;
      }
      if (!inTerm) continue;
      entry.present += present;
      entry.total += 1;
      const sid = idOf(record.studentId);
      const s = entry.students.get(sid) || { present: 0, total: 0 };
      s.present += present;
      s.total += 1;
      entry.students.set(sid, s);
    }
    perClass.set(classId, entry);
  }
  const rate = (p, t) => (t > 0 ? Math.round((p / t) * 1000) / 10 : null);
  const classes = new Map();
  for (const [classId, entry] of perClass) {
    const atRisk = [];
    for (const [studentId, s] of entry.students) {
      const r = rate(s.present, s.total);
      if (s.total >= AT_RISK_MIN_RECORDS && r < AT_RISK_RATE) {
        atRisk.push({ studentId, name: studentNames.get(studentId) || 'Aluno', rate: r });
      }
    }
    atRisk.sort((a, b) => a.rate - b.rate);
    classes.set(classId, { rate: rate(entry.present, entry.total), atRisk });
  }
  const weeklyRates = weekly.map((w) => rate(w.present, w.total));
  const half = Math.floor(weeks / 2);
  const sum = (list) => list.reduce((acc, w) => ({ present: acc.present + w.present, total: acc.total + w.total }), { present: 0, total: 0 });
  const recent = sum(weekly.slice(half));
  const before = sum(weekly.slice(0, half));
  return {
    classes,
    weeklyRates,
    trend: { current: rate(recent.present, recent.total), previous: rate(before.present, before.total) },
  };
}

/** Media (0 a 10) por turma e avaliacoes ja aplicadas sem nenhuma nota. */
function summarizeGrades({ evaluations, grades, todayKey }) {
  const byEvaluation = new Map();
  for (const grade of grades) {
    const id = idOf(grade.evaluation);
    const list = byEvaluation.get(id) || [];
    list.push(grade.value);
    byEvaluation.set(id, list);
  }
  const classes = new Map();
  const ungraded = [];
  for (const evaluation of evaluations) {
    const classId = idOf(evaluation.classInfo);
    const entry = classes.get(classId) || { sum: 0, count: 0, total: 0, graded: 0 };
    const values = byEvaluation.get(idOf(evaluation._id)) || [];
    const applied = storedDateKey(evaluation.date) <= todayKey;
    entry.total += 1;
    if (values.length) {
      entry.graded += 1;
      const max = Number(evaluation.maxScore) > 0 ? Number(evaluation.maxScore) : 10;
      for (const value of values) {
        entry.sum += (Number(value) / max) * 10;
        entry.count += 1;
      }
    } else if (applied) {
      ungraded.push({ id: idOf(evaluation._id), title: evaluation.title, classId, date: storedDateKey(evaluation.date) });
    }
    classes.set(classId, entry);
  }
  const result = new Map();
  for (const [classId, e] of classes) {
    result.set(classId, {
      average: e.count ? Math.round((e.sum / e.count) * 10) / 10 : null,
      evaluations: e.total,
      graded: e.graded,
    });
  }
  return { classes: result, ungraded };
}

/** Proximos aniversarios (inclui hoje) dentro da janela, ordenados. */
function upcomingBirthdays({ students, todayKey, windowDays = BIRTHDAY_WINDOW_DAYS }) {
  const year = Number(todayKey.slice(0, 4));
  const list = [];
  for (const student of students) {
    if (!student.birthDate) continue;
    const birthKey = storedDateKey(student.birthDate);
    const monthDay = birthKey.slice(5);
    let nextKey = `${year}-${monthDay}`;
    if (monthDay === '02-29' && !(year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0))) nextKey = `${year}-02-28`;
    if (nextKey < todayKey) nextKey = `${year + 1}-${monthDay === '02-29' ? '02-28' : monthDay}`;
    const inDays = diffDays(todayKey, nextKey);
    if (inDays > windowDays) continue;
    list.push({
      studentId: idOf(student._id),
      name: student.fullName,
      classId: student.classId,
      className: student.className,
      date: nextKey,
      inDays,
      turningAge: Number(nextKey.slice(0, 4)) - Number(birthKey.slice(0, 4)),
    });
  }
  return list.sort((a, b) => a.inDays - b.inDays || a.name.localeCompare(b.name, 'pt-BR'));
}

// --- consulta -----------------------------------------------------------------

async function findCurrentTerm(schoolId, todayKey) {
  const now = keyToUtc(todayKey);
  const terms = await Periodo.find({ school_id: schoolId, tipo: 'Letivo' }).sort({ dataInicio: 1 }).lean();
  const current = terms.find((t) => storedDateKey(t.dataInicio) <= todayKey && storedDateKey(t.dataFim) >= todayKey);
  if (current) return current;
  // Entre periodos (ferias, recesso): usa o proximo, senao o ultimo que terminou.
  return terms.find((t) => t.dataInicio > now) || terms.filter((t) => t.dataFim < now).pop() || null;
}

async function getOverview({ schoolId, teacherId, now = new Date() }) {
  const todayKey = dateKeyInZone(now);
  const nowMinutes = minutesInZone(now);
  const term = await findCurrentTerm(schoolId, todayKey);

  const base = {
    generatedAt: now.toISOString(),
    today: todayKey,
    nowMinutes,
    term: null,
    lessons: [],
    classes: [],
    pending: { missingAttendance: [], ungradedEvaluations: [], draftExams: [], pendingCorrections: [], studentsAtRisk: [] },
    attendance: { weeklyRates: [], trend: { current: null, previous: null } },
    events: [],
    birthdays: [],
  };
  if (!term) return base;

  const termStartKey = storedDateKey(term.dataInicio);
  const termEndKey = storedDateKey(term.dataFim);
  base.term = {
    id: idOf(term._id),
    title: term.titulo,
    startDate: termStartKey,
    endDate: termEndKey,
    daysLeft: Math.max(0, diffDays(todayKey, termEndKey)),
    isCurrent: termStartKey <= todayKey && termEndKey >= todayKey,
  };

  // Usa a grade EFETIVA do periodo (a mesma da Grade Horaria): em escolas com
  // "grade unica no ano" os horarios ficam gravados num periodo anterior e sao
  // herdados pelos seguintes, entao buscar so pelo termId atual vem vazio.
  const horarios = await horarioService.resolveEffectiveHorarios(
    { teacherId: String(teacherId), termId: String(term._id) },
    schoolId,
  );

  const lessons = horarios
    .filter((h) => h.classId && h.classId.status !== 'Encerrada' && h.classId.status !== 'Cancelada')
    .map((h) => ({
      id: idOf(h._id),
      classId: idOf(h.classId),
      className: h.classId.name,
      subjectId: idOf(h.subjectId),
      subjectName: h.subjectId?.name || '',
      dayOfWeek: h.dayOfWeek === 0 ? 7 : h.dayOfWeek,
      startTime: h.startTime,
      endTime: h.endTime,
      room: h.room || '',
    }))
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || toMinutes(a.startTime) - toMinutes(b.startTime));
  base.lessons = lessons;

  const classIds = [...new Set(lessons.map((l) => l.classId))];
  if (!classIds.length) return base;
  const classNames = new Map(lessons.map((l) => [l.classId, l.className]));

  const trendStartKey = addDaysKey(todayKey, -(TREND_WEEKS * 7 - 1));
  const attendanceFrom = keyToUtc(termStartKey < trendStartKey ? termStartKey : trendStartKey);
  const eventsUntil = keyToUtc(addDaysKey(todayKey, EVENT_WINDOW_DAYS + 1));

  const [enrollments, attendanceDocs, evaluations, exams, corrections, events] = await Promise.all([
    Enrollment.find({ school_id: schoolId, class: { $in: classIds }, status: 'Ativa' })
      .populate('student', 'fullName birthDate')
      .select('student class')
      .lean(),
    Attendance.find({ schoolId, classId: { $in: classIds }, date: { $gte: attendanceFrom, $lt: keyToUtc(addDaysKey(todayKey, 1)) } })
      .select('classId date records.studentId records.status')
      .lean(),
    Evaluation.find({ school: schoolId, teacher: teacherId, classInfo: { $in: classIds }, date: { $gte: keyToUtc(termStartKey), $lt: keyToUtc(addDaysKey(termEndKey, 1)) } })
      .select('title classInfo date maxScore')
      .lean(),
    Exam.find({
      school_id: schoolId,
      teacher_id: teacherId,
      status: 'DRAFT',
      applicationDate: { $lt: keyToUtc(addDaysKey(todayKey, 8)), $gte: keyToUtc(addDaysKey(todayKey, -14)) },
    }).select('title class_id applicationDate').lean(),
    ActivityCorrection.aggregate([
      { $match: { schoolId: toObjectId(schoolId), teacherId: toObjectId(teacherId), status: 'pending' } },
      { $group: { _id: '$classId', count: { $sum: 1 }, className: { $first: '$snapshot.className' }, activityTitle: { $first: '$snapshot.activityTitle' } } },
    ]),
    Evento.find({
      school_id: schoolId,
      date: { $gte: keyToUtc(addDaysKey(todayKey, -MISSING_ATTENDANCE_LOOKBACK_DAYS)), $lt: eventsUntil },
      $or: [{ classId: null }, { classId: { $exists: false } }, { classId: { $in: classIds } }],
    }).select('title eventType date startTime endTime classId').sort({ date: 1 }).lean(),
  ]);

  const students = [];
  const studentNames = new Map();
  const studentCount = new Map();
  for (const enrollment of enrollments) {
    if (!enrollment.student) continue;
    const classId = idOf(enrollment.class);
    studentCount.set(classId, (studentCount.get(classId) || 0) + 1);
    studentNames.set(idOf(enrollment.student._id), enrollment.student.fullName);
    students.push({ ...enrollment.student, classId, className: classNames.get(classId) });
  }

  const attendanceKeysByClass = new Map();
  for (const doc of attendanceDocs) {
    const classId = idOf(doc.classId);
    const set = attendanceKeysByClass.get(classId) || new Set();
    set.add(storedDateKey(doc.date));
    attendanceKeysByClass.set(classId, set);
  }
  const holidayKeys = new Set(events.filter((e) => e.eventType === 'Feriado').map((e) => storedDateKey(e.date)));

  const missingAttendance = findMissingAttendance({ lessons, attendanceKeysByClass, todayKey, nowMinutes, termStartKey, holidayKeys });
  const attendance = summarizeAttendance({ docs: attendanceDocs, todayKey, termStartKey, studentNames });

  const grades = evaluations.length
    ? await Grade.find({ evaluation: { $in: evaluations.map((e) => e._id) } }).select('evaluation value').lean()
    : [];
  const gradeSummary = summarizeGrades({ evaluations, grades, todayKey });

  const subjectsByClass = new Map();
  for (const lesson of lessons) {
    const set = subjectsByClass.get(lesson.classId) || new Set();
    if (lesson.subjectName) set.add(lesson.subjectName);
    subjectsByClass.set(lesson.classId, set);
  }
  const correctionsByClass = new Map(corrections.map((c) => [idOf(c._id), c]));

  base.classes = classIds
    .map((classId) => {
      const att = attendance.classes.get(classId) || { rate: null, atRisk: [] };
      const gr = gradeSummary.classes.get(classId) || { average: null, evaluations: 0, graded: 0 };
      return {
        classId,
        name: classNames.get(classId),
        subjects: [...(subjectsByClass.get(classId) || [])],
        studentCount: studentCount.get(classId) || 0,
        attendanceRate: att.rate,
        studentsAtRisk: att.atRisk.length,
        gradeAverage: gr.average,
        evaluations: gr.evaluations,
        gradedEvaluations: gr.graded,
        pendingCorrections: correctionsByClass.get(classId)?.count || 0,
        missingAttendance: missingAttendance.filter((m) => m.classId === classId).length,
        ungradedEvaluations: gradeSummary.ungraded.filter((u) => u.classId === classId).length,
        draftExams: exams.filter((e) => idOf(e.class_id) === classId).length,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { numeric: true }));

  base.pending = {
    missingAttendance,
    ungradedEvaluations: gradeSummary.ungraded.map((u) => ({ ...u, className: classNames.get(u.classId) })),
    draftExams: exams
      .filter((e) => classNames.has(idOf(e.class_id)))
      .map((e) => ({ id: idOf(e._id), title: e.title, classId: idOf(e.class_id), className: classNames.get(idOf(e.class_id)), applicationDate: storedDateKey(e.applicationDate) }))
      .sort((a, b) => a.applicationDate.localeCompare(b.applicationDate)),
    pendingCorrections: corrections
      .map((c) => ({ classId: idOf(c._id), className: classNames.get(idOf(c._id)) || c.className || '', count: c.count, activityTitle: c.activityTitle || '' }))
      .sort((a, b) => b.count - a.count),
    studentsAtRisk: classIds.flatMap((classId) =>
      (attendance.classes.get(classId)?.atRisk || []).map((s) => ({ ...s, classId, className: classNames.get(classId) }))),
  };
  base.attendance = { weeklyRates: attendance.weeklyRates, trend: attendance.trend };
  base.events = events
    .filter((e) => storedDateKey(e.date) >= todayKey)
    .slice(0, 8)
    .map((e) => ({ id: idOf(e._id), title: e.title, type: e.eventType, date: storedDateKey(e.date), startTime: e.startTime || '', endTime: e.endTime || '', classId: idOf(e.classId), className: e.classId ? classNames.get(idOf(e.classId)) || '' : '' }));
  base.birthdays = upcomingBirthdays({ students, todayKey });
  return base;
}

function toObjectId(value) {
  const mongoose = require('mongoose');
  return mongoose.Types.ObjectId.isValid(String(value)) ? new mongoose.Types.ObjectId(String(value)) : value;
}

module.exports = {
  getOverview,
  findMissingAttendance,
  summarizeAttendance,
  summarizeGrades,
  upcomingBirthdays,
  dateKeyInZone,
  isoWeekday,
};
