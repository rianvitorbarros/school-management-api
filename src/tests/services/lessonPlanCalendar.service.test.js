const test = require('node:test');
const assert = require('node:assert/strict');

const {
    computeLessonCalendar,
    diffLessonSnapshot,
    dateKey,
} = require('../../api/services/lessonPlanCalendar.service');
const { nationalHolidays, nationalHolidaysBetween } = require('../../helpers/brazilianHolidays');

// 2º bimestre de exemplo: segunda 04/05/2026 a sexta 29/05/2026.
const TERM = {
    _id: 'term-2',
    titulo: '2º Bimestre',
    dataInicio: new Date('2026-05-04T03:00:00.000Z'), // meia-noite de Brasília
    dataFim: new Date('2026-05-29T03:00:00.000Z'),
};

const HORARIOS = [
    { _id: 'h-seg', dayOfWeek: 1, startTime: '07:30', endTime: '08:20', room: 'Sala 12' },
    { _id: 'h-qua', dayOfWeek: 3, startTime: '09:10', endTime: '10:00' },
    // Repetido (ex.: herdado + próprio): não pode virar aula dobrada.
    { _id: 'h-seg-dup', dayOfWeek: 1, startTime: '07:30', endTime: '08:20' },
];

function calendar(overrides = {}) {
    return computeLessonCalendar({ term: TERM, horarios: HORARIOS, ...overrides });
}

test('gera somente as aulas dos dias e horarios da grade dentro do bimestre', () => {
    const result = calendar();

    assert.equal(result.termStart, '2026-05-04');
    assert.equal(result.termEnd, '2026-05-29');
    assert.equal(result.slots.length, 2);
    // 4 semanas x (seg + qua) = 8 aulas
    assert.equal(result.lessons.length, 8);
    assert.ok(result.lessons.every((lesson) => [1, 3].includes(lesson.dayOfWeek)));
    assert.equal(result.lessons[0].key, '2026-05-04T07:30');
    assert.equal(result.lessons[0].room, 'Sala 12');
    assert.equal(result.weeks.length, 4);
    assert.deepEqual(result.weeks.map((week) => week.index), [1, 2, 3, 4]);
    assert.equal(result.weeks[0].startDate, '2026-05-04');
    assert.equal(result.weeks[0].endDate, '2026-05-08');
    assert.equal(result.totals.scheduledLessons, 8);
});

test('sem grade cadastrada, nao inventa aula', () => {
    const result = calendar({ horarios: [] });
    assert.equal(result.lessons.length, 0);
    assert.equal(result.weeks.length, 0);
});

test('feriado da escola e recesso de varios dias cancelam as aulas', () => {
    const result = calendar({
        events: [
            { _id: 'e1', eventType: 'Feriado', title: 'Aniversário da cidade', date: new Date('2026-05-06T00:00:00.000Z'), isSchoolWide: true },
            {
                _id: 'e2',
                eventType: 'Recesso',
                title: 'Semana do saco cheio',
                date: new Date('2026-05-18T03:00:00.000Z'),
                endDate: new Date('2026-05-22T03:00:00.000Z'),
                isSchoolWide: true,
            },
        ],
    });

    const cancelled = result.lessons.filter((lesson) => lesson.status === 'cancelled');
    assert.deepEqual(cancelled.map((lesson) => lesson.key), [
        '2026-05-06T09:10',
        '2026-05-18T07:30',
        '2026-05-20T09:10',
    ]);
    assert.equal(cancelled[0].cancelReason.type, 'holiday');
    assert.equal(cancelled[1].cancelReason.type, 'recess');
    assert.equal(cancelled[1].cancelReason.title, 'Semana do saco cheio');

    const recessWeek = result.weeks.find((week) => week.startDate === '2026-05-18');
    assert.equal(recessWeek.scheduledCount, 0);
    assert.equal(recessWeek.cancelledCount, 2);
    assert.equal(result.totals.weeksWithLessons, 3);
});

test('recesso que comeca antes do bimestre ainda cancela os primeiros dias', () => {
    const result = calendar({
        events: [{
            eventType: 'Recesso',
            title: 'Recesso',
            date: new Date('2026-04-27T00:00:00.000Z'),
            endDate: new Date('2026-05-04T00:00:00.000Z'),
        }],
    });
    assert.equal(result.lessons[0].status, 'cancelled');
    assert.equal(result.lessons[1].status, 'scheduled');
});

test('periodo nao letivo dentro do bimestre cancela as aulas', () => {
    const result = calendar({
        nonTeachingTerms: [{
            titulo: 'Recesso escolar',
            dataInicio: new Date('2026-05-25T00:00:00.000Z'),
            dataFim: new Date('2026-06-05T00:00:00.000Z'),
        }],
    });
    const lastWeek = result.lessons.filter((lesson) => lesson.date >= '2026-05-25');
    assert.equal(lastWeek.length, 2);
    assert.ok(lastWeek.every((lesson) => lesson.cancelReason?.type === 'non_teaching'));
});

test('feriado nacional cancela; ponto facultativo e outros eventos so avisam', () => {
    const term = {
        ...TERM,
        dataInicio: new Date('2026-04-27T00:00:00.000Z'),
        dataFim: new Date('2026-06-12T00:00:00.000Z'),
    };
    const result = computeLessonCalendar({
        term,
        horarios: [{ _id: 'h-sex', dayOfWeek: 5, startTime: '07:30', endTime: '08:20' }, { _id: 'h-qui', dayOfWeek: 4, startTime: '10:00' }],
        holidays: nationalHolidaysBetween('2026-04-27', '2026-06-12'),
        events: [
            { eventType: 'Prova', title: 'Prova de Matemática', date: new Date('2026-05-08T00:00:00.000Z'), subjectId: 'math' },
            { eventType: 'Prova', title: 'Prova de História', date: new Date('2026-05-08T00:00:00.000Z'), subjectId: 'history' },
        ],
        subjectId: 'math',
    });

    // 01/05/2026 (sexta) = Dia do Trabalho
    const labourDay = result.lessons.find((lesson) => lesson.date === '2026-05-01');
    assert.equal(labourDay.status, 'cancelled');
    assert.equal(labourDay.cancelReason.title, 'Dia do Trabalho');

    // 04/06/2026 (quinta) = Corpus Christi: aula mantida, com aviso
    const corpus = result.lessons.find((lesson) => lesson.date === '2026-06-04');
    assert.equal(corpus.status, 'scheduled');
    assert.equal(corpus.warnings[0].type, 'optional_holiday');

    // Aviso só da prova da própria disciplina
    const examDay = result.lessons.find((lesson) => lesson.date === '2026-05-08');
    assert.equal(examDay.status, 'scheduled');
    assert.deepEqual(examDay.warnings.map((warning) => warning.title), ['Prova de Matemática']);
});

test('feriados nacionais moveis de 2026', () => {
    const byName = Object.fromEntries(nationalHolidays(2026).map((holiday) => [holiday.name + holiday.date, holiday]));
    assert.ok(byName['Sexta-feira Santa2026-04-03']);
    assert.ok(byName['Corpus Christi2026-06-04'].optional);
    assert.ok(byName['Carnaval2026-02-16'].optional);
    assert.ok(byName['Dia Nacional de Zumbi e da Consciência Negra2026-11-20']);
});

test('dateKey le meia-noite UTC e meia-noite de Brasilia como o mesmo dia', () => {
    assert.equal(dateKey(new Date('2026-05-04T00:00:00.000Z')), '2026-05-04');
    assert.equal(dateKey(new Date('2026-05-04T03:00:00.000Z')), '2026-05-04');
    assert.equal(dateKey('2026-05-04'), '2026-05-04');
});

test('diff aponta aulas novas e removidas em relacao a foto do plano', () => {
    const before = calendar();
    const snapshot = before.lessons.map((lesson) => lesson.key);

    const after = calendar({
        horarios: [...HORARIOS, { _id: 'h-sex', dayOfWeek: 5, startTime: '07:30' }],
        events: [{ eventType: 'Feriado', title: 'Feriado municipal', date: new Date('2026-05-11T00:00:00.000Z') }],
    });

    const diff = diffLessonSnapshot(snapshot, after);
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.added.length, 4);
    assert.ok(diff.added.every((lesson) => lesson.dayOfWeek === 5));
    assert.deepEqual(diff.removed.map((lesson) => lesson.key), ['2026-05-11T07:30']);
    assert.equal(diff.removed[0].cancelReason.title, 'Feriado municipal');

    assert.equal(diffLessonSnapshot(snapshot, before).hasChanges, false);
});
