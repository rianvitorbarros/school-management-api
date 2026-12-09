// src/api/models/lessonPlan.model.js
//
// Plano de aula bimestral de um professor para uma turma + disciplina.
// Ensino regular apenas (o técnico usa a agenda da oferta).
//
// As aulas NÃO são gravadas aqui: elas vêm sempre do calendário calculado a
// partir da grade (lessonPlanCalendar.service). O plano guarda o que o
// professor escreveu para cada semana (modo semanal) ou para cada aula (modo
// diário), mais uma foto das aulas (`lessonSnapshot`) para avisar quando a
// grade mudar depois.
const mongoose = require('mongoose');

const { Schema } = mongoose;

const PLANNING_MODES = ['weekly', 'daily'];
const STATUSES = ['draft', 'submitted', 'changes_requested', 'approved'];
const AUTHOR_ROLES = ['teacher', 'coordination'];

const activitySchema = new Schema({
    title: { type: String, trim: true, default: '' },
    description: { type: String, trim: true, default: '' },
    // Aula (chave 'YYYY-MM-DDTHH:mm') em que a atividade acontece.
    lessonKey: { type: String, default: null },
    isAssessment: { type: Boolean, default: false },
}, { _id: true });

const entrySchema = new Schema({
    // 'W2026-05-04' (semana iniciada na segunda) ou '2026-05-04T07:30' (aula).
    key: { type: String, required: true },
    kind: { type: String, enum: ['week', 'lesson'], required: true },
    weekKey: { type: String, default: null },
    startDate: { type: String, default: null },
    endDate: { type: String, default: null },
    lessonKeys: { type: [String], default: [] },

    content: { type: String, trim: true, default: '' },
    methodologies: { type: [String], default: [] },
    methodologyNotes: { type: String, trim: true, default: '' },
    resources: { type: String, trim: true, default: '' },
    notes: { type: String, trim: true, default: '' },
    activities: { type: [activitySchema], default: [] },

    // A grade mudou e esta semana/aula deixou de existir, mas tinha conteúdo:
    // fica guardada para o professor decidir o que fazer.
    orphaned: { type: Boolean, default: false },

    lastEditedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lastEditedByRole: { type: String, enum: [...AUTHOR_ROLES, null], default: null },
    lastEditedAt: { type: Date, default: null },
}, { _id: false });

const commentSchema = new Schema({
    // null = comentário geral do plano.
    entryKey: { type: String, default: null },
    authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    authorName: { type: String, trim: true, default: '' },
    authorRole: { type: String, enum: AUTHOR_ROLES, required: true },
    text: { type: String, trim: true, required: true },
    resolved: { type: Boolean, default: false },
    resolvedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
}, { _id: true });

const historySchema = new Schema({
    action: {
        type: String,
        enum: [
            'created',
            'submitted',
            'approved',
            'changes_requested',
            'reopened',
            'edited_by_coordination',
            'mode_changed',
            'calendar_synced',
        ],
        required: true,
    },
    byId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    byName: { type: String, trim: true, default: '' },
    role: { type: String, enum: AUTHOR_ROLES, default: 'teacher' },
    note: { type: String, trim: true, default: '' },
    at: { type: Date, default: Date.now },
}, { _id: false });

const lessonPlanSchema = new Schema({
    school_id: { type: Schema.Types.ObjectId, ref: 'School', required: true, index: true },
    termId: { type: Schema.Types.ObjectId, ref: 'Periodo', required: true, index: true },
    classId: { type: Schema.Types.ObjectId, ref: 'Class', required: true, index: true },
    subjectId: { type: Schema.Types.ObjectId, ref: 'Subject', required: true },
    teacherId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    planningMode: { type: String, enum: PLANNING_MODES, required: true, default: 'weekly' },
    status: { type: String, enum: STATUSES, required: true, default: 'draft', index: true },

    overview: {
        objectives: { type: String, trim: true, default: '' },
        skills: { type: String, trim: true, default: '' },
        methodology: { type: String, trim: true, default: '' },
        evaluation: { type: String, trim: true, default: '' },
        resources: { type: String, trim: true, default: '' },
    },

    entries: { type: [entrySchema], default: [] },
    // Aulas com status 'scheduled' na última vez que o plano foi montado.
    lessonSnapshot: { type: [String], default: [] },
    lessonSnapshotAt: { type: Date, default: null },

    comments: { type: [commentSchema], default: [] },
    history: { type: [historySchema], default: [] },

    submittedAt: { type: Date, default: null },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewNote: { type: String, trim: true, default: '' },
}, { timestamps: true });

lessonPlanSchema.index(
    { school_id: 1, termId: 1, classId: 1, subjectId: 1, teacherId: 1 },
    { unique: true },
);
lessonPlanSchema.index({ school_id: 1, status: 1, termId: 1 });

const LessonPlan = mongoose.model('LessonPlan', lessonPlanSchema);

module.exports = LessonPlan;
module.exports.PLANNING_MODES = PLANNING_MODES;
module.exports.STATUSES = STATUSES;
