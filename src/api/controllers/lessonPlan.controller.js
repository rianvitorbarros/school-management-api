// src/api/controllers/lessonPlan.controller.js
const lessonPlanService = require('../services/lessonPlan.service');

function sendError(res, error, fallbackMessage) {
    const statusCode = error.statusCode || (error.name === 'CastError' || error.name === 'ValidationError' ? 400 : 500);
    if (statusCode >= 500) console.error('[LessonPlanController]', error);
    return res.status(statusCode).json({
        code: error.code || null,
        message: statusCode >= 500 ? fallbackMessage : error.message,
    });
}

function handle(work, fallbackMessage, successStatus = 200) {
    return async (req, res) => {
        try {
            const result = await work(req);
            return res.status(successStatus).json(result);
        } catch (error) {
            return sendError(res, error, fallbackMessage);
        }
    };
}

exports.listMine = handle(
    (req) => lessonPlanService.listMine(req.query, req.user),
    'Não foi possível carregar seus planos de aula.',
);

exports.previewCalendar = handle(
    (req) => lessonPlanService.previewCalendar(req.query, req.user),
    'Não foi possível montar o calendário de aulas.',
);

exports.listForCoordination = handle(
    (req) => lessonPlanService.listForCoordination(req.query, req.user),
    'Não foi possível carregar os planos de aula.',
);

exports.getById = handle(
    (req) => lessonPlanService.getById(req.params.id, req.user),
    'Não foi possível abrir o plano de aula.',
);

exports.create = handle(
    (req) => lessonPlanService.create(req.body, req.user),
    'Não foi possível criar o plano de aula.',
    201,
);

exports.update = handle(
    (req) => lessonPlanService.update(req.params.id, req.body, req.user),
    'Não foi possível salvar o plano de aula.',
);

exports.changePlanningMode = handle(
    (req) => lessonPlanService.changePlanningMode(req.params.id, req.body, req.user),
    'Não foi possível trocar o formato do plano.',
);

exports.syncCalendar = handle(
    (req) => lessonPlanService.syncCalendar(req.params.id, req.user),
    'Não foi possível atualizar as aulas do plano.',
);

exports.submit = handle(
    (req) => lessonPlanService.submit(req.params.id, req.user),
    'Não foi possível enviar o plano.',
);

exports.approve = handle(
    (req) => lessonPlanService.approve(req.params.id, req.body, req.user),
    'Não foi possível aprovar o plano.',
);

exports.requestChanges = handle(
    (req) => lessonPlanService.requestChanges(req.params.id, req.body, req.user),
    'Não foi possível devolver o plano.',
);

exports.reopen = handle(
    (req) => lessonPlanService.reopen(req.params.id, req.body, req.user),
    'Não foi possível reabrir o plano.',
);

exports.addComment = handle(
    (req) => lessonPlanService.addComment(req.params.id, req.body, req.user),
    'Não foi possível salvar o comentário.',
    201,
);

exports.setCommentResolved = handle(
    (req) => lessonPlanService.setCommentResolved(req.params.id, req.params.commentId, req.body, req.user),
    'Não foi possível atualizar o comentário.',
);
