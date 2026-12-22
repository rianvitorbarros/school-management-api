const appEmitter = require('../../loaders/eventEmitter');
const preEnrollmentService = require('../services/preEnrollment.service');
const { canChooseOtherGrade } = require('../utils/reEnrollmentPermission.util');

function context(req) {
  return {
    schoolId: req.user?.schoolId || req.user?.school_id,
    actorId: req.user?.id || req.user?._id,
    studentId: req.params.studentId,
    canChooseOtherGrade: canChooseOtherGrade(req.user),
  };
}

function sendError(res, error, fallback) {
  if (!error.statusCode) console.error('[Pré-matrícula]', error);
  return res.status(error.statusCode || 500).json({
    code: error.code || null,
    message: error.statusCode ? error.message : fallback,
    details: error.details || null,
  });
}

/** Atualiza as telas abertas da escola. Nao avisa os responsaveis. */
function broadcast(schoolId, result) {
  appEmitter.emit('re_enrollment:updated', {
    school_id: schoolId,
    studentId: result.student.id,
    academicYearTo: result.targetYear,
    status: result.state,
  });
}

class PreEnrollmentController {
  async status(req, res) {
    try {
      const { schoolId, studentId } = context(req);
      return res.json(await preEnrollmentService.status(schoolId, studentId));
    } catch (error) { return sendError(res, error, 'Não foi possível consultar a pré-matrícula.'); }
  }

  async options(req, res) {
    try {
      const ctx = context(req);
      return res.json(await preEnrollmentService.options(ctx.schoolId, ctx.studentId, ctx));
    } catch (error) { return sendError(res, error, 'Não foi possível carregar as turmas.'); }
  }

  async confirm(req, res) {
    try {
      const { targetYear, targetClassId, expectedClassId, guardianId, notes, gradeChangeReason } = req.body || {};
      const ctx = context(req);
      const result = await preEnrollmentService.confirm({
        ...ctx, targetYear, targetClassId, expectedClassId, guardianId, notes, gradeChangeReason,
      });
      if (result.changed) broadcast(ctx.schoolId, result);
      return res.json(result);
    } catch (error) { return sendError(res, error, 'Não foi possível confirmar a pré-matrícula.'); }
  }

  async cancel(req, res) {
    try {
      const { targetYear, reason, acknowledgeInvoices } = req.body || {};
      const ctx = context(req);
      const result = await preEnrollmentService.cancel({
        ...ctx, targetYear, reason, acknowledgeInvoices: acknowledgeInvoices === true,
      });
      broadcast(ctx.schoolId, result);
      return res.json(result);
    } catch (error) { return sendError(res, error, 'Não foi possível cancelar a pré-matrícula.'); }
  }
}

module.exports = new PreEnrollmentController();
