// src/api/services/lessonPlan.service.js
//
// Plano de aula bimestral (ensino regular).
//
// Fluxo: o professor cria (rascunho) -> preenche por semana ou por aula ->
// envia -> a coordenação aprova ou devolve para ajuste (com parecer). A
// coordenação pode comentar e fazer pequenos ajustes enquanto o plano está
// aguardando revisão; cada ajuste fica no histórico. Plano aprovado fica
// travado; a coordenação pode reabri-lo (volta para ajuste).
//
// As aulas vêm sempre do calendário calculado pela grade
// (lessonPlanCalendar.service). Se a grade mudar depois, o plano NÃO muda de
// status: ele só mostra o aviso e o professor sincroniza.

const LessonPlan = require('../models/lessonPlan.model');
const HorarioService = require('./horario.service');
const {
    buildLessonCalendar,
    diffLessonSnapshot,
} = require('./lessonPlanCalendar.service');

const MANAGER_ROLES = ['admin', 'coordenador', 'gestor'];
const TEACHER_EDITABLE = new Set(['draft', 'changes_requested']);
const COORDINATION_EDITABLE = new Set(['submitted']);

const MAX_TEXT = 8000;
const MAX_METHODOLOGIES = 20;
const MAX_ACTIVITIES = 30;

const planPopulation = [
    { path: 'classId', select: 'name grade shift schoolYear' },
    { path: 'subjectId', select: 'name level' },
    { path: 'teacherId', select: 'fullName' },
    { path: 'termId', select: 'titulo dataInicio dataFim tipo' },
    { path: 'reviewedBy', select: 'fullName' },
];

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------

function httpError(statusCode, message, code = null) {
    const error = new Error(message);
    error.statusCode = statusCode;
    if (code) error.code = code;
    return error;
}

function normalizeId(value) {
    if (!value) return null;
    if (typeof value === 'string') return value;
    if (value._id) return String(value._id);
    return String(value);
}

function rolesOf(actor) {
    return [
        ...(Array.isArray(actor?.roles) ? actor.roles : []),
        actor?.role,
    ]
        .map((role) => String(role || '').trim().toLowerCase())
        .filter(Boolean);
}

function isManager(actor) {
    return rolesOf(actor).some((role) => MANAGER_ROLES.includes(role));
}

function schoolIdOf(actor) {
    return actor?.school_id || actor?.schoolId;
}

function cleanText(value, max = MAX_TEXT) {
    if (value === null || value === undefined) return '';
    return String(value).trim().slice(0, max);
}

function cleanMethodologies(values) {
    if (!Array.isArray(values)) return [];
    const seen = new Set();
    const result = [];
    for (const value of values) {
        const text = cleanText(value, 120);
        const key = text.toLowerCase();
        if (!text || seen.has(key)) continue;
        seen.add(key);
        result.push(text);
        if (result.length >= MAX_METHODOLOGIES) break;
    }
    return result;
}

function hasContent(entry) {
    return Boolean(
        cleanText(entry?.content) ||
        (entry?.methodologies || []).length ||
        cleanText(entry?.methodologyNotes) ||
        cleanText(entry?.resources) ||
        cleanText(entry?.notes) ||
        (entry?.activities || []).some((activity) => cleanText(activity.title) || cleanText(activity.description)),
    );
}

function plain(entry) {
    return typeof entry?.toObject === 'function' ? entry.toObject() : { ...entry };
}

function weekdayShort(dateKey) {
    const [year, month, day] = dateKey.split('-').map(Number);
    const names = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
    return `${names[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]} ${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Estrutura do plano (funções puras)
// ---------------------------------------------------------------------------

/** Esqueleto de entradas a partir do calendário: uma por semana ou por aula. */
function skeletonEntries(calendar, mode) {
    const scheduled = calendar.lessons.filter((lesson) => lesson.status === 'scheduled');
    if (mode === 'daily') {
        return scheduled.map((lesson) => ({
            key: lesson.key,
            kind: 'lesson',
            weekKey: lesson.weekKey,
            startDate: lesson.date,
            endDate: lesson.date,
            lessonKeys: [lesson.key],
        }));
    }
    const scheduledKeys = new Set(scheduled.map((lesson) => lesson.key));
    return calendar.weeks
        .filter((week) => week.scheduledCount > 0)
        .map((week) => ({
            key: week.key,
            kind: 'week',
            weekKey: week.key,
            startDate: week.startDate,
            endDate: week.endDate,
            lessonKeys: week.lessonKeys.filter((key) => scheduledKeys.has(key)),
        }));
}

function emptyEntry(skeleton) {
    return {
        ...skeleton,
        content: '',
        methodologies: [],
        methodologyNotes: '',
        resources: '',
        notes: '',
        activities: [],
        orphaned: false,
    };
}

/**
 * Reaplica a estrutura do calendário atual sobre as entradas existentes:
 * mantém o que foi escrito, cria as semanas/aulas novas e guarda como
 * `orphaned` as que sumiram da grade mas tinham conteúdo.
 */
function syncEntries(existing, calendar, mode) {
    const byKey = new Map((existing || []).map((entry) => [entry.key, plain(entry)]));
    const result = skeletonEntries(calendar, mode).map((skeleton) => {
        const current = byKey.get(skeleton.key);
        byKey.delete(skeleton.key);
        return current
            ? { ...current, ...skeleton, orphaned: false }
            : emptyEntry(skeleton);
    });
    for (const leftover of byKey.values()) {
        if (hasContent(leftover)) result.push({ ...leftover, orphaned: true });
    }
    return result.sort((left, right) =>
        String(left.startDate || '').localeCompare(String(right.startDate || '')) ||
        String(left.key).localeCompare(String(right.key)));
}

function joinDistinct(values, separator = '\n') {
    const seen = new Set();
    return values
        .map((value) => cleanText(value))
        .filter((value) => value && !seen.has(value) && seen.add(value))
        .join(separator);
}

/**
 * Troca o formato do plano preservando o que foi escrito.
 * - semanal -> diário: cada aula recebe o conteúdo da sua semana; atividades
 *   vão para a aula marcada nelas (sem aula marcada: primeira aula da semana).
 * - diário -> semanal: a semana junta o conteúdo das aulas, identificando o
 *   dia de cada trecho quando os textos são diferentes.
 */
function convertEntries(existing, calendar, toMode) {
    const entries = (existing || []).map(plain);
    const target = skeletonEntries(calendar, toMode);

    if (toMode === 'daily') {
        const weeks = new Map(entries.filter((entry) => entry.kind === 'week').map((entry) => [entry.key, entry]));
        const firstLessonOfWeek = new Map();
        for (const skeleton of target) {
            if (!firstLessonOfWeek.has(skeleton.weekKey)) firstLessonOfWeek.set(skeleton.weekKey, skeleton.key);
        }
        const targetKeys = new Set(target.map((item) => item.key));
        const converted = target.map((skeleton) => {
            const week = weeks.get(skeleton.weekKey);
            if (!week) return emptyEntry(skeleton);
            const isFirst = firstLessonOfWeek.get(skeleton.weekKey) === skeleton.key;
            // Atividade sem aula marcada (ou numa aula que não existe mais)
            // fica na primeira aula da semana.
            const activities = (week.activities || []).filter((activity) =>
                activity.lessonKey === skeleton.key ||
                (isFirst && (!activity.lessonKey || !targetKeys.has(activity.lessonKey))));
            return {
                ...emptyEntry(skeleton),
                content: week.content || '',
                methodologies: [...(week.methodologies || [])],
                methodologyNotes: week.methodologyNotes || '',
                resources: week.resources || '',
                notes: week.notes || '',
                activities: activities.map((activity) => ({ ...activity, lessonKey: skeleton.key })),
                lastEditedBy: week.lastEditedBy || null,
                lastEditedByRole: week.lastEditedByRole || null,
                lastEditedAt: week.lastEditedAt || null,
            };
        });
        const orphans = entries.filter((entry) => entry.orphaned || (entry.kind === 'week' && !target.some((item) => item.weekKey === entry.key) && hasContent(entry)));
        return [...converted, ...orphans.map((entry) => ({ ...entry, orphaned: true }))];
    }

    const lessonsByWeek = new Map();
    for (const entry of entries.filter((item) => item.kind === 'lesson' && !item.orphaned)) {
        const weekKey = entry.weekKey;
        if (!lessonsByWeek.has(weekKey)) lessonsByWeek.set(weekKey, []);
        lessonsByWeek.get(weekKey).push(entry);
    }
    const converted = target.map((skeleton) => {
        const lessons = (lessonsByWeek.get(skeleton.key) || [])
            .filter(hasContent)
            .sort((left, right) => String(left.key).localeCompare(String(right.key)));
        lessonsByWeek.delete(skeleton.key);
        if (lessons.length === 0) return emptyEntry(skeleton);
        const contents = lessons.map((lesson) => cleanText(lesson.content)).filter(Boolean);
        const sameContent = new Set(contents).size <= 1;
        const content = sameContent
            ? (contents[0] || '')
            : lessons
                .filter((lesson) => cleanText(lesson.content))
                .map((lesson) => `${weekdayShort(lesson.startDate)}: ${cleanText(lesson.content)}`)
                .join('\n');
        return {
            ...emptyEntry(skeleton),
            content,
            methodologies: cleanMethodologies(lessons.flatMap((lesson) => lesson.methodologies || [])),
            methodologyNotes: joinDistinct(lessons.map((lesson) => lesson.methodologyNotes)),
            resources: joinDistinct(lessons.map((lesson) => lesson.resources)),
            notes: joinDistinct(lessons.map((lesson) => lesson.notes)),
            activities: lessons.flatMap((lesson) => (lesson.activities || []).map((activity) => ({
                ...activity,
                lessonKey: activity.lessonKey || lesson.key,
            }))),
        };
    });
    const orphans = [
        ...entries.filter((entry) => entry.orphaned),
        ...[...lessonsByWeek.values()].flat().filter(hasContent),
    ];
    return [...converted, ...orphans.map((entry) => ({ ...entry, orphaned: true }))];
}

/** Aplica as alterações enviadas pela tela nas entradas do plano. */
function applyEntryUpdates(entries, updates, { actorId, role, now = new Date() }) {
    if (!Array.isArray(updates)) return 0;
    const byKey = new Map(entries.map((entry) => [entry.key, entry]));
    let changed = 0;
    for (const update of updates) {
        const entry = byKey.get(update?.key);
        if (!entry) {
            throw httpError(400, 'Semana ou aula não encontrada no plano. Atualize a tela e tente de novo.', 'lesson_plan_entry_not_found');
        }
        const allowedLessons = new Set(entry.lessonKeys || []);
        const next = {};
        if ('content' in update) next.content = cleanText(update.content);
        if ('methodologies' in update) next.methodologies = cleanMethodologies(update.methodologies);
        if ('methodologyNotes' in update) next.methodologyNotes = cleanText(update.methodologyNotes);
        if ('resources' in update) next.resources = cleanText(update.resources);
        if ('notes' in update) next.notes = cleanText(update.notes);
        if ('activities' in update) {
            if (!Array.isArray(update.activities)) {
                throw httpError(400, 'Atividades inválidas.');
            }
            if (update.activities.length > MAX_ACTIVITIES) {
                throw httpError(400, `Cada semana/aula aceita até ${MAX_ACTIVITIES} atividades.`);
            }
            next.activities = update.activities.map((activity) => {
                const lessonKey = activity?.lessonKey ? String(activity.lessonKey) : null;
                if (lessonKey && !allowedLessons.has(lessonKey)) {
                    throw httpError(400, 'A data da atividade precisa ser uma das aulas desta semana.', 'lesson_plan_activity_outside_lessons');
                }
                const cleaned = {
                    title: cleanText(activity?.title, 300),
                    description: cleanText(activity?.description),
                    lessonKey,
                    isAssessment: activity?.isAssessment === true,
                };
                if (activity?._id) cleaned._id = activity._id;
                return cleaned;
            });
        }
        if (Object.keys(next).length === 0) continue;
        Object.assign(entry, next, {
            lastEditedBy: actorId || null,
            lastEditedByRole: role,
            lastEditedAt: now,
        });
        changed += 1;
    }
    return changed;
}

function applyOverviewUpdate(plan, overview) {
    if (!overview || typeof overview !== 'object') return false;
    let changed = false;
    for (const field of ['objectives', 'skills', 'methodology', 'evaluation', 'resources']) {
        if (field in overview) {
            plan.overview[field] = cleanText(overview[field]);
            changed = true;
        }
    }
    return changed;
}

function scheduledKeys(calendar) {
    return calendar.lessons.filter((lesson) => lesson.status === 'scheduled').map((lesson) => lesson.key);
}

function summarize(plan) {
    const object = plain(plan);
    const live = (object.entries || []).filter((entry) => !entry.orphaned);
    return {
        _id: normalizeId(object._id),
        termId: object.termId,
        classId: object.classId,
        subjectId: object.subjectId,
        teacherId: object.teacherId,
        planningMode: object.planningMode,
        status: object.status,
        filledEntries: live.filter(hasContent).length,
        totalEntries: live.length,
        openComments: (object.comments || []).filter((comment) => !comment.resolved).length,
        submittedAt: object.submittedAt,
        reviewedAt: object.reviewedAt,
        reviewNote: object.reviewNote,
        updatedAt: object.updatedAt,
        createdAt: object.createdAt,
    };
}

// ---------------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------------

class LessonPlanService {
    _historyEntry(actor, action, role, note = '') {
        return {
            action,
            byId: actor?.id || null,
            byName: actor?.fullName || '',
            role,
            note: cleanText(note, 2000),
            at: new Date(),
        };
    }

    async _loadPlan(id, actor, { populate = false } = {}) {
        const query = LessonPlan.findOne({ _id: id, school_id: schoolIdOf(actor) });
        if (populate) query.populate(planPopulation);
        const plan = await query;
        if (!plan) throw httpError(404, 'Plano de aula não encontrado.', 'lesson_plan_not_found');

        const owner = normalizeId(plan.teacherId) === String(actor?.id);
        const manager = isManager(actor);
        if (!owner && !manager) {
            throw httpError(403, 'Você não tem acesso a este plano de aula.', 'lesson_plan_forbidden');
        }
        return { plan, owner, manager };
    }

    async _calendarFor(plan) {
        return buildLessonCalendar({
            schoolId: normalizeId(plan.school_id),
            termId: normalizeId(plan.termId),
            classId: normalizeId(plan.classId),
            subjectId: normalizeId(plan.subjectId),
            teacherId: normalizeId(plan.teacherId),
        });
    }

    async _detail(plan, calendar = null) {
        const resolved = calendar || await this._calendarFor(plan);
        if (typeof plan.populate === 'function' && !plan.populated('classId')) {
            await plan.populate(planPopulation);
        }
        return {
            plan: plain(plan),
            summary: summarize(plan),
            calendar: resolved,
            calendarChanges: diffLessonSnapshot(plan.lessonSnapshot || [], resolved),
        };
    }

    /** Prévia do calendário antes de criar o plano (contagem de semanas/aulas). */
    async previewCalendar(query, actor) {
        const { termId, classId, subjectId } = query;
        if (!termId || !classId || !subjectId) {
            throw httpError(400, 'Informe bimestre, turma e disciplina.');
        }
        const teacherId = isManager(actor) && query.teacherId ? query.teacherId : actor.id;
        return buildLessonCalendar({ schoolId: schoolIdOf(actor), termId, classId, subjectId, teacherId });
    }

    /**
     * Turmas e disciplinas do professor no bimestre (pela grade), cada uma com
     * o resumo do plano, se já existir.
     */
    async listMine(query, actor) {
        const { termId } = query;
        if (!termId) throw httpError(400, 'Informe o bimestre.');
        const schoolId = schoolIdOf(actor);

        const [horarios, plans] = await Promise.all([
            HorarioService.resolveEffectiveHorarios({ termId, teacherId: actor.id }, schoolId),
            LessonPlan.find({ school_id: schoolId, termId, teacherId: actor.id })
                .populate(planPopulation)
                .sort({ updatedAt: -1 }),
        ]);

        const items = new Map();
        for (const horario of horarios) {
            const classId = normalizeId(horario.classId);
            const subjectId = normalizeId(horario.subjectId);
            if (!classId || !subjectId) continue;
            const key = `${classId}|${subjectId}`;
            if (!items.has(key)) {
                items.set(key, {
                    classId,
                    className: horario.classId?.name || '',
                    subjectId,
                    subjectName: horario.subjectId?.name || '',
                    weeklyLessons: 0,
                    inSchedule: true,
                    plan: null,
                });
            }
            items.get(key).weeklyLessons += 1;
        }
        for (const plan of plans) {
            const classId = normalizeId(plan.classId);
            const subjectId = normalizeId(plan.subjectId);
            const key = `${classId}|${subjectId}`;
            if (!items.has(key)) {
                items.set(key, {
                    classId,
                    className: plan.classId?.name || '',
                    subjectId,
                    subjectName: plan.subjectId?.name || '',
                    weeklyLessons: 0,
                    inSchedule: false,
                    plan: null,
                });
            }
            items.get(key).plan = summarize(plan);
        }

        return [...items.values()].sort((left, right) =>
            left.className.localeCompare(right.className, 'pt-BR', { numeric: true }) ||
            left.subjectName.localeCompare(right.subjectName, 'pt-BR'));
    }

    /** Lista da coordenação. */
    async listForCoordination(query, actor) {
        if (!isManager(actor)) {
            throw httpError(403, 'Somente a coordenação pode listar os planos de aula da escola.', 'lesson_plan_manager_required');
        }
        const filter = { school_id: schoolIdOf(actor) };
        for (const field of ['termId', 'classId', 'subjectId', 'teacherId']) {
            if (query[field]) filter[field] = query[field];
        }
        if (query.status) {
            const statuses = String(query.status).split(',').map((value) => value.trim()).filter(Boolean);
            filter.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
        }
        const plans = await LessonPlan.find(filter)
            .populate(planPopulation)
            .sort({ submittedAt: -1, updatedAt: -1 })
            .limit(500);
        return plans.map(summarize);
    }

    async getById(id, actor) {
        const { plan } = await this._loadPlan(id, actor, { populate: true });
        return this._detail(plan);
    }

    async create(body, actor) {
        const { termId, classId, subjectId } = body || {};
        const planningMode = body?.planningMode === 'daily' ? 'daily' : 'weekly';
        if (!termId || !classId || !subjectId) {
            throw httpError(400, 'Informe bimestre, turma e disciplina.');
        }
        const schoolId = schoolIdOf(actor);

        const horarios = await HorarioService.resolveEffectiveHorarios(
            { termId, classId, subjectId, teacherId: actor.id },
            schoolId,
        );
        if (!horarios.length) {
            throw httpError(
                403,
                'Esta turma e disciplina não estão na sua grade neste bimestre.',
                'lesson_plan_not_in_schedule',
            );
        }

        const existing = await LessonPlan.findOne({ school_id: schoolId, termId, classId, subjectId, teacherId: actor.id })
            .select('_id');
        if (existing) {
            throw httpError(409, 'Já existe um plano para esta turma e disciplina neste bimestre.', 'lesson_plan_exists');
        }

        const calendar = await buildLessonCalendar({ schoolId, termId, classId, subjectId, teacherId: actor.id });
        const scheduled = scheduledKeys(calendar);
        if (!scheduled.length) {
            throw httpError(
                422,
                'Não há aulas desta disciplina no período do bimestre (confira a grade, feriados e recessos).',
                'lesson_plan_no_lessons',
            );
        }

        const plan = await LessonPlan.create({
            school_id: schoolId,
            termId,
            classId,
            subjectId,
            teacherId: actor.id,
            planningMode,
            status: 'draft',
            entries: skeletonEntries(calendar, planningMode).map(emptyEntry),
            lessonSnapshot: scheduled,
            lessonSnapshotAt: new Date(),
            history: [this._historyEntry(actor, 'created', 'teacher')],
        });
        return this._detail(plan, calendar);
    }

    /** Salva visão geral e/ou entradas (salvamento automático da tela). */
    async update(id, body, actor) {
        const { plan, owner, manager } = await this._loadPlan(id, actor);
        let role;
        if (owner && TEACHER_EDITABLE.has(plan.status)) {
            role = 'teacher';
        } else if (manager && COORDINATION_EDITABLE.has(plan.status)) {
            role = 'coordination';
        } else {
            throw httpError(409, this._lockedMessage(plan.status, owner), 'lesson_plan_locked');
        }

        const overviewChanged = applyOverviewUpdate(plan, body?.overview);
        const entriesChanged = applyEntryUpdates(plan.entries, body?.entries, { actorId: actor.id, role });
        if (!overviewChanged && !entriesChanged) return this._detail(plan);

        if (role === 'coordination') {
            const last = plan.history[plan.history.length - 1];
            const recentSameEditor = last &&
                last.action === 'edited_by_coordination' &&
                String(last.byId) === String(actor.id) &&
                Date.now() - new Date(last.at).getTime() < 30 * 60 * 1000;
            if (!recentSameEditor) {
                plan.history.push(this._historyEntry(actor, 'edited_by_coordination', 'coordination'));
            }
        }
        plan.markModified('entries');
        await plan.save();
        return this._detail(plan);
    }

    _lockedMessage(status, owner) {
        if (status === 'approved') {
            return owner
                ? 'Este plano já foi aprovado. Para mudar algo, peça à coordenação para reabrir.'
                : 'Plano aprovado. Reabra o plano para fazer alterações.';
        }
        if (status === 'submitted') {
            return owner
                ? 'Este plano está com a coordenação para revisão.'
                : 'Somente a coordenação pode alterar um plano enviado.';
        }
        return 'O professor está editando este plano. A coordenação poderá revisar quando ele for enviado.';
    }

    async changePlanningMode(id, body, actor) {
        const { plan, owner } = await this._loadPlan(id, actor);
        const toMode = body?.planningMode;
        if (!['weekly', 'daily'].includes(toMode)) throw httpError(400, 'Formato de planejamento inválido.');
        if (!owner || !TEACHER_EDITABLE.has(plan.status)) {
            throw httpError(409, this._lockedMessage(plan.status, owner), 'lesson_plan_locked');
        }
        if (plan.planningMode === toMode) return this._detail(plan);

        const calendar = await this._calendarFor(plan);
        plan.entries = convertEntries(plan.entries, calendar, toMode);
        plan.planningMode = toMode;
        plan.lessonSnapshot = scheduledKeys(calendar);
        plan.lessonSnapshotAt = new Date();
        plan.history.push(this._historyEntry(
            actor,
            'mode_changed',
            'teacher',
            toMode === 'daily' ? 'Passou a planejar aula por aula.' : 'Passou a planejar por semana.',
        ));
        await plan.save();
        return this._detail(plan, calendar);
    }

    /** Traz as mudanças da grade (aulas novas/removidas) para o plano. */
    async syncCalendar(id, actor) {
        const { plan, owner, manager } = await this._loadPlan(id, actor);
        const calendar = await this._calendarFor(plan);
        const diff = diffLessonSnapshot(plan.lessonSnapshot || [], calendar);
        if (!diff.hasChanges) return this._detail(plan, calendar);

        plan.entries = syncEntries(plan.entries, calendar, plan.planningMode);
        plan.lessonSnapshot = scheduledKeys(calendar);
        plan.lessonSnapshotAt = new Date();
        plan.history.push(this._historyEntry(
            actor,
            'calendar_synced',
            owner || !manager ? 'teacher' : 'coordination',
            `${diff.added.length} aula(s) nova(s), ${diff.removed.length} aula(s) removida(s).`,
        ));
        await plan.save();
        return this._detail(plan, calendar);
    }

    async submit(id, actor) {
        const { plan, owner } = await this._loadPlan(id, actor);
        if (!owner) throw httpError(403, 'Só o professor do plano pode enviá-lo.', 'lesson_plan_owner_required');
        if (!TEACHER_EDITABLE.has(plan.status)) {
            throw httpError(409, this._lockedMessage(plan.status, owner), 'lesson_plan_locked');
        }

        // Garante que a coordenação receba o plano com as aulas atuais.
        const calendar = await this._calendarFor(plan);
        if (diffLessonSnapshot(plan.lessonSnapshot || [], calendar).hasChanges) {
            plan.entries = syncEntries(plan.entries, calendar, plan.planningMode);
            plan.lessonSnapshot = scheduledKeys(calendar);
            plan.lessonSnapshotAt = new Date();
        }
        if (!plan.entries.some((entry) => !entry.orphaned && hasContent(entry))) {
            throw httpError(422, 'Preencha pelo menos uma semana ou aula antes de enviar.', 'lesson_plan_empty');
        }

        plan.status = 'submitted';
        plan.submittedAt = new Date();
        plan.history.push(this._historyEntry(actor, 'submitted', 'teacher'));
        await plan.save();
        return this._detail(plan, calendar);
    }

    async _review(id, actor, { from, to, action, note, noteRequired, message }) {
        const { plan, manager } = await this._loadPlan(id, actor);
        if (!manager) {
            throw httpError(403, 'Somente a coordenação pode revisar planos de aula.', 'lesson_plan_manager_required');
        }
        if (plan.status !== from) {
            throw httpError(409, message, 'lesson_plan_invalid_status');
        }
        const cleanNote = cleanText(note, 2000);
        if (noteRequired && !cleanNote) {
            throw httpError(400, 'Escreva o que o professor precisa ajustar.', 'lesson_plan_note_required');
        }
        plan.status = to;
        plan.reviewedAt = new Date();
        plan.reviewedBy = actor.id;
        plan.reviewNote = cleanNote;
        plan.history.push(this._historyEntry(actor, action, 'coordination', cleanNote));
        await plan.save();
        return this._detail(plan);
    }

    approve(id, body, actor) {
        return this._review(id, actor, {
            from: 'submitted',
            to: 'approved',
            action: 'approved',
            note: body?.note,
            noteRequired: false,
            message: 'Só é possível aprovar um plano enviado pelo professor.',
        });
    }

    requestChanges(id, body, actor) {
        return this._review(id, actor, {
            from: 'submitted',
            to: 'changes_requested',
            action: 'changes_requested',
            note: body?.note,
            noteRequired: true,
            message: 'Só é possível devolver um plano enviado pelo professor.',
        });
    }

    reopen(id, body, actor) {
        return this._review(id, actor, {
            from: 'approved',
            to: 'changes_requested',
            action: 'reopened',
            note: body?.note,
            noteRequired: true,
            message: 'Só é possível reabrir um plano aprovado.',
        });
    }

    async addComment(id, body, actor) {
        const { plan, owner, manager } = await this._loadPlan(id, actor);
        const text = cleanText(body?.text, 2000);
        if (!text) throw httpError(400, 'Escreva o comentário.');
        const entryKey = body?.entryKey ? String(body.entryKey) : null;
        if (entryKey && !plan.entries.some((entry) => entry.key === entryKey)) {
            throw httpError(400, 'Semana ou aula não encontrada no plano.', 'lesson_plan_entry_not_found');
        }
        plan.comments.push({
            entryKey,
            authorId: actor.id,
            authorName: actor.fullName || '',
            authorRole: manager && !owner ? 'coordination' : 'teacher',
            text,
        });
        await plan.save();
        return this._detail(plan);
    }

    async setCommentResolved(id, commentId, body, actor) {
        const { plan } = await this._loadPlan(id, actor);
        const comment = plan.comments.id(commentId);
        if (!comment) throw httpError(404, 'Comentário não encontrado.');
        const resolved = body?.resolved !== false;
        // Os comentários de uma semana/aula formam uma conversa: marcar um como resolvido encerra
        // a conversa inteira (inclusive a resposta do professor), senão a resposta ficaria
        // contando como "em aberto" para sempre. Reabrir afeta só o comentário escolhido.
        const thread = (c) => (c.entryKey || null) === (comment.entryKey || null);
        const targets = resolved ? plan.comments.filter((c) => !c.resolved && thread(c)) : [comment];
        const now = new Date();
        for (const c of targets) {
            c.resolved = resolved;
            c.resolvedAt = resolved ? now : null;
        }
        await plan.save();
        return this._detail(plan);
    }
}

module.exports = new LessonPlanService();
module.exports.skeletonEntries = skeletonEntries;
module.exports.syncEntries = syncEntries;
module.exports.convertEntries = convertEntries;
module.exports.applyEntryUpdates = applyEntryUpdates;
module.exports.hasContent = hasContent;
module.exports.isManager = isManager;
