const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const cancellationSchema = new Schema(
  {
    reason: { type: String },
    note: { type: String },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    requestedAt: { type: Date },
  },
  { _id: false }
);

const gatewaySyncSchema = new Schema(
  {
    provider: { type: String },
    externalId: { type: String },
    status: { type: String },
    cancelStatus: {
      type: String,
      enum: ['not_needed', 'pending', 'success', 'failed'],
    },
    cancelReason: { type: String },
    lastSyncAt: { type: Date },
    lastError: { type: String },
  },
  { _id: false }
);

const manualPaymentSchema = new Schema(
  {
    enabled: { type: Boolean, default: false },
    method: {
      type: String,
      enum: ['pix', 'bank_transfer', 'cash', 'card_machine', 'other'],
    },
    paidAt: { type: Date },
    amount: { type: Number },
    note: { type: String },
    receiptUrl: { type: String },
    receiptFileName: { type: String },
    receiptMimeType: { type: String },
    receiptSize: { type: Number },
    receiptData: { type: Buffer, select: false },
    registeredBy: { type: Schema.Types.ObjectId, ref: 'User' },
    registeredAt: { type: Date },
    // Estorno: a fatura fica cancelada e o registro original e mantido.
    reversedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reversedAt: { type: Date },
    reversalReason: { type: String },
  },
  { _id: false }
);

const invoiceSchema = new Schema(
  {
    student: {
      type: Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    tutor: {
      type: Schema.Types.ObjectId,
      ref: 'Tutor',
      required: false,
    },
    schoolYear: {
      type: Schema.Types.ObjectId,
      ref: 'SchoolYear',
    },
    school_id: {
      type: Schema.Types.ObjectId,
      ref: 'School',
      required: [true, 'A referencia da escola (school_id) e obrigatoria.'],
      index: true,
    },
    description: { type: String, required: true },
    // O que esta sendo cobrado. Opcional: quando ausente, a categoria e
    // deduzida da descricao (ver utils/fiscalInvoice.util.js).
    category: {
      type: String,
      enum: ['tuition', 'enrollment', 'negotiation', 'material', 'uniform', 'event', 'other'],
    },
    // Mes de referencia (AAAA-MM) e ano letivo. Ausentes nas faturas antigas,
    // em que vale o mes do vencimento.
    competence: { type: String, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    academicYear: { type: Number },
    // "AAAA-MM:tipo" enquanto a cobranca esta ativa; base do indice unico.
    activeCompetenceKey: { type: String },
    value: { type: Number, required: true }, // Em centavos
    dueDate: { type: Date, required: true },
    status: {
      type: String,
      enum: ['pending', 'paid', 'overdue', 'canceled'],
      default: 'pending',
      index: true,
    },
    paidAt: { type: Date },
    paidAmount: { type: Number },
    paymentMethod: {
      type: String,
      enum: ['pix', 'boleto', 'credit_card', 'manual', 'bank_transfer', 'cash', 'card_machine', 'other'],
    },

    gateway: {
      type: String,
      enum: ['mercadopago', 'cora', 'manual'],
      default: 'mercadopago',
    },

    // ID da transacao no gateway (Mercado Pago ou Cora)
    external_id: { type: String, index: true, sparse: true },

    cancellation: cancellationSchema,
    gatewaySync: gatewaySyncSchema,
    manualPayment: manualPaymentSchema,

    // Boleto
    boleto_url: { type: String },                  // Link do PDF do boleto
    boleto_barcode: { type: String },              // Codigo de barras oficial (44 digitos)
    boleto_digitable_line: { type: String },       // Linha digitavel oficial (47 digitos)

    // PIX
    pix_code: { type: String },                    // Codigo copia e cola
    pix_qr_base64: { type: String },               // Imagem QR, se disponivel

    // Campos legados do Mercado Pago
    mp_payment_id: { type: String, unique: true, sparse: true, index: true },
    mp_pix_copia_e_cola: { type: String },
    mp_pix_qr_base64: { type: String },
    mp_ticket_url: { type: String },
  },
  { timestamps: true }
);

const ACTIVE_COMPETENCE_INDEX = [
  { school_id: 1, student: 1, activeCompetenceKey: 1 },
  {
    unique: true,
    name: 'one_active_invoice_per_competence',
    partialFilterExpression: { activeCompetenceKey: { $type: 'string' } },
  },
];
invoiceSchema.index(...ACTIVE_COMPETENCE_INDEX);

// Cobranca cancelada libera o mes para uma nova.
invoiceSchema.pre('save', function releaseCompetence(next) {
  if (this.status === 'canceled' && this.activeCompetenceKey) this.activeCompetenceKey = undefined;
  next();
});

const Invoice = mongoose.model('Invoice', invoiceSchema);
module.exports = Invoice;
module.exports.ACTIVE_COMPETENCE_INDEX = ACTIVE_COMPETENCE_INDEX;
