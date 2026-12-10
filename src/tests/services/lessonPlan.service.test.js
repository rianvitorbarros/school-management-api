const test = require('node:test');
const assert = require('node:assert/strict');

const LessonPlan = require('../../api/models/lessonPlan.model');
const Term = require('../../api/models/periodo.model');
const Evento = require('../../api/models/evento.model');
const HorarioService = require('../../api/services/horario.service');
const lessonPlanService = require('../../api/services/lessonPlan.service');
const { computeLessonCalendar } = require('../../api/services/lessonPlanCalendar.service');

const {
    skeletonEntries,
    syncEntries,
    convertEntries,
    applyEntryUpdates,
} = lessonPlanService;

const SCHOOL_ID = '507f1f77bcf86cd799439011';
const TERM_ID = '507f1f77bcf86cd799439012';
const CLASS_ID = '507f1f77bcf86cd799439013';
const SUBJECT_ID = '507f1f77bcf86cd799439014';
const TEACHER_ID = '507f1f77bcf86cd799439015';
const OTHER_TEACHER_ID = '507f1f77bcf86cd799439016';
const COORDINATOR_ID = '507f1f77bcf86cd799439017';

const TERM = {
    _id: TERM_ID,
    titulo: '2º Bimestre',
    dataInicio: new Date('2026-05-04T00:00:00.000Z'),
    dataFim: new Date('2026-05-15T00:00:00.000Z'),
};
const HORARIOS = [
    { _id: 'h-seg', dayOfWeek: 1, startTime: '07:30', endTime: '08:20', classId: { _id: CLASS_ID, name: '7º A' }, subjectId: { _id: SUBJECT_ID, name: 'Matemática' } },
    { _id: 'h-qua', dayOfWeek: 3, startTime: '09:10', endTime: '10:00', classId: { _id: CLASS_ID, name: '7º A' }, subjectId: { _id: SUBJECT_ID, name: 'Matemática' } },
];

const teacher = { id: TEACHER_ID, fullName: 'Prof. Ana', roles: ['professor'], school_id: SCHOOL_ID };
const otherTeacher = { id: OTHER_TEACHER_ID, fullName: 'Prof. Beto', roles: ['professor'], school_id: SCHOOL_ID };
const coordinator = { id: COORDINATOR_ID, fullName: 'Coord. Carla', roles: ['coordenador'], school_id: SCHOOL_ID };

function calendar(horarios = HORARIOS, extra = {}) {
    return computeLessonCalendar({ term: TERM, horarios, ...extra });
}

function queryResult(value) {
    return {
        populate() { return this; },
        select() { return this; },
        sort() { return this; },
        limit() { return this; },
        lean() { return Promise.resolve(value); },
        then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
    };
}

function installHarness(t, { plan = null, horarios = HORARIOS } = {}) {
    t.mock.method(Term, 'findOne', () => queryResult(TERM));
    t.mock.method(Term, 'find', () => queryResult([]));
    t.mock.method(Evento, 'find', () => queryResult([]));
    t.mock.method(HorarioService, 'resolveEffectiveHorarios', async (filter) =>
        (!filter.teacherId || filter.teacherId === TEACHER_ID ? horarios : []));
    t.mock.method(LessonPlan, 'findOne', (query) => {
        if (query && query._id) return queryResult(plan && String(query._id) === String(plan._id) ? plan : null);
        return queryResult(null);
    });
    t.mock.method(LessonPlan.prototype, 'save', async function save() { return this; });
    t.mock.method(LessonPlan.prototype, 'populate', async function populate() { return this; });
    const created = [];
    t.mock.method(LessonPlan, 'create', async (data) => {
        const doc = new LessonPlan(data);
        created.push(doc);
        return doc;
    });
    return { created };
}

function newPlan(overrides = {}) {
    const cal = calendar();
    const mode = overrides.planningMode || 'weekly';
    return new LessonPlan({
        school_id: SCHOOL_ID,
        termId: TERM_ID,
        classId: CLASS_ID,
        subjectId: SUBJECT_ID,
        teacherId: TEACHER_ID,
        planningMode: mode,
        status: 'draft',
        entries: skeletonEntries(cal, mode),
        lessonSnapshot: cal.lessons.map((lesson) => lesson.key),
        ...overrides,
    });
}

// ---------------------------------------------------------------------------
// Estrutura
// ---------------------------------------------------------------------------

test('esqueleto semanal tem uma entrada por semana com aula; diario uma por aula', () => {
    const cal = calendar(HORARIOS, {
        events: [{ eventType: 'Recesso', title: 'Recesso', date: '2026-05-11', endDate: '2026-05-15' }],
    });
    const weekly = skeletonEntries(cal, 'weekly');
    assert.deepEqual(weekly.map((entry) => entry.key), ['W2026-05-04']);
    assert.deepEqual(weekly[0].lessonKeys, ['2026-05-04T07:30', '2026-05-06T09:10']);

    const daily = skeletonEntries(cal, 'daily');
    assert.deepEqual(daily.map((entry) => entry.key), ['2026-05-04T07:30', '2026-05-06T09:10']);
});

test('sincronizar mantem o escrito, cria o novo e guarda como orfao o que sumiu com conteudo', () => {
    const before = calendar();
    const entries = skeletonEntries(before, 'daily').map((entry) => ({ ...entry, content: '', methodologies: [], activities: [] }));
    entries[0].content = 'Frações equivalentes';
    entries[1].content = 'Simplificação'; // 2026-05-06T09:10, vai virar feriado

    const after = calendar([...HORARIOS, { _id: 'h-sex', dayOfWeek: 5, startTime: '07:30' }], {
        events: [{ eventType: 'Feriado', title: 'Feriado municipal', date: '2026-05-06' }],
    });
    const synced = syncEntries(entries, after, 'daily');

    const byKey = Object.fromEntries(synced.map((entry) => [entry.key, entry]));
    assert.equal(byKey['2026-05-04T07:30'].content, 'Frações equivalentes');
    assert.equal(byKey['2026-05-04T07:30'].orphaned, false);
    assert.equal(byKey['2026-05-06T09:10'].orphaned, true);
    assert.equal(byKey['2026-05-08T07:30'].content, '');
    // aula vazia removida (13/05 continua) e aulas sem conteúdo que sumiram não ficam
    assert.ok(!synced.some((entry) => entry.orphaned && !entry.content));
});

test('semanal -> diario copia o conteudo da semana e distribui as atividades', () => {
    const cal = calendar();
    const weekly = skeletonEntries(cal, 'weekly').map((entry) => ({ ...entry, content: '', methodologies: [], activities: [] }));
    weekly[0].content = 'Frações';
    weekly[0].methodologies = ['Aula expositiva'];
    weekly[0].activities = [
        { title: 'Lista em dupla', lessonKey: '2026-05-06T09:10' },
        { title: 'Leitura', lessonKey: null },
    ];

    const daily = convertEntries(weekly, cal, 'daily');
    const first = daily.find((entry) => entry.key === '2026-05-04T07:30');
    const second = daily.find((entry) => entry.key === '2026-05-06T09:10');
    assert.equal(first.content, 'Frações');
    assert.deepEqual(first.methodologies, ['Aula expositiva']);
    assert.deepEqual(first.activities.map((activity) => activity.title), ['Leitura']);
    assert.deepEqual(second.activities.map((activity) => activity.title), ['Lista em dupla']);
    assert.equal(second.activities[0].lessonKey, '2026-05-06T09:10');
    // semana 2 sem conteúdo: aulas vazias
    assert.equal(daily.find((entry) => entry.key === '2026-05-11T07:30').content, '');
});

test('diario -> semanal junta as aulas indicando o dia quando os textos diferem', () => {
    const cal = calendar();
    const daily = skeletonEntries(cal, 'daily').map((entry) => ({ ...entry, content: '', methodologies: [], activities: [] }));
    daily[0].content = 'Frações equivalentes';
    daily[0].methodologies = ['Aula expositiva'];
    daily[1].content = 'Simplificação';
    daily[1].methodologies = ['Aula expositiva', 'Trabalho em grupo'];
    daily[1].activities = [{ title: 'Lista' }];
    daily[2].content = 'Revisão';
    daily[3].content = 'Revisão';

    const weekly = convertEntries(daily, cal, 'weekly');
    assert.equal(weekly[0].content, 'Seg 04/05: Frações equivalentes\nQua 06/05: Simplificação');
    assert.deepEqual(weekly[0].methodologies, ['Aula expositiva', 'Trabalho em grupo']);
    assert.equal(weekly[0].activities[0].lessonKey, '2026-05-06T09:10');
    assert.equal(weekly[1].content, 'Revisão');
});

test('atividade so pode ser marcada numa aula da propria semana', () => {
    const entries = skeletonEntries(calendar(), 'weekly');
    assert.throws(
        () => applyEntryUpdates(entries, [{ key: 'W2026-05-04', activities: [{ title: 'Prova', lessonKey: '2026-05-11T07:30' }] }], { actorId: TEACHER_ID, role: 'teacher' }),
        /aulas desta semana/,
    );
    assert.throws(
        () => applyEntryUpdates(entries, [{ key: 'W2030-01-01', content: 'x' }], { actorId: TEACHER_ID, role: 'teacher' }),
        /não encontrada/,
    );
    const changed = applyEntryUpdates(entries, [{
        key: 'W2026-05-04',
        content: '  Frações  ',
        methodologies: ['Aula expositiva', 'aula expositiva', ' ', 'Material concreto'],
        activities: [{ title: 'Prova', lessonKey: '2026-05-06T09:10', isAssessment: true }],
    }], { actorId: TEACHER_ID, role: 'teacher' });
    assert.equal(changed, 1);
    assert.equal(entries[0].content, 'Frações');
    assert.deepEqual(entries[0].methodologies, ['Aula expositiva', 'Material concreto']);
    assert.equal(entries[0].activities[0].isAssessment, true);
    assert.equal(entries[0].lastEditedByRole, 'teacher');
});

// ---------------------------------------------------------------------------
// Fluxo
// ---------------------------------------------------------------------------

test('professor so cria plano de turma e disciplina da propria grade', async (t) => {
    const { created } = installHarness(t);

    await assert.rejects(
        lessonPlanService.create({ termId: TERM_ID, classId: CLASS_ID, subjectId: SUBJECT_ID }, otherTeacher),
        (error) => error.statusCode === 403 && error.code === 'lesson_plan_not_in_schedule',
    );

    const result = await lessonPlanService.create(
        { termId: TERM_ID, classId: CLASS_ID, subjectId: SUBJECT_ID, planningMode: 'daily' },
        teacher,
    );
    assert.equal(created.length, 1);
    assert.equal(result.plan.planningMode, 'daily');
    assert.equal(result.plan.status, 'draft');
    assert.equal(result.plan.entries.length, 4);
    assert.equal(result.calendarChanges.hasChanges, false);
});

test('sem aula no bimestre nao cria plano vazio', async (t) => {
    installHarness(t);
    t.mock.method(Evento, 'find', () => queryResult([
        { eventType: 'Recesso', title: 'Recesso', date: '2026-05-04', endDate: '2026-05-15' },
    ]));
    await assert.rejects(
        lessonPlanService.create({ termId: TERM_ID, classId: CLASS_ID, subjectId: SUBJECT_ID }, teacher),
        (error) => error.statusCode === 422,
    );
});

test('outro professor nao abre o plano; coordenacao abre', async (t) => {
    const plan = newPlan();
    installHarness(t, { plan });

    await assert.rejects(lessonPlanService.getById(plan._id, otherTeacher), (error) => error.statusCode === 403);
    const detail = await lessonPlanService.getById(plan._id, coordinator);
    assert.equal(detail.summary.totalEntries, 2);
});

test('fluxo completo: rascunho -> enviado -> devolvido -> enviado -> aprovado (travado)', async (t) => {
    const plan = newPlan();
    installHarness(t, { plan });

    // Coordenação não edita rascunho do professor
    await assert.rejects(
        lessonPlanService.update(plan._id, { overview: { objectives: 'x' } }, coordinator),
        (error) => error.statusCode === 409,
    );

    // Envio vazio é bloqueado
    await assert.rejects(lessonPlanService.submit(plan._id, teacher), (error) => error.statusCode === 422);

    await lessonPlanService.update(plan._id, {
        overview: { objectives: 'Dominar frações' },
        entries: [{ key: 'W2026-05-04', content: 'Frações equivalentes', methodologies: ['Aula expositiva'] }],
    }, teacher);
    await lessonPlanService.submit(plan._id, teacher);
    assert.equal(plan.status, 'submitted');

    // Professor não edita enquanto está com a coordenação
    await assert.rejects(
        lessonPlanService.update(plan._id, { overview: { objectives: 'y' } }, teacher),
        (error) => error.statusCode === 409,
    );

    // Coordenação ajusta (fica no histórico) e devolve com parecer obrigatório
    await lessonPlanService.update(plan._id, { entries: [{ key: 'W2026-05-11', content: 'Revisão' }] }, coordinator);
    assert.equal(plan.entries.find((entry) => entry.key === 'W2026-05-11').lastEditedByRole, 'coordination');
    assert.ok(plan.history.some((item) => item.action === 'edited_by_coordination'));

    await assert.rejects(lessonPlanService.requestChanges(plan._id, { note: ' ' }, coordinator), (error) => error.statusCode === 400);
    await assert.rejects(lessonPlanService.approve(plan._id, {}, teacher), (error) => error.statusCode === 403);
    await lessonPlanService.requestChanges(plan._id, { note: 'Incluir avaliação diagnóstica.' }, coordinator);
    assert.equal(plan.status, 'changes_requested');
    assert.equal(plan.reviewNote, 'Incluir avaliação diagnóstica.');

    await lessonPlanService.submit(plan._id, teacher);
    await lessonPlanService.approve(plan._id, { note: 'Ótimo plano.' }, coordinator);
    assert.equal(plan.status, 'approved');

    // Aprovado: ninguém edita; só a coordenação reabre
    await assert.rejects(
        lessonPlanService.update(plan._id, { overview: { objectives: 'z' } }, teacher),
        (error) => error.statusCode === 409 && /reabrir/.test(error.message),
    );
    await assert.rejects(
        lessonPlanService.changePlanningMode(plan._id, { planningMode: 'daily' }, teacher),
        (error) => error.statusCode === 409,
    );
    await lessonPlanService.reopen(plan._id, { note: 'Ajustar datas da prova.' }, coordinator);
    assert.equal(plan.status, 'changes_requested');
    assert.deepEqual(
        plan.history.map((item) => item.action),
        ['submitted', 'edited_by_coordination', 'changes_requested', 'submitted', 'approved', 'reopened'],
    );
});

test('plano aprovado continua aprovado quando a grade muda; so mostra o aviso', async (t) => {
    const plan = newPlan({ status: 'approved' });
    installHarness(t, { plan, horarios: [...HORARIOS, { _id: 'h-sex', dayOfWeek: 5, startTime: '07:30' }] });

    const detail = await lessonPlanService.getById(plan._id, teacher);
    assert.equal(detail.plan.status, 'approved');
    assert.equal(detail.calendarChanges.hasChanges, true);
    assert.equal(detail.calendarChanges.added.length, 2);

    const synced = await lessonPlanService.syncCalendar(plan._id, teacher);
    assert.equal(synced.plan.status, 'approved');
    assert.equal(synced.calendarChanges.hasChanges, false);
    assert.equal(plan.entries[0].lessonKeys.length, 3);
});

test('trocar de semanal para diario preserva o conteudo', async (t) => {
    const plan = newPlan();
    installHarness(t, { plan });
    await lessonPlanService.update(plan._id, { entries: [{ key: 'W2026-05-04', content: 'Frações' }] }, teacher);

    const detail = await lessonPlanService.changePlanningMode(plan._id, { planningMode: 'daily' }, teacher);
    assert.equal(detail.plan.planningMode, 'daily');
    assert.equal(detail.plan.entries.length, 4);
    assert.deepEqual(
        detail.plan.entries.filter((entry) => entry.content === 'Frações').map((entry) => entry.key),
        ['2026-05-04T07:30', '2026-05-06T09:10'],
    );
});

test('comentario da coordenacao numa semana especifica', async (t) => {
    const plan = newPlan({ status: 'submitted' });
    installHarness(t, { plan });

    await assert.rejects(
        lessonPlanService.addComment(plan._id, { entryKey: 'W1999-01-01', text: 'x' }, coordinator),
        (error) => error.statusCode === 400,
    );
    const detail = await lessonPlanService.addComment(plan._id, { entryKey: 'W2026-05-04', text: 'Incluir diagnóstica' }, coordinator);
    assert.equal(detail.plan.comments[0].authorRole, 'coordination');
    assert.equal(detail.summary.openComments, 1);

    const commentId = plan.comments[0]._id;
    const resolved = await lessonPlanService.setCommentResolved(plan._id, commentId, { resolved: true }, teacher);
    assert.equal(resolved.summary.openComments, 0);
});

test('resolver um comentario encerra a conversa da semana, inclusive a resposta do professor', async (t) => {
    const plan = newPlan({ status: 'changes_requested' });
    installHarness(t, { plan });

    await lessonPlanService.addComment(plan._id, { entryKey: 'W2026-05-04', text: 'Incluir diagnóstica' }, coordinator);
    await lessonPlanService.addComment(plan._id, { text: 'Comentário geral do plano' }, coordinator);
    const reply = await lessonPlanService.addComment(plan._id, { entryKey: 'W2026-05-04', text: 'Incluí na semana 1.' }, teacher);
    assert.equal(reply.summary.openComments, 3);

    const first = plan.comments[0]._id;
    const resolved = await lessonPlanService.setCommentResolved(plan._id, first, { resolved: true }, teacher);
    assert.equal(resolved.summary.openComments, 1, 'só o comentário de outra conversa continua aberto');
    assert.equal(plan.comments[2].resolved, true);
    assert.equal(plan.comments[1].resolved, false);

    const reopened = await lessonPlanService.setCommentResolved(plan._id, first, { resolved: false }, coordinator);
    assert.equal(reopened.summary.openComments, 2, 'reabrir afeta só o comentário escolhido');
});
