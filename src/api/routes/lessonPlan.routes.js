// src/api/routes/lessonPlan.routes.js
//
// Planos de aula bimestrais (ensino regular).
//   Professor:    GET /mine, GET /calendar, POST /, PATCH /:id,
//                 POST /:id/planning-mode, POST /:id/submit
//   Coordenação:  GET /, POST /:id/approve, /request-changes, /reopen
//   Ambos:        GET /:id, POST /:id/sync-calendar, comentários
const express = require('express');

const controller = require('../controllers/lessonPlan.controller');
const { verifyToken } = require('../middlewares/auth.middleware');

const router = express.Router();

router.use(verifyToken);

router.get('/mine', controller.listMine);
router.get('/calendar', controller.previewCalendar);
router.get('/', controller.listForCoordination);
router.post('/', controller.create);

router.get('/:id', controller.getById);
router.patch('/:id', controller.update);
router.post('/:id/planning-mode', controller.changePlanningMode);
router.post('/:id/sync-calendar', controller.syncCalendar);
router.post('/:id/submit', controller.submit);
router.post('/:id/approve', controller.approve);
router.post('/:id/request-changes', controller.requestChanges);
router.post('/:id/reopen', controller.reopen);
router.post('/:id/comments', controller.addComment);
router.patch('/:id/comments/:commentId', controller.setCommentResolved);

module.exports = router;
