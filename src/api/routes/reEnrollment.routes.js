const router = require('express').Router();
const controller = require('../controllers/reEnrollment.controller');
const { verifyToken } = require('../middlewares/auth.middleware');
const { verifyGuardianToken } = require('../middlewares/guardianAuth.middleware');
const publicController = require('../controllers/publicReEnrollment.controller');
const preEnrollmentController = require('../controllers/preEnrollment.controller');
const { requireEnrollmentStaff } = require('../utils/reEnrollmentPermission.util');

// Public re-enrollment link (no login: child's name + guardian CPF).
router.get('/public/re-enrollment/:schoolId/context', publicController.context);
router.post('/public/re-enrollment/:schoolId/identify', publicController.identify);
router.post('/public/re-enrollment/:schoolId/verify', publicController.verify);
router.get('/public/re-enrollment/:schoolId/options', publicController.options);
router.post('/public/re-enrollment/:schoolId/submit', publicController.submit);
router.get('/public/re-enrollment/:schoolId/og-image', publicController.ogImage);

router.get('/guardian/re-enrollments/eligibility', verifyGuardianToken, controller.guardianEligibility);
router.post('/guardian/re-enrollments', verifyGuardianToken, controller.createGuardianRequest);

router.use('/re-enrollment-periods', verifyToken);
router.get('/re-enrollment-periods', controller.listPeriods);
router.post('/re-enrollment-periods', controller.createPeriod);
router.get('/re-enrollment-periods/:id', controller.getPeriod);
router.patch('/re-enrollment-periods/:id', controller.updatePeriod);
router.post('/re-enrollment-periods/:id/activate', controller.activatePeriod);
router.post('/re-enrollment-periods/:id/close', controller.closePeriod);

router.use('/academic-progressions', verifyToken);
router.get('/academic-progressions', controller.listProgressions);
router.post('/academic-progressions', controller.createProgression);
router.patch('/academic-progressions/:id', controller.updateProgression);
router.post('/academic-progressions/:id/deactivate', controller.deactivateProgression);

router.get('/admin/re-enrollment/readiness', verifyToken, controller.readiness);

router.use('/re-enrollment-requests', verifyToken);
router.get('/re-enrollment-requests', controller.listAdmin);
router.get('/re-enrollment-requests/:id', controller.getAdmin);
router.post('/re-enrollment-requests/:id/approve', requireEnrollmentStaff, controller.approve);
router.post('/re-enrollment-requests/:id/reject', requireEnrollmentStaff, controller.reject);
router.post('/re-enrollment-requests/:id/effectivate', requireEnrollmentStaff, controller.effectivate);

// Pre-matricula feita pela escola, na ficha do aluno.
router.use('/pre-enrollments', verifyToken, requireEnrollmentStaff);
router.get('/pre-enrollments/:studentId', preEnrollmentController.status);
router.get('/pre-enrollments/:studentId/options', preEnrollmentController.options);
router.put('/pre-enrollments/:studentId', preEnrollmentController.confirm);
router.post('/pre-enrollments/:studentId/cancel', preEnrollmentController.cancel);

module.exports = router;
