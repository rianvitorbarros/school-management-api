const { actorRoles, canManage } = require('./fiscalPermission.util');

const OFFICE_ROLES = ['secretaria', 'secretario', 'staff'];

/** Pre-matricular, aprovar e recusar rematricula: gestao e secretaria. */
function requireEnrollmentStaff(req, res, next) {
  const allowed = canManage(req.user) || actorRoles(req.user).some((role) => OFFICE_ROLES.includes(role));
  if (req.user?.role !== 'student' && allowed) return next();
  return res.status(403).json({
    code: 'RE_ENROLLMENT_PERMISSION_DENIED',
    message: 'Seu perfil não pode gerenciar rematrículas.',
  });
}

/** Escolher uma serie fora da progressao: so administracao, direcao e coordenacao. */
const canChooseOtherGrade = canManage;

module.exports = { requireEnrollmentStaff, canChooseOtherGrade };
