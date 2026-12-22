// src/api/services/invoice.service.js
const Invoice = require('../models/invoice.model.js');
const Student = require('../models/student.model.js');
const Tutor = require('../models/tutor.model.js');
const School = require('../models/school.model.js');
const whatsappService = require('./whatsapp.service.js');
const NotificationService = require('./notification.service.js');
const financeRuntime = require('./school-finance.runtime.js');
const GatewayFactory = require('../gateways/gateway.factory.js');
const AuditLog = require('../models/auditLog.model.js');
const FiscalDocument = require('../models/fiscalDocument.model.js');
const invoiceCompetenceService = require('./invoiceCompetence.service.js');
const tutorFinancialScoreService = require('./tutorFinancialScore.service.js');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const https = require('https');
const { PDFDocument } = require('pdf-lib');
const {
  normalizeBarcode,
  normalizeDigitableLine,
} = require('../utils/boleto.util');
const { inferInvoiceCategory } = require('../utils/fiscalInvoice.util');
const {
  CATEGORY_NAMES,
  activeCompetenceKey,
  brazilDay,
  chargeName,
  competenceFromDueDate,
  dueDateFor,
  isCompetence,
  yearOf,
} = require('../utils/invoiceCompetence.util');

const FINANCE_VERBOSE_LOGS = process.env.FINANCE_VERBOSE_LOGS === 'true';
const financeDebugLog = (...args) => {
  if (FINANCE_VERBOSE_LOGS) {
    console.log(...args);
  }
};

const CANCELLATION_REASONS = new Set([
  'duplicate',
  'wrong_amount',
  'enrollment_cancelled',
  'renegotiated',
  'paid_outside_gateway',
  'other',
]);

const MANUAL_PAYMENT_METHODS = new Set([
  'pix',
  'bank_transfer',
  'cash',
  'card_machine',
  'other',
]);

const MANUAL_PAYMENT_RECEIPT_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

function createServiceError(message, code = 'INVOICE_ERROR', status = 400, details = null) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (details) error.details = details;
  return error;
}

class InvoiceService {

  async createInvoice(invoiceData, schoolId) {
    const { studentId, value, dueDate, description, tutorId, gateway: chosenGateway, sendNow } = invoiceData;

    const selectString = [
      '+mercadoPagoConfig.prodAccessToken',
      '+mercadoPagoConfig.prodClientId',
      '+mercadoPagoConfig.prodClientSecret',
      'coraConfig.isSandbox',
      'coraConfig.sandbox.clientId',
      '+coraConfig.sandbox.certificateContent',
      '+coraConfig.sandbox.privateKeyContent',
      'coraConfig.production.clientId',
      '+coraConfig.production.certificateContent',
      '+coraConfig.production.privateKeyContent',
      'name'
    ].join(' ');

    const school = await School.findById(schoolId).select(selectString).lean();
    if (!school) throw new Error('Escola não encontrada.');

    const student = await Student.findOne({ _id: studentId, school_id: schoolId })
      .populate('financialTutorId');

    if (!student) throw new Error('Aluno não encontrado ou não pertence a esta escola.');

    // Confere a duplicidade antes de falar com o banco: nenhum Pix ou boleto
    // e criado para um mes que ja foi gerado ou pago.
    const charge = this._resolveCharge(invoiceData, { schoolId, studentId });
    if (charge.competence) await invoiceCompetenceService.assertAvailable(charge);

    const rawAddr = student.address || {};
    let cleanZip = (rawAddr.zipCode || rawAddr.cep || '').replace(/\D/g, '');
    if (cleanZip.length !== 8) cleanZip = '01310100';

    const cleanAddress = {
      street: rawAddr.street || 'Rua não informada',
      number: rawAddr.number || '0',
      district: rawAddr.neighborhood || rawAddr.district || 'Bairro',
      city: rawAddr.city || 'São Paulo',
      state: (rawAddr.state && rawAddr.state.length === 2) ? rawAddr.state : 'SP',
      zip_code: cleanZip
    };

    let payerName, payerCpf, payerEmail, payerPhone;
    let linkedTutorId = null;

    if (student.financialResp === 'STUDENT') {
      if (!student.cpf) throw new Error('Aluno responsável sem CPF cadastrado.');
      payerName = student.fullName;
      payerCpf = student.cpf;
      payerEmail = student.email;
      payerPhone = student.phoneNumber;
      linkedTutorId = null;
    } else {
      let targetTutor = null;
      if (tutorId) {
        targetTutor = await Tutor.findOne({ _id: tutorId, school_id: schoolId });
      } else if (student.financialTutorId) {
        targetTutor = student.financialTutorId;
      }

      if (!targetTutor) throw new Error('Nenhum tutor responsável encontrado.');
      if (!targetTutor.cpf || targetTutor.cpf.length < 11) throw new Error('Tutor responsável sem CPF válido.');

      payerName = targetTutor.fullName;
      payerCpf = targetTutor.cpf;
      payerEmail = targetTutor.email;
      payerPhone = targetTutor.phoneNumber || targetTutor.telefone || targetTutor.celular;
      linkedTutorId = targetTutor._id;
    }

    const gateway = await GatewayFactory.create(school, chosenGateway);

    const finalEmail = (payerEmail && payerEmail.includes('@'))
      ? payerEmail.trim()
      : "pagador_sem_email@academyhub.com";

    const tempId = new Invoice()._id;

    const paymentPayload = {
      internalId: tempId,
      value: value,
      description: description,
      dueDate: dueDate,
      schoolId: schoolId,
      payer: {
        name: payerName,
        cpf: payerCpf,
        email: finalEmail,
        address: cleanAddress
      }
    };

    try {
      console.log(`[InvoiceService] Gerando cobrança via ${gateway.constructor.name}...`, {
        schoolId,
        studentId,
        gateway: chosenGateway,
        value,
        dueDate
      });

      const result = await gateway.createInvoice(paymentPayload);

      console.log('[InvoiceService] Gateway createInvoice retornou:', {
        gateway: result?.gateway,
        external_id: result?.external_id,
        boleto_url: !!result?.boleto_url
      });

      const bestBarcode = normalizeBarcode(result.boleto_barcode || result.barcode);
      const bestDigitableLine = normalizeDigitableLine(
        result.boleto_digitable_line ||
        result.boleto_digitable ||
        result.digitable_line ||
        result.digitable
      );

      const newInvoice = new Invoice({
        _id: tempId,
        student: studentId,
        tutor: linkedTutorId,
        school_id: schoolId,
        description,
        ...this._competenceFields(charge),
        value: value,
        dueDate: dueDate,
        status: 'pending',
        gateway: result.gateway,
        external_id: result.external_id,
        boleto_url: result.boleto_url,
        boleto_barcode: bestBarcode,
        boleto_digitable_line: bestDigitableLine,
        pix_code: result.pix_code,
        pix_qr_base64: result.pix_qr_base64,
        mp_payment_id: result.gateway === 'mercadopago' ? result.external_id : undefined,
        mp_pix_copia_e_cola: result.pix_code,
        mp_ticket_url: result.boleto_url
      });

      try {
        await newInvoice.save();
      } catch (saveError) {
        if (!invoiceCompetenceService.isDuplicateKey(saveError)) throw saveError;
        // Outra pessoa gerou o mesmo mes ao mesmo tempo: o boleto/Pix que
        // acabou de ser criado nao pode ficar ativo no banco.
        const canceled = await this._cancelOnGateway(gateway, result.external_id);
        const duplicate = await invoiceCompetenceService.duplicateKeyError({
          ...charge, category: charge.category || 'other',
        });
        if (canceled.status === 'failed') {
          console.error('❌ [InvoiceService] Cobrança duplicada ficou ativa no banco', {
            schoolId: String(schoolId), gateway: result.gateway, externalId: result.external_id,
          });
          duplicate.message += ' Uma segunda cobrança pode ter ficado ativa no banco; confira antes de continuar.';
        }
        throw duplicate;
      }
      financeRuntime.invalidateSchool(schoolId);
      NotificationService.invalidateForecastCache({ schoolId });

      try {
        const isAutoEligible = NotificationService.isEligibleForSending(newInvoice.dueDate);
        const shouldSendNow = isAutoEligible || (sendNow === true);

        if (shouldSendNow) {
          const invoiceForDispatch = await Invoice.findById(newInvoice._id)
            .populate('student')
            .populate('tutor');

          await NotificationService.enqueueInvoiceManually({
            schoolId,
            invoice: invoiceForDispatch,
            type: 'new_invoice',
            dispatchOrigin: 'invoice_create',
          });
        }
      } catch (queueError) {
          console.error('⚠️ [InvoiceService] Erro ao tentar enfileirar (não bloqueante):', queueError.message);
        }

      // Recalcula score apenas se essa cobrança já nasceu vencida ou vencendo hoje.
      if (linkedTutorId) {
        const due = new Date(dueDate);
        const now = new Date();
        if (!Number.isNaN(due.getTime()) && due.getTime() <= now.getTime()) {
          try {
            await tutorFinancialScoreService.calculateTutorScore(linkedTutorId, schoolId);
          } catch (scoreError) {
            console.error('⚠️ [InvoiceService] Erro ao recalcular score após createInvoice (não bloqueante):', scoreError.message);
          }
        }
      }

      return await this.getInvoiceById(newInvoice._id, schoolId);

    } catch (error) {
      console.error('❌ [InvoiceService] ERRO Create Invoice (Raw):', error.message);
      if (invoiceCompetenceService.isConflict(error)) throw error;
      const friendlyError = this._translateGatewayError(error, payerName);
      throw new Error(friendlyError);
    }
  }

  /**
   * Competencia e tipo da cobranca. Versoes antigas do app nao enviam esses
   * campos: a competencia sai do vencimento e o tipo, da descricao.
   */
  _resolveCharge(data = {}, { schoolId, studentId }) {
    const description = String(data.description || '');
    if (data.category && !CATEGORY_NAMES[data.category]) {
      throw createServiceError('Tipo de cobrança inválido.', 'INVOICE_CATEGORY_INVALID', 400);
    }
    if (data.competence && !isCompetence(data.competence)) {
      throw createServiceError('Informe o mês de referência no formato AAAA-MM.', 'INVOICE_COMPETENCE_INVALID', 400);
    }
    const inferred = inferInvoiceCategory({ description });
    return {
      schoolId,
      studentId,
      description,
      competence: data.competence || competenceFromDueDate(data.dueDate),
      // Tipo desconhecido fica sem gravar, para continuar conflitando com mensalidade.
      category: data.category || (inferred === 'other' ? undefined : inferred),
    };
  }

  _competenceFields({ competence, category }) {
    if (!competence) return { category };
    return {
      category,
      competence,
      academicYear: yearOf(competence),
      activeCompetenceKey: activeCompetenceKey(competence, category || 'other'),
    };
  }

  /** Cancela o boleto/Pix no banco sem lancar erro; devolve o que aconteceu. */
  async _cancelOnGateway(gatewayClient, externalId) {
    try {
      const result = await gatewayClient.cancelInvoice(externalId);
      // O gateway do Mercado Pago engole a falha e devolve null.
      if (!result) throw new Error('O banco não confirmou o cancelamento.');
      return { status: 'success', providerStatus: result.providerStatus || result.status || null, error: null };
    } catch (error) {
      return { status: 'failed', providerStatus: null, error: error?.message || 'Falha ao cancelar no banco.' };
    }
  }

  /** Cancela no banco o boleto/Pix de uma fatura recebida por fora. */
  async _cancelInvoiceCharge(invoice, schoolId) {
    const gateway = String(invoice.gateway || '').toLowerCase();
    const externalId = String(invoice.external_id);
    let result;
    try {
      const query = School.findById(schoolId);
      const school = gateway === 'mercadopago'
        ? await query.select('+mercadoPagoConfig.prodAccessToken').lean()
        : await query.lean();
      const client = await GatewayFactory.create(school, gateway === 'cora' ? 'CORA' : 'MERCADOPAGO');
      result = await this._cancelOnGateway(client, externalId);
    } catch (error) {
      result = { status: 'failed', providerStatus: null, error: error?.message || 'Falha ao acessar o banco.' };
    }
    if (result.status === 'failed') {
      console.error('❌ [InvoiceService] Falha ao cancelar no banco a cobrança recebida por fora', {
        invoiceId: String(invoice._id), gateway, externalId, message: result.error,
      });
    }
    return result;
  }

  _hasGatewayCharge(invoice) {
    return ['cora', 'mercadopago'].includes(String(invoice.gateway || '').toLowerCase()) && Boolean(invoice.external_id);
  }

  /** Quem fez, quando e quanto. A propria fatura tambem guarda autor e data. */
  async _auditPayment({ schoolId, actor, invoiceId, action, previous, current, reason }) {
    const actorId = this._getActorId(actor);
    if (!actorId) return;
    try {
      await AuditLog.create({
        school: schoolId, actor: actorId, entity: 'Invoice', entityId: invoiceId, action, changes: { previous, current }, reason,
      });
    } catch (error) {
      console.error('⚠️ [InvoiceService] Falha ao gravar o log do pagamento:', { invoiceId: String(invoiceId), message: error.message });
    }
  }

  /** O score so considera o que ja venceu; competencia futura nao mexe nele. */
  async _refreshScoreIfDue(invoice, schoolId) {
    if (!invoice.tutor || (invoice.dueDate && new Date(invoice.dueDate) > new Date())) return;
    try {
      await tutorFinancialScoreService.calculateTutorScore(invoice.tutor, schoolId);
    } catch (error) {
      console.error('⚠️ [InvoiceService] Erro ao recalcular score após pagamento manual:', error.message);
    }
  }

  async _resolvePaidInvoiceTutor(student, tutorId, schoolId) {
    if (student.financialResp === 'STUDENT') return null;
    const targetId = tutorId || student.financialTutorId;
    if (!targetId) {
      throw createServiceError('O aluno não tem responsável financeiro definido.', 'FINANCIAL_TUTOR_REQUIRED', 400);
    }
    const linked = [student.financialTutorId, ...(student.tutors || []).map((item) => item.tutorId)]
      .some((id) => id && String(id) === String(targetId));
    const tutor = linked ? await Tutor.findOne({ _id: targetId, school_id: schoolId }).select('_id').lean() : null;
    if (!tutor) {
      throw createServiceError('O responsável informado não está vinculado a este aluno.', 'FINANCIAL_TUTOR_INVALID', 400);
    }
    return tutor._id;
  }

  /**
   * Registra uma cobranca ja recebida por fora. Nao fala com o Mercado Pago
   * nem com a Cora e nao envia mensagem ao responsavel.
   */
  async registerPaidInvoice(payload = {}, schoolId, actor = {}, receiptFile = null) {
    const paymentData = this._normalizeManualPaymentData(payload, receiptFile);
    const { studentId, competence, tutorId } = payload;
    const category = payload.category || 'tuition';
    if (!isCompetence(competence)) {
      throw createServiceError('Informe o mês e o ano de referência.', 'INVOICE_COMPETENCE_INVALID', 400);
    }
    if (!CATEGORY_NAMES[category]) {
      throw createServiceError('Tipo de cobrança inválido.', 'INVOICE_CATEGORY_INVALID', 400);
    }

    const student = mongoose.isValidObjectId(studentId)
      ? await Student.findOne({ _id: studentId, school_id: schoolId })
        .select('fullName financialResp financialTutorId tutors').lean()
      : null;
    if (!student) throw createServiceError('Aluno não encontrado.', 'STUDENT_NOT_FOUND', 404);

    const year = yearOf(competence);
    const linkedTutorId = await this._resolvePaidInvoiceTutor(student, tutorId, schoolId);
    await invoiceCompetenceService.assertYearAllowed({ schoolId, studentId, year });

    const customDescription = String(payload.description || '').trim();
    const name = chargeName(category, competence);
    const description = customDescription
      ? `${customDescription} - ${name.replace(`${CATEGORY_NAMES[category]} `, '')}`
      : `${name} - ${student.fullName}`;
    const charge = { schoolId, studentId, competence, category, description };
    await invoiceCompetenceService.assertAvailable(charge);

    const invoice = new Invoice({
      student: studentId,
      tutor: linkedTutorId || undefined,
      school_id: schoolId,
      schoolYear: await invoiceCompetenceService.findSchoolYearId(schoolId, year),
      description,
      ...this._competenceFields(charge),
      value: paymentData.amount,
      dueDate: dueDateFor(competence, Number.parseInt(payload.dueDay, 10) || 10),
      gateway: 'manual',
    });
    this._applyManualPayment(invoice, paymentData, actor);

    try {
      await invoice.save();
    } catch (error) {
      if (invoiceCompetenceService.isDuplicateKey(error)) throw await invoiceCompetenceService.duplicateKeyError(charge);
      throw error;
    }

    financeRuntime.invalidateSchool(schoolId);
    NotificationService.invalidateForecastCache({ schoolId });
    await this._auditPayment({
      schoolId, actor, invoiceId: invoice._id, action: 'CREATE', previous: null,
      current: this._paymentSnapshot(invoice), reason: 'MANUAL_PAYMENT_REGISTERED',
    });
    await this._refreshScoreIfDue(invoice, schoolId);

    return this.getInvoiceById(invoice._id, schoolId);
  }

  _paymentSnapshot(invoice) {
    return {
      student: String(invoice.student?._id || invoice.student || ''),
      description: invoice.description,
      competence: invoice.competence || competenceFromDueDate(invoice.dueDate),
      status: invoice.status,
      value: invoice.value,
      paidAmount: invoice.paidAmount,
      paidAt: invoice.paidAt,
      paymentMethod: invoice.paymentMethod,
      gateway: invoice.gateway,
      externalId: invoice.external_id || null,
    };
  }

  _applyManualPayment(invoice, paymentData, actor) {
    invoice.status = 'paid';
    invoice.paidAt = paymentData.paidAt;
    invoice.paidAmount = paymentData.amount;
    invoice.paymentMethod = paymentData.method;
    invoice.manualPayment = {
      enabled: true,
      method: paymentData.method,
      paidAt: paymentData.paidAt,
      amount: paymentData.amount,
      note: paymentData.note,
      receiptUrl: paymentData.receipt
        ? `/api/invoices/${invoice._id}/manual-payment/receipt`
        : paymentData.receiptUrl,
      receiptFileName: paymentData.receiptFileName,
      receiptMimeType: paymentData.receiptMimeType,
      receiptSize: paymentData.receiptSize,
      receiptData: paymentData.receipt?.data || undefined,
      registeredBy: this._getActorId(actor),
      registeredAt: new Date(),
    };
  }

  /**
   * Estorna um pagamento registrado manualmente. A fatura fica cancelada, com
   * o registro original preservado, e o mes volta a ficar disponivel.
   */
  async reverseManualPayment(invoiceId, schoolId, payload = {}, actor = {}) {
    const reason = String(payload?.reason || '').trim();
    if (!reason) {
      throw createServiceError('Informe o motivo do estorno.', 'REVERSAL_REASON_REQUIRED', 400);
    }
    const invoice = await Invoice.findOne({ _id: invoiceId, school_id: schoolId });
    if (!invoice) throw createServiceError('Fatura não encontrada', 'INVOICE_NOT_FOUND', 404);
    if (invoice.status !== 'paid' || !invoice.manualPayment?.enabled) {
      throw createServiceError(
        'Só é possível estornar um pagamento registrado manualmente.', 'MANUAL_PAYMENT_NOT_FOUND', 409
      );
    }
    if (await FiscalDocument.exists({ school_id: schoolId, invoices: invoice._id, active: true })) {
      throw createServiceError(
        'Esta cobrança tem nota fiscal ativa. Cancele a nota antes de estornar o pagamento.',
        'INVOICE_HAS_FISCAL_DOCUMENT', 409
      );
    }

    // O boleto/Pix que nao foi cancelado na baixa nao pode sobrar ativo.
    let gatewayWarning = null;
    if (this._hasGatewayCharge(invoice) && invoice.gatewaySync?.cancelStatus !== 'success') {
      const canceled = await this._cancelInvoiceCharge(invoice, schoolId);
      invoice.gatewaySync = this._buildGatewaySyncPatch({
        provider: String(invoice.gateway).toLowerCase(),
        externalId: String(invoice.external_id),
        providerStatus: canceled.providerStatus,
        cancelStatus: canceled.status,
        cancelReason: 'payment_reversed',
        lastError: canceled.error,
      });
      if (canceled.status === 'failed') {
        gatewayWarning = 'Pagamento estornado, mas o boleto/Pix original ainda pode estar ativo no banco. Verifique antes de gerar outra cobrança.';
      }
    }

    const previous = this._paymentSnapshot(invoice);
    const actorId = this._getActorId(actor);
    const now = new Date();
    invoice.status = 'canceled';
    invoice.cancellation = { reason: 'payment_reversed', note: reason, requestedBy: actorId, requestedAt: now };
    invoice.manualPayment.enabled = false;
    invoice.manualPayment.reversedBy = actorId;
    invoice.manualPayment.reversedAt = now;
    invoice.manualPayment.reversalReason = reason;
    await invoice.save();

    financeRuntime.invalidateSchool(schoolId);
    NotificationService.invalidateForecastCache({ schoolId });
    await this._auditPayment({
      schoolId, actor, invoiceId: invoice._id, action: 'UPDATE', previous,
      current: { ...this._paymentSnapshot(invoice), reversalReason: reason }, reason: 'MANUAL_PAYMENT_REVERSED',
    });
    await this._refreshScoreIfDue(invoice, schoolId);

    return { invoice: await this.getInvoiceById(invoice._id, schoolId) || invoice, gatewayWarning };
  }

  async resendNotification(invoiceId, schoolId) {
    const invoice = await Invoice.findOne({
      _id: invoiceId,
      school_id: schoolId,
    })
      .populate('student')
      .populate('tutor');

    if (!invoice) throw new Error('Fatura não encontrada.');
    if (invoice.status === 'paid' || invoice.status === 'canceled') {
      throw new Error('Fatura já paga/cancelada.');
    }

    const result = await NotificationService.enqueueInvoiceManually({
      schoolId,
      invoice,
      type: 'manual',
      force: true,
      dispatchOrigin: 'manual_force',
    });

    if (!result?.ok) {
      throw new Error(result?.message || 'Não foi possível reenfileirar a mensagem.');
    }

    NotificationService.processQueue({ schoolId });

    return {
      ok: true,
      message: 'Notificacao reenfileirada com sucesso.',
    };
  }

  async resendNotificationWithOutcome(invoiceId, schoolId) {
    const invoice = await Invoice.findOne({
      _id: invoiceId,
      school_id: schoolId,
    })
      .populate('student')
      .populate('tutor');

    if (!invoice) {
      return {
        success: true,
        status: 'failed',
        code: 'INVOICE_NOT_FOUND',
        category: 'business_rule',
        title: 'Fatura nao encontrada',
        user_message: 'Nao foi possivel localizar a cobranca solicitada.',
        technical_message: 'Invoice nao encontrada para reenvio manual.',
        retryable: false,
        field: null,
        item_id: invoiceId,
        invoice_id: invoiceId,
      };
    }

    if (!invoice) {
      return {
        success: true,
        status: 'failed',
        code: 'INVOICE_NOT_FOUND',
        category: 'business_rule',
        title: 'Fatura nÃ£o encontrada',
        user_message: 'NÃ£o foi possÃ­vel localizar a cobranÃ§a solicitada.',
        technical_message: 'Invoice nÃ£o encontrada para reenvio manual.',
        retryable: false,
        field: null,
        item_id: invoiceId,
        invoice_id: invoiceId,
      };
    }

    return NotificationService.enqueueInvoiceManually({
      schoolId,
      invoice,
      type: 'manual',
      force: true,
      dispatchOrigin: 'manual_force',
      processNow: true,
    });
  }

  async processDailyReminders() {
    await NotificationService.scanAndQueueInvoices({
      dispatchOrigin: 'daily_reminder',
    });
    NotificationService.processQueue();

    return {
      ok: true,
      message: 'Varredura de lembretes iniciada com sucesso.',
    };
  }

  _scheduleFinanceSync(schoolId, { reason = 'background_refresh', force = false, studentId = null, singleInvoiceId = null } = {}) {
    if (!schoolId) return { scheduled: false, reason: 'missing_school' };

    const gate = financeRuntime.shouldAllowSync(schoolId, { force });

    if (!gate.allowed) {
      financeDebugLog(`🟡 [InvoiceService] Sync não agendada para escola ${schoolId}`, {
        reason: gate.reason,
        force,
      });

      return {
        scheduled: false,
        reason: gate.reason,
        state: gate.state,
      };
    }

    financeDebugLog(`🕒 [InvoiceService] Sync em background agendada`, {
      schoolId,
      reason,
      force,
    });

    setImmediate(() => {
      this.syncPendingInvoices(studentId, schoolId, singleInvoiceId, { force, reason })
        .catch((error) => {
          console.error(`⚠️ [InvoiceService] Background finance sync falhou (${reason}):`, error.message);
        });
    });

    return {
      scheduled: true,
      reason,
    };
  }

  _shouldRefreshInvoiceList(filters = {}) {
    const status = String(filters?.status || '').trim().toLowerCase();

    if (!status) return true;
    return ['pending', 'overdue'].includes(status);
  }

  async _runLimitedConcurrency(items = [], limit = 5, handler = async () => {}) {
    if (!Array.isArray(items) || items.length === 0) {
      return;
    }

    const maxConcurrency = Math.max(1, Math.min(Number(limit) || 1, items.length));
    let cursor = 0;

    const workers = Array.from({ length: maxConcurrency }, async () => {
      while (cursor < items.length) {
        const currentIndex = cursor++;
        const currentItem = items[currentIndex];
        await handler(currentItem, currentIndex);
      }
    });

    await Promise.all(workers);
  }

  _parseProviderDateValue(value) {
    if (value === null || value === undefined || value === '') {
      return null;
    }

    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }

    if (typeof value === 'number') {
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? null : d;
    }

    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return null;

      // Cora date precedence:
      // occurrence_date -> finalized_at -> paid_at.
      // Date-only values do not carry timezone, so we anchor them at noon UTC
      // to preserve the business day when rendered in local timezones.
      const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (dateOnlyMatch) {
        const [, yearRaw, monthRaw, dayRaw] = dateOnlyMatch;
        const d = new Date(Date.UTC(Number(yearRaw), Number(monthRaw) - 1, Number(dayRaw), 12, 0, 0, 0));
        return Number.isNaN(d.getTime()) ? null : d;
      }

      const d = new Date(trimmed);
      return Number.isNaN(d.getTime()) ? null : d;
    }

    return null;
  }

  _normalizeInvoiceCachePayload(value = {}) {
    const normalized = {};

    for (const key of Object.keys(value).sort()) {
      const currentValue = value[key];
      if (currentValue === undefined || currentValue === null || currentValue === '') continue;
      normalized[key] = String(currentValue);
    }

    return normalized;
  }

  _normalizeOptionalString(value) {
    const normalized = String(value || '').trim();
    return normalized || null;
  }

  _buildGatewayBankSlipPatch(currentInvoice = {}, providerInfo = {}) {
    const patch = {};

    const nextBoletoUrl = this._normalizeOptionalString(providerInfo?.boleto_url);
    const nextBarcode = normalizeBarcode(providerInfo?.boleto_barcode);
    const nextDigitableLine = normalizeDigitableLine(
      providerInfo?.boleto_digitable_line ||
      providerInfo?.boleto_digitable ||
      providerInfo?.digitable_line ||
      providerInfo?.digitable
    );

    if (nextBoletoUrl && nextBoletoUrl !== this._normalizeOptionalString(currentInvoice?.boleto_url)) {
      patch.boleto_url = nextBoletoUrl;
    }

    if (nextBarcode && nextBarcode !== this._normalizeOptionalString(currentInvoice?.boleto_barcode)) {
      patch.boleto_barcode = nextBarcode;
    }

    if (nextDigitableLine && nextDigitableLine !== this._normalizeOptionalString(currentInvoice?.boleto_digitable_line)) {
      patch.boleto_digitable_line = nextDigitableLine;
    }

    return patch;
  }

  _translateGatewayError(error, payerName = 'o responsável') {
    let errorData = null;

    if (error.response && error.response.data) {
      errorData = error.response.data;
    } else {
      try {
        const match = error.message.match(/\{.*\}/);
        if (match) errorData = JSON.parse(match[0]);
      } catch (e) { /* ignora */ }
    }

    if (errorData && errorData.errors && Array.isArray(errorData.errors) && errorData.errors.length > 0) {
      const err = errorData.errors[0];
      const code = (err.code || '').toLowerCase();
      const msg = (err.message || '').toLowerCase();

      if (code === 'customer.email' || msg.includes('email')) {
        return `O e-mail do Responsável Financeiro (${payerName}) é inválido ou mal formatado. Corrija o cadastro.`;
      }
      if (code === 'customer.document' || code === 'customer.document.identity' || msg.includes('cpf') || msg.includes('cnpj')) {
        return `O CPF/CNPJ do Responsável (${payerName}) é inválido. Verifique se os números estão corretos.`;
      }
      if (code === 'customer.name' || msg.includes('name')) {
        return `O nome do Responsável (${payerName}) está incompleto ou inválido para o banco.`;
      }
      if (code === 'services.amount' || msg.includes('amount')) {
        return `O valor da cobrança é inválido (deve ser maior que zero).`;
      }
      if (code === 'payment_options.due_date' || msg.includes('due_date')) {
        return `A data de vencimento é inválida ou antiga demais para registro.`;
      }

      return `Erro no Banco Cora: ${err.message}`;
    }

    const errorString = (error.message || '').toLowerCase();

    if (errorString.includes('customer.email')) return `E-mail do responsável (${payerName}) inválido.`;
    if (errorString.includes('customer.document')) return `CPF do responsável (${payerName}) inválido.`;
    if (errorString.includes('socket hang up') || errorString.includes('econneused')) return 'Erro de conexão com o banco. Tente novamente.';

    return error.message.replace('Erro Cora Create:', '').trim() || 'Erro desconhecido ao comunicar com o banco.';
  }

  _getActorId(actor = {}) {
    return actor?.id || actor?._id || actor?.userId || null;
  }

  _normalizeCancellationData(payload = {}) {
    const reason = String(payload?.reason || '').trim();
    const note = String(payload?.note || payload?.notes || '').trim();

    if (!reason) {
      throw createServiceError(
        'Informe o motivo do cancelamento da cobrança.',
        'INVOICE_CANCEL_REASON_REQUIRED',
        400
      );
    }

    if (!CANCELLATION_REASONS.has(reason)) {
      throw createServiceError(
        'Motivo de cancelamento inválido.',
        'INVOICE_CANCEL_REASON_INVALID',
        400
      );
    }

    return {
      reason,
      note: note || null,
    };
  }

  _buildGatewaySyncPatch({ provider, externalId, providerStatus = null, cancelStatus, cancelReason, lastError = null }) {
    return {
      provider: provider || null,
      externalId: externalId || null,
      status: providerStatus || null,
      cancelStatus,
      cancelReason: cancelReason || null,
      lastSyncAt: new Date(),
      lastError: lastError || null,
    };
  }

  _normalizeGatewayCancelError(error, gatewayName, invoice) {
    const gatewayKey = String(gatewayName || '').toUpperCase();
    const details = {
      invoiceId: invoice?._id ? String(invoice._id) : null,
      externalId: invoice?.external_id ? String(invoice.external_id) : null,
      gateway: gatewayKey,
      providerStatus: error?.status || null,
      providerResponse: error?.providerResponse || null,
      originalMessage: error?.message || null,
    };

    if (gatewayKey === 'CORA') {
      return createServiceError(
        'Não foi possível cancelar esta cobrança na Cora. A cobrança não foi alterada no sistema.',
        'CORA_CANCEL_FAILED',
        error?.status && Number(error.status) >= 400 && Number(error.status) < 500 ? 409 : 502,
        details
      );
    }

    return createServiceError(
      'Não foi possível cancelar esta cobrança no gateway. A cobrança não foi alterada no sistema.',
      'GATEWAY_CANCEL_FAILED',
      502,
      details
    );
  }

  async cancelInvoice(invoiceId, schoolId, payload = {}, actor = {}) {
    const cancellationData = this._normalizeCancellationData(payload);
    const invoice = await Invoice.findOne({ _id: invoiceId, school_id: schoolId });
    if (!invoice) throw new Error('Fatura não encontrada');
    if (invoice.status === 'paid') throw new Error('Fatura já PAGA não pode ser cancelada.');
    if (invoice.status === 'canceled') throw new Error('Fatura já está cancelada.');

    const gateway = String(invoice.gateway || '').toLowerCase();
    const externalId = invoice.external_id ? String(invoice.external_id) : null;
    const shouldCancelCora = gateway === 'cora' && !!externalId;
    const shouldTryMercadoPago = gateway === 'mercadopago' && !!externalId;

    let providerStatus = null;
    let gatewayCancelStatus = shouldCancelCora || shouldTryMercadoPago ? 'success' : 'not_needed';

    if (shouldCancelCora || shouldTryMercadoPago) {
      const school = await School.findById(schoolId).lean();
      const gatewayName = shouldCancelCora ? 'CORA' : 'MERCADOPAGO';

      try {
        const gatewayClient = await GatewayFactory.create(school, gatewayName);
        const gatewayResult = await gatewayClient.cancelInvoice(externalId);
        providerStatus = gatewayResult?.providerStatus || gatewayResult?.status || null;
      } catch (error) {
        console.error(`❌ [InvoiceService] Falha ao cancelar no gateway (${gatewayName})`, {
          invoiceId: String(invoice._id),
          externalId,
          message: error.message,
        });
        if (gatewayName === 'MERCADOPAGO') {
          gatewayCancelStatus = 'failed';
          console.warn(`⚠️ [InvoiceService] Mantendo comportamento legado: cancelamento local continuará após falha no Mercado Pago.`);
        } else {
          throw this._normalizeGatewayCancelError(error, gatewayName, invoice);
        }
      }
    }

    invoice.status = 'canceled';
    invoice.cancellation = {
      reason: cancellationData.reason,
      note: cancellationData.note,
      requestedBy: this._getActorId(actor),
      requestedAt: new Date(),
    };
    invoice.gatewaySync = this._buildGatewaySyncPatch({
      provider: gateway || 'manual',
      externalId,
      providerStatus,
      cancelStatus: gatewayCancelStatus,
      cancelReason: cancellationData.reason,
    });

    await invoice.save();
    NotificationService.invalidateForecastCache({ schoolId });

    if (invoice.tutor) {
      try {
        await tutorFinancialScoreService.calculateTutorScore(invoice.tutor, schoolId);
      } catch (scoreError) {
        console.error('⚠️ [InvoiceService] Erro ao recalcular score após cancelInvoice (não bloqueante):', scoreError.message);
      }
    }

    financeRuntime.invalidateSchool(schoolId);

    return await this.getInvoiceById(invoice._id, schoolId) || invoice;
  }

  _normalizeManualPaymentReceipt(file) {
    if (!file) return null;

    const mimeType = String(file.mimetype || '').toLowerCase();
    if (!MANUAL_PAYMENT_RECEIPT_MIME_TYPES.has(mimeType)) {
      throw createServiceError(
        'Formato de comprovante invalido. Use PDF, JPG, JPEG, PNG ou WEBP.',
        'MANUAL_PAYMENT_RECEIPT_INVALID_TYPE',
        400
      );
    }

    const data = Buffer.isBuffer(file.buffer) ? file.buffer : null;
    const size = Number(file.size || data?.length || 0);
    if (!data || size <= 0) {
      throw createServiceError(
        'O comprovante selecionado esta vazio ou invalido.',
        'MANUAL_PAYMENT_RECEIPT_INVALID_FILE',
        400
      );
    }

    return {
      fileName: file.originalname || 'comprovante',
      mimeType,
      size,
      data,
    };
  }

  _normalizeManualPaymentData(payload = {}, receiptFile = null) {
    const method = String(payload?.method || '').trim();
    if (!MANUAL_PAYMENT_METHODS.has(method)) {
      throw createServiceError(
        'Informe uma forma de pagamento externo válida.',
        'MANUAL_PAYMENT_METHOD_INVALID',
        400
      );
    }

    const paidAt = this._parseProviderDateValue(payload?.paidAt);
    if (!paidAt) {
      throw createServiceError(
        'Informe a data do pagamento externo.',
        'MANUAL_PAYMENT_PAID_AT_REQUIRED',
        400
      );
    }
    if (brazilDay(paidAt) > brazilDay()) {
      throw createServiceError(
        'A data do pagamento não pode ser futura.',
        'MANUAL_PAYMENT_PAID_AT_FUTURE',
        400
      );
    }

    const amount = Math.round(Number(payload?.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw createServiceError(
        'Informe o valor pago em centavos.',
        'MANUAL_PAYMENT_AMOUNT_INVALID',
        400
      );
    }

    const note = String(payload?.note || payload?.notes || '').trim();
    const receipt = this._normalizeManualPaymentReceipt(receiptFile);
    const receiptUrl = String(payload?.receiptUrl || '').trim();
    const receiptFileName = String(payload?.receiptFileName || '').trim();
    const receiptMimeType = String(payload?.receiptMimeType || '').trim();
    const receiptSize = Math.round(Number(payload?.receiptSize || 0));

    return {
      method,
      paidAt,
      amount,
      note: note || null,
      receipt,
      receiptUrl: receipt ? null : (receiptUrl || null),
      receiptFileName: receipt ? receipt.fileName : (receiptFileName || null),
      receiptMimeType: receipt ? receipt.mimeType : (receiptMimeType || null),
      receiptSize: receipt ? receipt.size : (Number.isFinite(receiptSize) && receiptSize > 0 ? receiptSize : null),
      cancelGatewayInvoice: payload?.cancelGatewayInvoice !== false,
    };
  }

  async registerManualPayment(invoiceId, schoolId, payload = {}, actor = {}, receiptFile = null) {
    const paymentData = this._normalizeManualPaymentData(payload, receiptFile);
    const invoice = await Invoice.findOne({ _id: invoiceId, school_id: schoolId });

    if (!invoice) throw createServiceError('Fatura não encontrada', 'INVOICE_NOT_FOUND', 404);
    if (invoice.status === 'paid') {
      throw createServiceError('Fatura já está paga.', 'INVOICE_ALREADY_PAID', 409);
    }
    if (invoice.status === 'canceled') {
      throw createServiceError(
        'Fatura cancelada não pode receber baixa manual.',
        'INVOICE_ALREADY_CANCELED',
        409
      );
    }

    const gateway = String(invoice.gateway || '').toLowerCase();
    const externalId = invoice.external_id ? String(invoice.external_id) : null;
    const shouldCancelCharge = paymentData.cancelGatewayInvoice && this._hasGatewayCharge(invoice);
    const buildSync = ({ status, providerStatus = null, error = null }) => this._buildGatewaySyncPatch({
      provider: gateway || 'manual',
      externalId,
      providerStatus,
      cancelStatus: status,
      cancelReason: shouldCancelCharge ? 'paid_outside_gateway' : null,
      lastError: error,
    });

    const previous = this._paymentSnapshot(invoice);
    this._applyManualPayment(invoice, paymentData, actor);
    invoice.gatewaySync = buildSync({ status: shouldCancelCharge ? 'pending' : 'not_needed' });
    // Grava como paga antes de cancelar no banco: o aviso de cancelamento que
    // o banco envia em seguida ja encontra a fatura paga e e ignorado.
    await invoice.save();

    let gatewayCancelStatus = 'not_needed';
    let gatewayWarning = null;
    if (shouldCancelCharge) {
      const canceled = await this._cancelInvoiceCharge(invoice, schoolId);
      gatewayCancelStatus = canceled.status;
      if (canceled.status === 'failed') {
        const label = gateway === 'cora' ? 'boleto Cora' : 'Pix do Mercado Pago';
        gatewayWarning =
          `Pagamento registrado, mas o ${label} ainda pode estar ativo. Verifique ou reprocesse o cancelamento no gateway.`;
      }
      invoice.gatewaySync = buildSync(canceled);
      await invoice.save();
    }

    financeRuntime.invalidateSchool(schoolId);
    NotificationService.invalidateForecastCache({ schoolId });
    await this._auditPayment({
      schoolId, actor, invoiceId: invoice._id, action: 'UPDATE', previous,
      current: this._paymentSnapshot(invoice), reason: 'MANUAL_PAYMENT_REGISTERED',
    });
    await this._refreshScoreIfDue(invoice, schoolId);

    const updatedInvoice = await this.getInvoiceById(invoice._id, schoolId) || invoice;

    return {
      invoice: updatedInvoice,
      gatewayWarning,
      gatewayCancelStatus,
    };
  }

  async getManualPaymentReceipt(invoiceId, schoolId) {
    const invoice = await Invoice.findOne({ _id: invoiceId, school_id: schoolId })
      .select('+manualPayment.receiptData manualPayment')
      .lean();

    const receipt = invoice?.manualPayment;
    if (!receipt?.receiptData) {
      throw createServiceError(
        'Comprovante da baixa manual nao encontrado.',
        'MANUAL_PAYMENT_RECEIPT_NOT_FOUND',
        404
      );
    }

    return {
      data: receipt.receiptData,
      fileName: receipt.receiptFileName || 'comprovante',
      mimeType: receipt.receiptMimeType || 'application/octet-stream',
      size: receipt.receiptSize || receipt.receiptData.length,
    };
  }

  async handlePaymentWebhook(externalId, providerName, statusRaw, paidAtRaw = null) {
    const hookRunId = `${providerName || 'PROVIDER'}-${Date.now()}`;

    financeDebugLog(`\n🔔 [handlePaymentWebhook ${hookRunId}] chamado`, {
      externalId: String(externalId),
      providerName,
      statusRaw: statusRaw ?? null,
      paidAtRaw: paidAtRaw ?? null
    });

    let invoice = await Invoice.findOne({
      $or: [{ external_id: externalId }, { mp_payment_id: externalId }]
    });

    if (!invoice) {
      console.warn(`⚠️ [handlePaymentWebhook ${hookRunId}] invoice não encontrada no DB`, { externalId: String(externalId) });
      return { processed: false, updated: false, reason: 'not_found' };
    }

    if ((!statusRaw || statusRaw === null) && String(providerName).toUpperCase().includes('MERCADO_PAGO')) {
      try {
        const school = await School.findById(invoice.school_id).select('+mercadoPagoConfig.prodAccessToken').lean();
        const mpToken = school?.mercadoPagoConfig?.prodAccessToken;

        if (mpToken) {
          const res = await axios.get(`https://api.mercadopago.com/v1/payments/${externalId}`, {
            headers: { Authorization: `Bearer ${mpToken}` },
            timeout: 20000
          });

          statusRaw = res.data?.status || null;

          const mpPaidAt = res.data?.date_approved || res.data?.dateApproved || null;
          if (!paidAtRaw && mpPaidAt) paidAtRaw = mpPaidAt;
        }
      } catch (e) {
        console.error(`❌ [handlePaymentWebhook ${hookRunId}] erro consultando MP:`, e.message);
      }
    }

    let novoStatus = invoice.status;
    let providerConfirmedPayment = false;

    const statusPago = ['approved', 'paid', 'COMPLETED', 'LIQUIDATED', 'PAID'];
    const statusCancelado = ['cancelled', 'rejected', 'CANCELED', 'canceled', 'CANCELLED'];

    if (statusRaw) {
      const s = String(statusRaw);
      const sl = s.toLowerCase();

      if (statusPago.includes(s) || statusPago.includes(sl) || sl === 'paid') {
        novoStatus = 'paid';
        providerConfirmedPayment = true;
      } else if (statusCancelado.includes(s) || statusCancelado.includes(sl)) {
        novoStatus = 'canceled';
      }
    }

    // Fatura paga nao volta a cancelada: ao dar baixa manual o proprio sistema
    // cancela o boleto/Pix, e o banco avisa esse cancelamento logo depois.
    if (invoice.status === 'paid' && novoStatus === 'canceled') {
      financeDebugLog(`🟡 [handlePaymentWebhook ${hookRunId}] Cancelamento ignorado: fatura já paga`, {
        invoiceId: String(invoice._id),
      });
      return { processed: true, updated: false, ignored: true, invoice, newStatus: 'paid' };
    }

    // Com baixa manual, os avisos do banco nao alteram a fatura nem geram
    // agradecimento. Se ele tambem confirmar pagamento, pode ter sido em dobro.
    if (invoice.status === 'paid' && invoice.manualPayment?.enabled) {
      if (providerConfirmedPayment) {
        console.warn(`⚠️ [handlePaymentWebhook ${hookRunId}] Possível pagamento em dobro`, {
          invoiceId: String(invoice._id), externalId: String(externalId), providerName,
        });
        invoice.gatewaySync = this._buildGatewaySyncPatch({
          provider: String(invoice.gateway || '').toLowerCase(),
          externalId: String(externalId),
          providerStatus: 'paid',
          cancelStatus: 'failed',
          cancelReason: 'paid_outside_gateway',
          lastError: 'O banco também confirmou o pagamento desta cobrança. Verifique se houve pagamento em dobro.',
        });
        await invoice.save();
        financeRuntime.invalidateSchool(invoice.school_id);
      }
      return { processed: true, updated: false, ignored: true, invoice, newStatus: 'paid' };
    }

    const paidAtParsed = this._parseProviderDateValue(paidAtRaw);

    let wasUpdated = false;

    const shouldUpdatePaidAt =
      novoStatus === 'paid' &&
      (paidAtParsed && (!invoice.paidAt || invoice.paidAt.getTime() !== paidAtParsed.getTime()));

    if (invoice.status !== novoStatus || shouldUpdatePaidAt) {
      const oldStatus = invoice.status;

      invoice.status = novoStatus;

      if (novoStatus === 'paid') {
        // Never invent paidAt here. If the provider did not send a trusted
        // timestamp, preserve the existing value or keep it null.
        if (paidAtParsed) invoice.paidAt = paidAtParsed;
      }

      await invoice.save();
      financeRuntime.invalidateSchool(invoice.school_id);
      NotificationService.invalidateForecastCache({ schoolId: invoice.school_id });

      console.log(`✅ [DB UPDATE ${hookRunId}] Fatura ${invoice._id} atualizada`, {
        oldStatus,
        newStatus: novoStatus,
        paidAt: invoice.paidAt || null,
        providerName
      });

      wasUpdated = true;

      if (invoice.tutor) {
        try {
          await tutorFinancialScoreService.calculateTutorScore(invoice.tutor, invoice.school_id);
        } catch (scoreError) {
          console.error('⚠️ [InvoiceService] Erro ao recalcular score após webhook (não bloqueante):', scoreError.message);
        }
      }
    } else {
      financeDebugLog(`🟡 [handlePaymentWebhook ${hookRunId}] Nenhuma alteração necessária`, {
        invoiceId: String(invoice._id),
        status: invoice.status,
        paidAt: invoice.paidAt || null
      });
    }

    return { processed: true, updated: wasUpdated, invoice, newStatus: novoStatus };
  }

  async generateBatchPdf(invoiceIds, schoolId) {
    const invoices = await Invoice.find({
      _id: { $in: invoiceIds },
      school_id: schoolId,
      $or: [
        { boleto_url: { $exists: true, $ne: null } },
        { mp_ticket_url: { $exists: true, $ne: null } }
      ]
    });

    if (!invoices.length) throw new Error("Nenhuma fatura com boleto/PDF encontrada.");

    const mergedPdf = await PDFDocument.create();
    let processedCount = 0;

    for (const inv of invoices) {
      const url = inv.boleto_url || inv.mp_ticket_url;
      if (!url) continue;

      try {
        const response = await axios.get(url, { responseType: 'arraybuffer' });
        const invoicePdf = await PDFDocument.load(response.data);
        const copiedPages = await mergedPdf.copyPages(invoicePdf, invoicePdf.getPageIndices());
        copiedPages.forEach((page) => mergedPdf.addPage(page));
        processedCount++;
      } catch (error) {
        console.error(`Erro ao baixar/processar boleto ${inv._id}:`, error.message);
      }
    }

    if (processedCount === 0) throw new Error("Falha ao processar arquivos PDF.");

    return await mergedPdf.save();
  }

  _fmtMonthKeyFromDate(d) {
    const dt = new Date(d);
    if (Number.isNaN(dt.getTime())) return null;
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const yyyy = String(dt.getFullYear());
    return `${mm}/${yyyy}`;
  }

  async syncPendingInvoices(studentId, schoolId, singleInvoiceId = null, options = {}) {
    const syncStart = financeRuntime.tryStartSync(schoolId, {
      force: options.force === true,
      reason: options.reason || 'sync_pending_invoices',
    });

    if (!syncStart.started) {
      financeDebugLog(`\n🟡 [sync-${schoolId}-${Date.now()}] Sync ignorado`, {
        schoolId,
        studentId: studentId || null,
        singleInvoiceId: singleInvoiceId || null,
        reason: syncStart.reason,
      });

      return {
        totalChecked: 0,
        updatedCount: 0,
        details: [],
        skipped: true,
        reason: syncStart.reason,
        syncState: syncStart.state,
      };
    }

    const syncRunId = `sync-${schoolId}-${Date.now()}`;
    const startedAt = Date.now();

    const filter = {
      school_id: schoolId,
      status: { $in: ['pending', 'overdue'] },
      gateway: { $in: ['mercadopago', 'cora'] },
      external_id: { $exists: true, $ne: null }
    };

    if (studentId) filter.student = studentId;
    if (singleInvoiceId) filter._id = singleInvoiceId;

    financeDebugLog(`\n🔄 [${syncRunId}] Iniciando syncPendingInvoices`, {
      schoolId,
      studentId: studentId || null,
      singleInvoiceId: singleInvoiceId || null
    });

    let stats = { totalChecked: 0, updatedCount: 0, details: [] };
    let syncError = null;

    try {
      const pendingInvoices = await Invoice.find(filter).lean();
      stats = { totalChecked: pendingInvoices.length, updatedCount: 0, details: [] };

    const coraPendings = pendingInvoices.filter(i => i.gateway === 'cora');
    const mpPendings = pendingInvoices.filter(i => i.gateway === 'mercadopago');

    financeDebugLog(`📌 [${syncRunId}] Pendentes no DB`, {
      total: pendingInvoices.length,
      cora: coraPendings.length,
      mercadopago: mpPendings.length
    });

    const tutorsToRecalculate = new Set();

    // --- CORA BULK ---
    let coraGateway = null;
    let bulkPaidIdsStr = [];

    try {
      const selectString = [
        'coraConfig.isSandbox',
        'coraConfig.sandbox.clientId',
        '+coraConfig.sandbox.certificateContent',
        '+coraConfig.sandbox.privateKeyContent',
        'coraConfig.production.clientId',
        '+coraConfig.production.certificateContent',
        '+coraConfig.production.privateKeyContent'
      ].join(' ');

      const school = await School.findById(schoolId).select(selectString).lean();
      const hasCora = !!(school?.coraConfig?.production?.clientId || school?.coraConfig?.sandbox?.clientId);

      if (hasCora && coraPendings.length > 0) {
        coraGateway = await GatewayFactory.create(school, 'CORA');

        if (typeof coraGateway.getPaidInvoices === 'function') {
          let minDue = null;
          for (const inv of coraPendings) {
            if (!inv?.dueDate) continue;
            const d = new Date(inv.dueDate);
            if (Number.isNaN(d.getTime())) continue;
            if (!minDue || d.getTime() < minDue.getTime()) minDue = d;
          }

          const floor = new Date();
          floor.setFullYear(floor.getFullYear() - 3);

          const startDate = minDue ? (minDue.getTime() < floor.getTime() ? floor : minDue) : floor;
          const endDate = new Date();

          financeDebugLog(`🧭 [${syncRunId}] CORA bulk range (by dueDate)`, {
            startDate: startDate.toISOString().split('T')[0],
            endDate: endDate.toISOString().split('T')[0],
            pendingCoraCount: coraPendings.length
          });

          const paidIds = await coraGateway.getPaidInvoices({
            startDate,
            endDate,
            states: ['PAID'],
            perPage: 100,
            maxPages: 1000
          });

          bulkPaidIdsStr = Array.isArray(paidIds) ? paidIds.map(x => String(x)) : [];

          financeDebugLog(`📦 [${syncRunId}] CORA BULK candidates`, {
            paidIdsCount: bulkPaidIdsStr.length
          });

          if (bulkPaidIdsStr.length > 0) {
            const affectedInvoices = await Invoice.find({
              school_id: schoolId,
              gateway: 'cora',
              status: { $in: ['pending', 'overdue'] },
              external_id: { $in: bulkPaidIdsStr }
            }).select('_id tutor');

            const result = await Invoice.updateMany(
              {
                school_id: schoolId,
                gateway: 'cora',
                status: { $in: ['pending', 'overdue'] },
                external_id: { $in: bulkPaidIdsStr }
              },
              {
                $set: { status: 'paid' }
              }
            );

            financeDebugLog(`📦 [${syncRunId}] CORA BULK updateMany`, {
              matchedCount: result.matchedCount,
              modifiedCount: result.modifiedCount
            });

            if (result.modifiedCount > 0) {
              stats.updatedCount += result.modifiedCount;

              for (const inv of affectedInvoices) {
                if (inv.tutor) tutorsToRecalculate.add(String(inv.tutor));
              }
            }
          }
        }
      }
    } catch (e) {
      console.error(`❌ [${syncRunId}] Erro no Sync CORA (bulk):`, e.message);
    }

    // --- MP TOKEN ---
    let mpToken = null;
    try {
      const selectString = '+mercadoPagoConfig.prodAccessToken';
      const schoolMp = await School.findById(schoolId).select(selectString).lean();
      mpToken = schoolMp?.mercadoPagoConfig?.prodAccessToken || null;
    } catch (e) {
      console.error(`❌ [${syncRunId}] Erro lendo token MP:`, e.message);
    }

    // --- FALLBACK INDIVIDUAL ---
    const MAX_INDIVIDUAL_CHECKS = 250;
    const toCheck = pendingInvoices.slice(0, MAX_INDIVIDUAL_CHECKS);

    await this._runLimitedConcurrency(toCheck, 5, async (inv) => {
      try {
        if (!inv.external_id) return;

        if (inv.gateway === 'mercadopago' && mpToken) {
          const res = await axios.get(`https://api.mercadopago.com/v1/payments/${inv.external_id}`, {
            headers: { Authorization: `Bearer ${mpToken}` },
            timeout: 20000
          });

          const status = res.data?.status || null;
          const paidAt = res.data?.date_approved || res.data?.dateApproved || null;

          const result = await this.handlePaymentWebhook(inv.external_id, 'MP-SYNC', status, paidAt);
          if (result.updated) {
            stats.updatedCount++;
            if (result.invoice?.tutor) tutorsToRecalculate.add(String(result.invoice.tutor));
          }
          return;
        }

        if (inv.gateway === 'cora' && coraGateway) {
          const info = await coraGateway.getInvoicePaymentInfo(inv.external_id);
          const boletoPatch = this._buildGatewayBankSlipPatch(inv, info);

          financeDebugLog(`🔎 [${syncRunId}] CORA status check`, {
            invoiceId: String(inv._id),
            external_id: String(inv.external_id),
            statusFromCora: info?.status,
            paidAtFromCora: info?.paidAt || null,
            boletoPatch
          });

          if (Object.keys(boletoPatch).length > 0) {
            const patchResult = await Invoice.updateOne(
              { _id: inv._id, school_id: schoolId, gateway: 'cora' },
              { $set: boletoPatch }
            );

            if (patchResult.modifiedCount > 0) {
              stats.updatedCount += 1;
            }
          }

          if (info?.status) {
            const result = await this.handlePaymentWebhook(inv.external_id, 'CORA-SYNC', info.status, info.paidAt);
            if (result.updated) {
              stats.updatedCount++;
              if (result.invoice?.tutor) tutorsToRecalculate.add(String(result.invoice.tutor));
            }
          }

          return;
        }
      } catch (e) {
        console.warn(`⚠️ [${syncRunId}] erro check individual`, {
          invoiceId: String(inv._id),
          gateway: inv.gateway,
          external_id: String(inv.external_id),
          message: e.message
        });
      }
    });

    // Post-bulk backfill: keep the 250-item status fallback intact, but repair
    // paidAt for every Cora invoice that the bulk sync marked as paid.
    if (bulkPaidIdsStr.length > 0 && coraGateway && typeof coraGateway.getInvoicePaymentInfo === 'function') {
      const backfillStartedAt = Date.now();
      const backfillMissingFilter = {
        school_id: schoolId,
        gateway: 'cora',
        external_id: { $in: bulkPaidIdsStr },
        status: 'paid',
        $or: [
          { paidAt: { $exists: false } },
          { paidAt: null }
        ]
      };

      let backfillFilledCount = 0;
      let backfillFailedCount = 0;

      try {
        const backfillCandidates = await Invoice.find(backfillMissingFilter)
          .select('_id tutor external_id paidAt')
          .lean();

        financeDebugLog(`🧩 [${syncRunId}] CORA paidAt backfill iniciado`, {
          candidateCount: backfillCandidates.length,
          bulkCandidateCount: bulkPaidIdsStr.length,
          concurrencyLimit: 5
        });

        await this._runLimitedConcurrency(backfillCandidates, 5, async (candidate) => {
          try {
            if (!candidate?.external_id) return;

            const info = await coraGateway.getInvoicePaymentInfo(candidate.external_id);
            const providerPaidAt = this._parseProviderDateValue(info?.paidAt);

            if (!providerPaidAt) {
              return;
            }

            const updateResult = await Invoice.updateOne(
              {
                _id: candidate._id,
                school_id: schoolId,
                gateway: 'cora',
                external_id: String(candidate.external_id),
                status: 'paid',
                $or: [
                  { paidAt: { $exists: false } },
                  { paidAt: null }
                ]
              },
              {
                $set: { paidAt: providerPaidAt }
              }
            );

            if (updateResult.modifiedCount > 0) {
              backfillFilledCount += 1;
              stats.updatedCount += 1;

              if (candidate.tutor) {
                tutorsToRecalculate.add(String(candidate.tutor));
              }
            }
          } catch (backfillError) {
            backfillFailedCount += 1;
            console.warn(`⚠️ [${syncRunId}] erro no backfill CORA paidAt`, {
              invoiceId: String(candidate?._id || ''),
              external_id: String(candidate?.external_id || ''),
              message: backfillError.message
            });
          }
        });

        const backfillRemainingCount = await Invoice.countDocuments(backfillMissingFilter);

        financeDebugLog(`📦 [${syncRunId}] CORA paidAt backfill finalizado`, {
          enteredCount: backfillCandidates.length,
          filledCount: backfillFilledCount,
          remainingWithoutPaidAt: backfillRemainingCount,
          failedCount: backfillFailedCount,
          durationMs: Date.now() - backfillStartedAt
        });
      } catch (backfillError) {
        console.error(`❌ [${syncRunId}] Erro no backfill CORA paidAt`, {
          message: backfillError.message,
          durationMs: Date.now() - backfillStartedAt
        });
      }
    }

    if (tutorsToRecalculate.size > 0) {
      try {
        await tutorFinancialScoreService.recalculateTutorsByIds([...tutorsToRecalculate], schoolId);
      } catch (scoreError) {
        console.error(`⚠️ [${syncRunId}] erro ao recalcular scores após sync:`, scoreError.message);
      }
    }

      if (stats.updatedCount > 0) {
        financeRuntime.invalidateSchool(schoolId);
        NotificationService.invalidateForecastCache({ schoolId });
      }

      if (options.reason !== 'cron_sweep' || stats.updatedCount > 0 || FINANCE_VERBOSE_LOGS) {
        console.log('[FinanceSync] Sync finalizado', {
          runId: syncRunId,
          schoolId: String(schoolId),
          reason: options.reason || 'finance_sync',
          totalChecked: stats.totalChecked,
          updatedCount: stats.updatedCount,
          durationMs: Date.now() - startedAt
        });
      }

      return stats;
    } catch (error) {
      syncError = error;
      console.error(`❌ [${syncRunId}] Sync falhou`, {
        message: error.message,
        durationMs: Date.now() - startedAt
      });
      throw error;
    } finally {
      financeRuntime.finishSync(schoolId, {
        success: !syncError,
        error: syncError,
        updatedCount: stats.updatedCount,
        durationMs: Date.now() - startedAt
      });
    }
  }

    async getAllInvoices(filters = {}, schoolId) {
      const cachePayload = this._normalizeInvoiceCachePayload(filters);
      const cached = financeRuntime.getCache('invoice:list', schoolId, cachePayload);

      if (cached && !cached.stale) {
        return cached.value;
      }

      const query = { school_id: schoolId };
      if (filters.status) query.status = filters.status;

      const invoices = await Invoice.find(query)
        .sort({ dueDate: -1 })
        .populate('student', 'fullName')
        .populate('tutor', 'fullName financialScore')
        .lean();

      financeRuntime.setCache('invoice:list', schoolId, cachePayload, invoices);

      return invoices;
    }

    async getInvoiceById(invoiceId, schoolId) {
      const cachePayload = this._normalizeInvoiceCachePayload({ invoiceId });
      const cached = financeRuntime.getCache('invoice:by-id', schoolId, cachePayload);

      if (cached && !cached.stale) {
        return cached.value;
      }

      const invoice = await Invoice.findOne({ _id: invoiceId, school_id: schoolId })
        .populate('student', 'fullName profilePicture')
        .populate('tutor', 'fullName financialScore')
        .lean();

      if (invoice) {
        financeRuntime.setCache('invoice:by-id', schoolId, cachePayload, invoice);
      }

      return invoice;
    }

  async getInvoicesByStudent(studentId, schoolId) {
      const cachePayload = this._normalizeInvoiceCachePayload({ studentId });
      const cached = financeRuntime.getCache('invoice:by-student', schoolId, cachePayload);

      if (cached && !cached.stale) {
        return cached.value;
      }

      const invoices = await Invoice.find({ student: studentId, school_id: schoolId })
        .sort({ dueDate: -1 })
        .populate('tutor', 'fullName financialScore')
        .lean();

      financeRuntime.setCache('invoice:by-student', schoolId, cachePayload, invoices);

      return invoices;
    }

  async processFinanceSyncSweep() {
    const schoolIds = await Invoice.distinct('school_id', {
      status: { $in: ['pending', 'overdue'] },
      gateway: { $in: ['mercadopago', 'cora'] },
      external_id: { $exists: true, $ne: null },
    });

    const stats = {
      totalSchools: schoolIds.length,
      startedSchools: 0,
      skippedSchools: 0,
      failedSchools: 0,
      updatedCount: 0,
      perSchool: [],
    };

    for (const schoolId of schoolIds) {
      try {
        const result = await this.syncPendingInvoices(null, schoolId, null, {
          reason: 'cron_sweep',
          force: false,
        });

        if (result?.skipped) {
          stats.skippedSchools++;
        } else {
          stats.startedSchools++;
          stats.updatedCount += result?.updatedCount || 0;
        }

        stats.perSchool.push({
          schoolId: String(schoolId),
          skipped: !!result?.skipped,
          updatedCount: result?.updatedCount || 0,
          reason: result?.reason || null,
        });
      } catch (error) {
        stats.failedSchools++;
        stats.perSchool.push({
          schoolId: String(schoolId),
          skipped: false,
          error: error.message,
        });
      }
    }

    return stats;
  }

  async findOverdue(schoolId) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return Invoice.find({
      school_id: schoolId,
      dueDate: { $lt: today },
      status: { $nin: ['paid', 'canceled'] }
    }).select('description value dueDate student tutor')
      .populate('student', 'fullName')
      .populate('tutor', 'fullName financialScore')
      .lean();
  }

  async debugCoraInvoice(externalId, schoolId) {
    const debugRunId = `cora-debug-${schoolId}-${Date.now()}`;
    const startedAt = Date.now();

    if (!externalId) throw new Error('externalId é obrigatório');

    const local = await Invoice.findOne({
      school_id: schoolId,
      external_id: String(externalId)
    })
      .select('_id status paidAt dueDate gateway external_id createdAt updatedAt tutor')
      .lean();

    const selectString = [
      'coraConfig.isSandbox',
      'coraConfig.sandbox.clientId',
      '+coraConfig.sandbox.certificateContent',
      '+coraConfig.sandbox.privateKeyContent',
      'coraConfig.production.clientId',
      '+coraConfig.production.certificateContent',
      '+coraConfig.production.privateKeyContent',
      'name'
    ].join(' ');

    const school = await School.findById(schoolId).select(selectString).lean();
    if (!school) throw new Error('Escola não encontrada');

    const coraGateway = await GatewayFactory.create(school, 'CORA');

    try {
      const paymentInfo = await coraGateway.getInvoicePaymentInfo(String(externalId));

      return {
        ok: true,
        debugRunId,
        externalId: String(externalId),
        environment: school?.coraConfig?.isSandbox ? 'sandbox' : 'production',
        localInvoice: local || null,
        cora: paymentInfo,
        durationMs: Date.now() - startedAt
      };
    } catch (e) {
      return {
        ok: false,
        debugRunId,
        externalId: String(externalId),
        environment: school?.coraConfig?.isSandbox ? 'sandbox' : 'production',
        localInvoice: local || null,
        durationMs: Date.now() - startedAt,
        error: {
          message: e.message,
          name: e.name,
          stack: e.stack
        }
      };
    }
  }
}

module.exports = new InvoiceService();
