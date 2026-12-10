const express = require('express');
const { verifyToken } = require('../middlewares/auth.middleware');
const { verifySchoolAccess } = require('../middlewares/schoolAccess.middleware');
const teacherOverviewService = require('../services/teacherOverview.service');

const router = express.Router();

// GET /api/teacher/overview -> painel do professor logado
router.get('/overview', verifyToken, verifySchoolAccess, async (req, res) => {
  try {
    const schoolId = req.user.school_id || req.user.schoolId;
    const teacherId = req.user.id || req.user._id;
    const overview = await teacherOverviewService.getOverview({ schoolId, teacherId });
    return res.status(200).json(overview);
  } catch (error) {
    console.error('[TeacherOverview] Falha ao montar painel', error?.message);
    return res.status(500).json({ message: 'Erro ao carregar o painel do professor.' });
  }
});

module.exports = router;
