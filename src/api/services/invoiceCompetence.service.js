const Invoice = require('../models/invoice.model');
const Enrollment = require('../models/enrollment.model');
const ReEnrollmentRequest = require('../models/reEnrollmentRequest.model');
const EarlyPaymentAdhesion = require('../models/earlyPaymentAdhesion.model');
const EarlyPaymentOffer = require('../models/earlyPaymentOffer.model');
const SchoolYear = require('../models/schoolyear.model');
const feePlans = require('./academicMonthlyFeePlan.service');
const {
  chargeName,
  currentAcademicYear,
  invoiceCompetence,
  monthOf,
  sameCharge,
  yearOf,
} = require('../utils/invoiceCompetence.util');
const { inferInvoiceCategory } = require('../utils/fiscalInvoice.util');

const CONFLICT_FIELDS = 'description category competence dueDate status value gateway external_id paidAt';
// Uma adesao confirmada vale mais do que um simples interesse.
const ADHESION_PRIORITY = { PAID: 0, CONFIRMED: 1, INTERESTED: 2 };

function conflictError(existing, { category, competence }) {
  const isPaid = existing?.status === 'paid';
  const name = chargeName(category, competence);
  const error = new Error(isPaid
    ? `${name} já está paga para este aluno.`
    : `${name} já foi gerada para este aluno e está em aberto.`);
  error.code = isPaid ? 'COMPETENCE_ALREADY_PAID' : 'COMPETENCE_ALREADY_OPEN';
  error.status = 409;
  error.details = existing?._id ? {
    invoiceId: String(existing._id),
    description: existing.description || '',
    status: existing.status,
    value: existing.value,
    dueDate: existing.dueDate,
    gateway: existing.gateway || null,
  } : null;
  return error;
}

class InvoiceCompetenceService {
  /**
   * Cobranca ativa (nao cancelada) do mesmo aluno, mes/ano e tipo. Quando ha
   * mais de uma, devolve a paga: ela impede tanto cobrar quanto dar baixa.
   */
  async findConflict({ schoolId, studentId, competence, category, description }) {
    const year = yearOf(competence);
    const month = monthOf(competence);
    const candidates = await Invoice.find({
      school_id: schoolId,
      student: studentId,
      status: { $ne: 'canceled' },
      $or: [
        { competence },
        // Faturas anteriores ao campo competencia: vale o mes do vencimento.
        {
          competence: null,
          dueDate: { $gte: new Date(Date.UTC(year, month - 1, 1)), $lt: new Date(Date.UTC(year, month, 1)) },
        },
      ],
    }).select(CONFLICT_FIELDS).lean();

    const matches = candidates.filter((invoice) => (
      invoiceCompetence(invoice) === competence && sameCharge(invoice, { category, description })
    ));
    return matches.find((invoice) => invoice.status === 'paid') || matches[0] || null;
  }

  async assertAvailable(charge) {
    const existing = await this.findConflict(charge);
    if (existing) {
      throw conflictError(existing, { ...charge, category: charge.category || inferInvoiceCategory(charge) });
    }
  }

  /** Erro do indice unico: outra requisicao gravou a mesma competencia antes. */
  async duplicateKeyError(charge) {
    const existing = await this.findConflict(charge).catch(() => null);
    return conflictError(existing, charge);
  }

  isConflict(error) {
    return ['COMPETENCE_ALREADY_PAID', 'COMPETENCE_ALREADY_OPEN'].includes(error?.code);
  }

  isDuplicateKey(error) {
    return error?.code === 11000 && Boolean(error?.keyPattern?.activeCompetenceKey
      || String(error?.message || '').includes('activeCompetenceKey'));
  }

  async findSchoolYearId(schoolId, year) {
    const item = await SchoolYear.findOne({ school_id: schoolId, year }).select('_id').lean();
    return item?._id;
  }

  async _nextYearLinks(schoolId, studentId, year) {
    const [enrollment, request] = await Promise.all([
      Enrollment.findOne({ school_id: schoolId, student: studentId, academicYear: year, status: 'Ativa' })
        .populate('class', 'name grade').lean(),
      ReEnrollmentRequest.findOne({ school_id: schoolId, studentId, academicYearTo: year, status: 'APPROVED' })
        .sort({ reviewedAt: -1 }).lean(),
    ]);
    return { enrollment, request };
  }

  /** Ano atual sempre; o proximo, com rematricula aprovada ou matricula ativa. */
  async assertYearAllowed({ schoolId, studentId, year }) {
    const current = currentAcademicYear();
    if (year === current) return;
    if (year === current + 1) {
      const { enrollment, request } = await this._nextYearLinks(schoolId, studentId, year);
      if (enrollment || request) return;
      throw Object.assign(
        new Error(`O aluno ainda não tem rematrícula aprovada nem matrícula ativa em ${year}.`),
        { code: 'ACADEMIC_YEAR_NOT_ALLOWED', status: 409 }
      );
    }
    throw Object.assign(
      new Error(`Só é possível registrar mensalidades de ${current} ou ${current + 1}.`),
      { code: 'ACADEMIC_YEAR_NOT_ALLOWED', status: 400 }
    );
  }

  /** Ofertas de pagamento antecipado aceitas pelo aluno, por mes. */
  async _earlyPaymentValues(schoolId, studentId, year) {
    const adhesions = await EarlyPaymentAdhesion.find({
      school_id: schoolId,
      studentId,
      status: { $in: Object.keys(ADHESION_PRIORITY) },
      finalAmountCents: { $gt: 0 },
    }).lean();
    if (!adhesions.length) return [];

    const offers = await EarlyPaymentOffer.find({
      _id: { $in: adhesions.map((item) => item.offerId) }, school_id: schoolId, academicYear: year,
    }).select('title referenceMonth').lean();
    const offerById = new Map(offers.map((offer) => [String(offer._id), offer]));

    const byMonth = new Map();
    adhesions
      .filter((item) => offerById.has(String(item.offerId)))
      .sort((a, b) => ADHESION_PRIORITY[a.status] - ADHESION_PRIORITY[b.status])
      .forEach((item) => {
        const offer = offerById.get(String(item.offerId));
        if (byMonth.has(offer.referenceMonth)) return;
        byMonth.set(offer.referenceMonth, {
          month: offer.referenceMonth,
          valueCents: item.finalAmountCents,
          label: `oferta "${offer.title}"`,
        });
      });
    return [...byMonth.values()];
  }

  async _nextYearValue(schoolId, year, { enrollment, request }) {
    const enrollmentCents = Math.round(Number(enrollment?.agreedFee || 0) * 100);
    if (enrollmentCents > 0) return { valueCents: enrollmentCents, valueLabel: `matrícula de ${year}` };
    if (request?.monthlyFeeSnapshotCents > 0) {
      return { valueCents: request.monthlyFeeSnapshotCents, valueLabel: `rematrícula aprovada para ${year}` };
    }
    if (request) {
      const plan = await feePlans.publishedForDestination(schoolId, year, {
        level: request.targetLevelName, grade: request.targetGradeName, shift: request.targetShiftName,
      });
      if (plan?.cents > 0) return { valueCents: plan.cents, valueLabel: `tabela de mensalidades de ${year}` };
    }
    return { valueCents: null, valueLabel: null };
  }

  /** Anos disponiveis para cobrar o aluno, com turma e valor sugerido de cada um. */
  async billingContext(schoolId, studentId) {
    const currentYear = currentAcademicYear();
    const nextYear = currentYear + 1;
    const [current, next, currentOffers, nextOffers] = await Promise.all([
      Enrollment.findOne({ school_id: schoolId, student: studentId, academicYear: currentYear, status: 'Ativa' })
        .populate('class', 'name grade').lean(),
      this._nextYearLinks(schoolId, studentId, nextYear),
      this._earlyPaymentValues(schoolId, studentId, currentYear),
      this._earlyPaymentValues(schoolId, studentId, nextYear),
    ]);

    const currentCents = Math.round(Number(current?.agreedFee || 0) * 100);
    const years = [{
      year: currentYear,
      className: current?.class?.name || null,
      gradeName: current?.class?.grade || null,
      valueCents: currentCents > 0 ? currentCents : null,
      valueLabel: currentCents > 0 ? `matrícula de ${currentYear}` : null,
      monthValues: currentOffers,
    }];

    if (next.enrollment || next.request) {
      years.push({
        year: nextYear,
        className: next.enrollment?.class?.name
          || next.request?.targetClassSnapshot?.name
          || next.request?.targetGradeName
          || null,
        gradeName: next.enrollment?.class?.grade || next.request?.targetGradeName || null,
        reEnrollmentApproved: Boolean(next.request),
        ...await this._nextYearValue(schoolId, nextYear, next),
        monthValues: nextOffers,
      });
    }
    return { currentYear, years };
  }
}

module.exports = new InvoiceCompetenceService();
module.exports.conflictError = conflictError;
