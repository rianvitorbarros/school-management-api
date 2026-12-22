const { currentAcademicYear } = require('./invoiceCompetence.util');

const time = (value) => new Date(value || 0).getTime() || 0;

/**
 * Matricula do ano corrente entre varias do mesmo aluno. Com a pre-matricula
 * feita, a do proximo ano tambem fica ativa, mas so passa a valer quando o ano
 * comeca. Sem nenhuma ate o ano corrente, vale a futura mais proxima.
 */
function pickCurrentEnrollment(enrollments = [], year = currentAcademicYear()) {
  const yearOf = (item) => Number(item.academicYear) || 0;
  const newest = (a, b) => time(b.enrollmentDate) - time(a.enrollmentDate) || time(b.createdAt) - time(a.createdAt);
  const started = enrollments.filter((item) => yearOf(item) <= year)
    .sort((a, b) => yearOf(b) - yearOf(a) || newest(a, b));
  if (started.length) return started[0];
  return [...enrollments].sort((a, b) => yearOf(a) - yearOf(b) || newest(a, b))[0] || null;
}

module.exports = { pickCurrentEnrollment };
