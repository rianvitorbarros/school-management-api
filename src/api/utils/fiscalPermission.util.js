const { ApiError } = require('./apiError');

function normalizeRole(value) {
  return String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
}

function actorRoles(user = {}) {
  const roles = [];
  if (Array.isArray(user.roles)) roles.push(...user.roles);
  if (user.role) roles.push(user.role);
  return roles.map(normalizeRole).filter(Boolean);
}

const MANAGER_ROLES = ['admin', 'coordenador', 'coordenacao', 'gestor', 'diretor', 'direcao'];
const ISSUER_ROLES = [...MANAGER_ROLES, 'staff', 'secretaria', 'secretario', 'financeiro'];

/** Emitir e consultar notas: gestao e secretaria. Professor e aluno nao. */
function canIssue(user) {
  return actorRoles(user).some((role) => ISSUER_ROLES.includes(role));
}

/** Configurar a emissao e cancelar notas: so a gestao. */
function canManage(user) {
  return actorRoles(user).some((role) => MANAGER_ROLES.includes(role));
}

function getFiscalContext(req, { manage = false } = {}) {
  const user = req.user;
  if (!user || user.role === 'student') {
    throw new ApiError({ message: 'Apenas usuários da escola podem acessar as notas fiscais.', code: 'FISCAL_STAFF_REQUIRED', status: 403 });
  }
  const schoolId = user.school_id || user.schoolId;
  const actorId = user.id || user._id;
  if (!schoolId || !actorId) {
    throw new ApiError({ message: 'Contexto da escola não encontrado na sessão.', code: 'SCHOOL_CONTEXT_REQUIRED', status: 403 });
  }
  const allowed = manage ? canManage(user) : canIssue(user);
  if (!allowed) {
    throw new ApiError({
      message: manage
        ? 'Somente a direção ou a coordenação pode alterar a configuração fiscal ou cancelar notas.'
        : 'Seu perfil não tem permissão para emitir notas fiscais.',
      code: 'FISCAL_PERMISSION_DENIED',
      status: 403,
    });
  }
  return { schoolId: String(schoolId), actorId: String(actorId), canManage: canManage(user) };
}

module.exports = { actorRoles, canIssue, canManage, getFiscalContext };
