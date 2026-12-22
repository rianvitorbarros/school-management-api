const { inferInvoiceCategory } = require('./fiscalInvoice.util');

/**
 * Regras puras (sem banco) da competencia das cobrancas: mes/ano a que a
 * cobranca se refere, tipo cobrado e conflito entre duas cobrancas do aluno.
 */

const MONTHS = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro',
];

const CATEGORY_NAMES = {
  tuition: 'Mensalidade',
  enrollment: 'Matrícula',
  negotiation: 'Negociação',
  material: 'Material didático',
  uniform: 'Uniforme',
  event: 'Passeio ou evento',
  other: 'Cobrança',
};

const COMPETENCE_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** Dia corrente em Brasilia, no formato AAAA-MM-DD. */
function brazilDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function currentAcademicYear(date = new Date()) {
  return Number(brazilDay(date).slice(0, 4));
}

function isCompetence(value) {
  return COMPETENCE_PATTERN.test(String(value || ''));
}

function yearOf(competence) {
  return Number(String(competence).slice(0, 4));
}

function monthOf(competence) {
  return Number(String(competence).slice(5, 7));
}

/**
 * Mes do vencimento. O app envia a data sem fuso ("2027-01-01T00:00:00.000") e
 * ela e gravada como meia-noite UTC; por isso o mes e lido em UTC, como na tela.
 */
function competenceFromDueDate(dueDate) {
  const text = typeof dueDate === 'string' ? dueDate.trim() : '';
  if (/^\d{4}-\d{2}-\d{2}/.test(text) && isCompetence(text.slice(0, 7))) return text.slice(0, 7);
  const date = new Date(dueDate);
  if (!dueDate || Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 7);
}

/** Faturas antigas nao tem competencia gravada: vale o mes do vencimento. */
function invoiceCompetence(invoice = {}) {
  return isCompetence(invoice.competence) ? invoice.competence : competenceFromDueDate(invoice.dueDate);
}

function competenceName(competence) {
  return isCompetence(competence) ? `${MONTHS[monthOf(competence) - 1]}/${yearOf(competence)}` : '';
}

/** "Mensalidade Janeiro/2027" */
function chargeName(category, competence) {
  return `${CATEGORY_NAMES[category] || CATEGORY_NAMES.other} ${competenceName(competence)}`.trim();
}

/** Sem tipo gravado e com descricao que nao revela o tipo ("Colégio - Março"). */
function hasUnknownCategory(invoice = {}) {
  return !invoice.category && inferInvoiceCategory(invoice) === 'other';
}

/**
 * Duas cobrancas do mesmo mes conflitam quando sao do mesmo tipo. Se o tipo de
 * uma delas e desconhecido, ela tambem conflita com mensalidade: na duvida, e
 * melhor pedir conferencia do que cobrar a mensalidade duas vezes.
 */
function sameCharge(a = {}, b = {}) {
  const categoryA = inferInvoiceCategory(a);
  const categoryB = inferInvoiceCategory(b);
  if (categoryA === categoryB) return true;
  return (hasUnknownCategory(a) && categoryB === 'tuition') || (hasUnknownCategory(b) && categoryA === 'tuition');
}

/** Chave do indice unico. So existe enquanto a cobranca esta ativa. */
function activeCompetenceKey(competence, category) {
  return `${competence}:${category}`;
}

/** Vencimento no meio do dia UTC, limitado ao ultimo dia do mes. */
function dueDateFor(competence, day = 10) {
  const year = yearOf(competence);
  const month = monthOf(competence);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1, Math.min(Math.max(1, day), lastDay), 12));
}

module.exports = {
  CATEGORY_NAMES,
  activeCompetenceKey,
  brazilDay,
  chargeName,
  competenceFromDueDate,
  competenceName,
  currentAcademicYear,
  dueDateFor,
  invoiceCompetence,
  isCompetence,
  monthOf,
  sameCharge,
  yearOf,
};
