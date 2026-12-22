const { canIssue, canManage } = require('./fiscalPermission.util');

/**
 * Registrar pagamento recebido por fora, dar baixa manual e estornar mexem no
 * caixa sem passar pelo banco: so administracao e coordenacao.
 */
function requireFinanceManager(req, res, next) {
  if (req.user?.role !== 'student' && canManage(req.user)) return next();
  return res.status(403).json({
    success: false,
    code: 'FINANCE_PERMISSION_DENIED',
    message: 'Somente a administração ou a coordenação pode registrar ou estornar pagamentos.',
  });
}

/** Consultar dados de cobranca do aluno: gestao e secretaria. */
function requireFinanceStaff(req, res, next) {
  if (req.user?.role !== 'student' && canIssue(req.user)) return next();
  return res.status(403).json({
    success: false,
    code: 'FINANCE_PERMISSION_DENIED',
    message: 'Seu perfil não tem acesso aos dados de cobrança.',
  });
}

module.exports = { requireFinanceManager, requireFinanceStaff };
