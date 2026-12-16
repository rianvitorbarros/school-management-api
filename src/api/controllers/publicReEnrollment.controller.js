const service = require('../services/publicReEnrollment.service');
const ogService = require('../services/publicReEnrollmentOg.service');
const appEmitter = require('../../loaders/eventEmitter');
const appNotificationService = require('../services/appNotification.service');

function sendError(res, error, fallback) {
  const status = error.statusCode || 500;
  if (status >= 500) console.error('[PublicReEnrollment]', error);
  const body = { code: error.code || null, message: status >= 500 ? fallback : (error.message || fallback) };
  if (error.attemptsLeft != null) body.attemptsLeft = error.attemptsLeft;
  return res.status(status).json(body);
}
function bearer(req) {
  const header = String(req.headers.authorization || '');
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : (req.body?.token || null);
}

class PublicReEnrollmentController {
  async context(req, res) {
    try { return res.json(await service.context(req.params.schoolId)); }
    catch (error) { return sendError(res, error, 'Não foi possível carregar a rematrícula.'); }
  }
  async identify(req, res) {
    try { return res.json(await service.identify({ schoolId: req.params.schoolId, studentName: req.body?.studentName, ip: req.ip })); }
    catch (error) { return sendError(res, error, 'Não foi possível localizar a criança.'); }
  }
  async verify(req, res) {
    try { return res.json(await service.verify({ schoolId: req.params.schoolId, studentId: req.body?.studentId, tutorId: req.body?.tutorId, cpf: req.body?.cpf })); }
    catch (error) { return sendError(res, error, 'Não foi possível confirmar o CPF.'); }
  }
  async options(req, res) {
    try { return res.json(await service.options({ schoolId: req.params.schoolId, token: bearer(req) })); }
    catch (error) { return sendError(res, error, 'Não foi possível carregar as turmas.'); }
  }
  async submit(req, res) {
    try {
      const result = await service.submit({ schoolId: req.params.schoolId, token: bearer(req), targetClassId: req.body?.targetClassId });
      const request = result.request;
      if (result.created) {
        const payload = {
          school_id: request.school_id,
          requestId: request._id,
          studentId: request.studentId,
          guardianId: request.guardianId,
          studentName: request.studentNameSnapshot || '',
          responsibleName: request.guardianNameSnapshot || '',
          currentClassName: request.currentClassSnapshot?.name || '',
          targetClassName: request.targetClassSnapshot?.name || request.targetGradeName || '',
          status: request.status,
          origin: 'PUBLIC_LINK',
        };
        appEmitter.emit('re_enrollment:created', payload);
        appNotificationService.createFromRealtimeEvent('re_enrollment:created', payload).catch(() => {});
      }
      return res.status(result.created ? 201 : 200).json({
        created: result.created,
        protocol: result.protocol,
        request: {
          id: String(request._id),
          status: request.status,
          academicYearTo: request.academicYearTo,
          studentName: request.studentNameSnapshot,
          targetClassName: request.targetClassSnapshot?.name || '',
          targetShift: request.targetShiftName || '',
          monthlyFeeCents: request.monthlyFeeSnapshotCents,
          createdAt: request.createdAt,
        },
      });
    } catch (error) { return sendError(res, error, 'Não foi possível enviar a rematrícula.'); }
  }
  async ogImage(req, res) {
    try {
      const raw = String(req.params.schoolId || '').replace(/\.(jpe?g|png)$/i, '');
      const year = Number(req.query.year) || new Date().getFullYear() + 1;
      const buffer = await ogService.imageForSchool(raw === 'generic' ? null : raw, year);
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'public, max-age=21600');
      return res.status(200).send(buffer);
    } catch (error) {
      console.error('[PublicReEnrollment] og image', error);
      return res.status(500).json({ message: 'Não foi possível gerar a imagem.' });
    }
  }
}

module.exports = new PublicReEnrollmentController();
