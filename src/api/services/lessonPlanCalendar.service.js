// src/api/services/lessonPlanCalendar.service.js
//
// Calendário real de aulas de um plano de aula: a grade efetiva da turma /
// disciplina / professor no bimestre, aplicada dia a dia nas datas do
// bimestre. Feriados (nacionais e da escola), recessos e períodos não
// letivos cancelam a aula daquele dia; pontos facultativos e outros eventos
// só viram aviso.
//
// Professor e coordenação leem sempre esta mesma lista, para ninguém
// planejar uma aula que não existe.

const Term = require('../models/periodo.model');
const Evento = require('../models/evento.model');
const HorarioService = require('./horario.service');
const { nationalHolidaysBetween } = require('../../helpers/brazilianHolidays');

const DAY_MS = 86400000;
// Brasil sem horário de verão desde 2019: datas da escola em UTC-3.
const SCHOOL_UTC_OFFSET_HOURS = -3;

const BLOCKING_EVENT_TYPES = new Set(['Feriado', 'Recesso']);

function normalizeId(value) {
    if (!value) return null;
    if (typeof value === 'string') return value;
    if (value._id) return String(value._id);
    return String(value);
}

function pad(value) {
    return String(value).padStart(2, '0');
}

/**
 * Dia do calendário (YYYY-MM-DD) de uma data salva. Meia-noite UTC é lida
 * como o próprio dia (datas gravadas "sem hora"); qualquer outro horário é
 * lido no fuso da escola (meia-noite de Brasília = 03:00 UTC).
 */
function dateKey(value) {
    if (!value) return null;
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const isUtcMidnight = date.getUTCHours() === 0 && date.getUTCMinutes() === 0;
    const local = isUtcMidnight ? date : new Date(date.getTime() + SCHOOL_UTC_OFFSET_HOURS * 3600000);
    return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`;
}

function keyToTime(key) {
    const [year, month, day] = key.split('-').map(Number);
    return Date.UTC(year, month - 1, day);
}

function addDays(key, days) {
    const date = new Date(keyToTime(key) + days * DAY_MS);
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** 0 = domingo ... 6 = sábado (mesma convenção de Horario.dayOfWeek). */
function dayOfWeekOf(key) {
    return new Date(keyToTime(key)).getUTCDay();
}

function mondayOf(key) {
    const dow = dayOfWeekOf(key);
    return addDays(key, dow === 0 ? -6 : 1 - dow);
}

function minKey(left, right) {
    return left <= right ? left : right;
}

function maxKey(left, right) {
    return left >= right ? left : right;
}

function lessonKeyOf(date, startTime) {
    return `${date}T${String(startTime || '').trim()}`;
}

function weekKeyOf(monday) {
    return `W${monday}`;
}

/** Horários da grade, sem repetição de dia + início. */
function normalizeSlots(horarios = []) {
    const byKey = new Map();
    for (const horario of horarios) {
        const dayOfWeek = Number(horario.dayOfWeek);
        const startTime = String(horario.startTime || '').trim();
        if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6 || !startTime) continue;
        const key = `${dayOfWeek}|${startTime}`;
        if (byKey.has(key)) continue;
        byKey.set(key, {
            horarioId: normalizeId(horario._id),
            dayOfWeek,
            startTime,
            endTime: String(horario.endTime || '').trim() || null,
            room: horario.room || null,
        });
    }
    return [...byKey.values()].sort((left, right) =>
        left.dayOfWeek - right.dayOfWeek || left.startTime.localeCompare(right.startTime));
}

function eachDay(startKey, endKey, callback) {
    for (let key = startKey; key <= endKey; key = addDays(key, 1)) callback(key);
}

/**
 * Monta o calendário a partir de dados já carregados (função pura, testável).
 *
 * @param {object} input
 * @param {object} input.term Periodo ({ _id, titulo, dataInicio, dataFim })
 * @param {Array} input.horarios grade efetiva (resolveEffectiveHorarios)
 * @param {Array} input.events eventos da escola/turma que cruzam o bimestre
 * @param {Array} input.nonTeachingTerms períodos 'NaoLetivo' que cruzam o bimestre
 * @param {Array} input.holidays feriados nacionais ({ date, name, optional })
 * @param {string} [input.subjectId] disciplina do plano (filtra avisos)
 */
function computeLessonCalendar({
    term,
    horarios = [],
    events = [],
    nonTeachingTerms = [],
    holidays = [],
    subjectId = null,
}) {
    const termStart = dateKey(term.dataInicio);
    const termEnd = dateKey(term.dataFim);
    const slots = normalizeSlots(horarios);

    const blockers = new Map();
    const block = (key, blocker) => {
        if (key < termStart || key > termEnd || blockers.has(key)) return;
        blockers.set(key, blocker);
    };
    const warnings = new Map();
    const warn = (key, warning) => {
        if (key < termStart || key > termEnd) return;
        if (!warnings.has(key)) warnings.set(key, []);
        warnings.get(key).push(warning);
    };

    // Ordem de prioridade do motivo exibido: evento da escola, período não
    // letivo e por fim o feriado nacional.
    for (const event of events) {
        const start = dateKey(event.date);
        if (!start) continue;
        const end = event.endDate ? maxKey(start, dateKey(event.endDate) || start) : start;
        if (BLOCKING_EVENT_TYPES.has(event.eventType)) {
            const type = event.eventType === 'Recesso' ? 'recess' : 'holiday';
            eachDay(maxKey(start, termStart), minKey(end, termEnd), (key) =>
                block(key, { type, title: event.title || event.eventType, eventId: normalizeId(event._id) }));
            continue;
        }
        const eventSubject = normalizeId(event.subjectId);
        if (eventSubject && subjectId && eventSubject !== String(subjectId)) continue;
        eachDay(maxKey(start, termStart), minKey(end, termEnd), (key) => warn(key, {
            type: 'event',
            eventType: event.eventType || 'Outro',
            title: event.title || event.eventType || 'Evento',
            startTime: event.startTime || null,
            endTime: event.endTime || null,
            eventId: normalizeId(event._id),
        }));
    }

    for (const period of nonTeachingTerms) {
        const start = dateKey(period.dataInicio);
        const end = dateKey(period.dataFim);
        if (!start || !end) continue;
        eachDay(maxKey(start, termStart), minKey(end, termEnd), (key) =>
            block(key, { type: 'non_teaching', title: period.titulo || 'Período não letivo' }));
    }

    for (const holiday of holidays) {
        if (holiday.optional) {
            warn(holiday.date, { type: 'optional_holiday', title: `${holiday.name} (ponto facultativo)` });
        } else {
            block(holiday.date, { type: 'holiday', title: holiday.name, national: true });
        }
    }

    const lessons = [];
    if (termStart && termEnd && slots.length > 0) {
        eachDay(termStart, termEnd, (key) => {
            const dow = dayOfWeekOf(key);
            for (const slot of slots) {
                if (slot.dayOfWeek !== dow) continue;
                const blocker = blockers.get(key) || null;
                lessons.push({
                    key: lessonKeyOf(key, slot.startTime),
                    date: key,
                    dayOfWeek: dow,
                    startTime: slot.startTime,
                    endTime: slot.endTime,
                    room: slot.room,
                    horarioId: slot.horarioId,
                    weekKey: weekKeyOf(mondayOf(key)),
                    status: blocker ? 'cancelled' : 'scheduled',
                    cancelReason: blocker,
                    warnings: warnings.get(key) || [],
                });
            }
        });
    }

    const weeksByKey = new Map();
    for (const lesson of lessons) {
        if (!weeksByKey.has(lesson.weekKey)) {
            const monday = lesson.weekKey.slice(1);
            weeksByKey.set(lesson.weekKey, {
                key: lesson.weekKey,
                monday,
                startDate: maxKey(monday, termStart),
                endDate: minKey(addDays(monday, 4), termEnd),
                lessonKeys: [],
                scheduledCount: 0,
                cancelledCount: 0,
            });
        }
        const week = weeksByKey.get(lesson.weekKey);
        week.lessonKeys.push(lesson.key);
        week.endDate = minKey(maxKey(week.endDate, lesson.date), termEnd);
        if (lesson.status === 'scheduled') week.scheduledCount += 1;
        else week.cancelledCount += 1;
    }
    const weeks = [...weeksByKey.values()]
        .sort((left, right) => left.monday.localeCompare(right.monday))
        .map((week, index) => ({ ...week, index: index + 1 }));

    const scheduled = lessons.filter((lesson) => lesson.status === 'scheduled');
    return {
        termId: normalizeId(term._id),
        termTitle: term.titulo || null,
        termStart,
        termEnd,
        slots,
        lessons,
        weeks,
        totals: {
            scheduledLessons: scheduled.length,
            cancelledLessons: lessons.length - scheduled.length,
            weeks: weeks.length,
            weeksWithLessons: weeks.filter((week) => week.scheduledCount > 0).length,
        },
    };
}

/** Aulas novas e removidas em relação à foto guardada no plano. */
function diffLessonSnapshot(snapshotKeys = [], calendar) {
    const current = new Set(calendar.lessons
        .filter((lesson) => lesson.status === 'scheduled')
        .map((lesson) => lesson.key));
    const previous = new Set(snapshotKeys);
    const added = calendar.lessons.filter((lesson) =>
        lesson.status === 'scheduled' && !previous.has(lesson.key));
    const removedKeys = [...previous].filter((key) => !current.has(key)).sort();
    const byKey = new Map(calendar.lessons.map((lesson) => [lesson.key, lesson]));
    const removed = removedKeys.map((key) => {
        const lesson = byKey.get(key);
        const [date, startTime] = key.split('T');
        return {
            key,
            date,
            startTime,
            // Ainda existe no calendário, mas foi cancelada (feriado/recesso novo).
            cancelReason: lesson?.cancelReason || null,
        };
    });
    return { added, removed, hasChanges: added.length > 0 || removed.length > 0 };
}

async function buildLessonCalendar({ schoolId, termId, classId, subjectId, teacherId = null }) {
    const term = await Term.findOne({ _id: termId, school_id: schoolId }).lean();
    if (!term) {
        const error = new Error('Bimestre não encontrado ou não pertence à sua escola.');
        error.statusCode = 404;
        throw error;
    }

    const filter = { termId, classId, subjectId };
    if (teacherId) filter.teacherId = teacherId;

    const [horarios, events, nonTeachingTerms] = await Promise.all([
        HorarioService.resolveEffectiveHorarios(filter, schoolId),
        Evento.find({
            school_id: schoolId,
            $and: [
                { $or: [{ isSchoolWide: true }, { classId }] },
                { date: { $lte: term.dataFim } },
                { $or: [{ date: { $gte: term.dataInicio } }, { endDate: { $gte: term.dataInicio } }] },
            ],
        }).lean(),
        Term.find({
            school_id: schoolId,
            tipo: 'NaoLetivo',
            dataInicio: { $lte: term.dataFim },
            dataFim: { $gte: term.dataInicio },
        }).lean(),
    ]);

    // Folga de um dia nas pontas, para não perder feriado por causa de fuso.
    const holidays = nationalHolidaysBetween(
        addDays(dateKey(term.dataInicio), -1),
        addDays(dateKey(term.dataFim), 1),
    );

    return computeLessonCalendar({ term, horarios, events, nonTeachingTerms, holidays, subjectId });
}

module.exports = {
    buildLessonCalendar,
    computeLessonCalendar,
    diffLessonSnapshot,
    dateKey,
    addDays,
    mondayOf,
    lessonKeyOf,
    weekKeyOf,
};
