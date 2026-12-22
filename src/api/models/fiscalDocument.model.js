const mongoose = require('mongoose');

const { Schema } = mongoose;

const addressSnapshotSchema = new Schema(
  {
    street: String,
    number: String,
    complement: String,
    neighborhood: String,
    city: String,
    state: String,
    zipCode: String,
    ibgeCityCode: String,
  },
  { _id: false }
);

const eventSchema = new Schema(
  {
    type: {
      type: String,
      enum: [
        'requested',
        'sent_to_provider',
        'issued',
        'rejected',
        'retry_requested',
        'cancel_requested',
        'cancel_rejected',
        'canceled',
        'delivery_requested',
        'external_payment_declared', 'manual_item_declared',
      ],
      required: true,
    },
    at: { type: Date, default: Date.now },
    actor: { type: Schema.Types.ObjectId, ref: 'User' },
    message: { type: String },
  },
  { _id: false }
);

/**
 * Nota fiscal de servico (NFS-e) emitida para uma ou mais cobrancas pagas.
 *
 * Uma cobranca so pode estar em uma nota "ativa" (processando ou emitida):
 * o indice unico parcial em `invoices` com `active: true` garante isso.
 * Notas rejeitadas ou canceladas ficam no historico com `active: false`.
 */
const fiscalDocumentSchema = new Schema(
  {
    school_id: { type: Schema.Types.ObjectId, ref: 'School', required: true, index: true },
    student: { type: Schema.Types.ObjectId, ref: 'Student', required: true, index: true },
    tutor: { type: Schema.Types.ObjectId, ref: 'Tutor' },
    invoices: [{ type: Schema.Types.ObjectId, ref: 'Invoice', required: true }],

    kind: { type: String, enum: ['nfse'], default: 'nfse' },
    status: {
      type: String,
      enum: ['processing', 'issued', 'rejected', 'canceled'],
      default: 'processing',
      index: true,
    },
    active: { type: Boolean, default: true },

    environment: { type: String, enum: ['homologation', 'production'], required: true },
    provider: { type: String, enum: ['simulated', 'national', 'municipal'], required: true },
    externalId: { type: String },
    // Emissor Nacional: Id da DPS enviada e chave de acesso (50 digitos) da nota.
    dpsId: { type: String },
    accessKey: { type: String, index: true },

    number: { type: String },
    series: { type: String },
    verificationCode: { type: String },
    issuedAt: { type: Date },
    competence: { type: String, required: true }, // YYYY-MM

    amountCents: { type: Number, required: true, min: 1 },
    originalAmountCents: { type: Number },
    discountCents: { type: Number, default: 0 },
    lateFeesCents: { type: Number, default: 0 },
    description: { type: String, required: true },
    // Meses pagos antes de a escola usar o sistema (sem cobranca cadastrada),
    // declarados pela gestao. manualKeys = "AAAA-MM:categoria" impede nota repetida.
    manualItems: [
      new Schema(
        {
          competence: String,
          category: String,
          description: String,
          amountCents: Number,
          paidAt: Date,
          method: { type: String, enum: ['pix', 'cash', 'transfer', 'card', 'other'] },
          note: String,
          declaredBy: { type: Schema.Types.ObjectId, ref: 'User' },
        },
        { _id: false }
      ),
    ],
    manualKeys: [{ type: String }],
    // Cobrancas pagas fora do sistema (Pix direto, boleto cancelado...), declaradas pela gestao.
    externalPayments: [
      new Schema(
        {
          invoice: { type: Schema.Types.ObjectId, ref: 'Invoice' },
          paidAt: Date,
          method: { type: String, enum: ['pix', 'cash', 'transfer', 'card', 'other'] },
          amountCents: Number,
          note: String,
          declaredBy: { type: Schema.Types.ObjectId, ref: 'User' },
        },
        { _id: false }
      ),
    ],

    service: {
      serviceListItem: String,
      nationalTaxCode: String,
      cnae: String,
      issRate: Number,
      issWithheld: Boolean,
      taxRegime: String,
    },
    issuer: {
      legalName: String,
      cnpj: String,
      municipalRegistration: String,
      address: addressSnapshotSchema,
    },
    taker: {
      type: { type: String, enum: ['tutor', 'student'] },
      name: String,
      cpf: String,
      email: String,
      phone: String,
      address: addressSnapshotSchema,
    },

    request: {
      requesterType: {
        type: String,
        enum: ['mother', 'father', 'guardian', 'student', 'school', 'other'],
        default: 'guardian',
      },
      requesterName: { type: String, trim: true },
      channel: {
        type: String,
        enum: ['whatsapp', 'counter', 'email', 'app', 'phone', 'other'],
        default: 'counter',
      },
      note: { type: String, trim: true, maxlength: 500 },
    },

    delivery: {
      channels: [{ type: String, enum: ['email', 'whatsapp', 'download'] }],
      status: {
        type: String,
        enum: ['not_requested', 'pending', 'sent', 'failed'],
        default: 'not_requested',
      },
    },

    rejection: {
      code: String,
      message: String,
    },
    cancellation: {
      reason: String,
      canceledAt: Date,
      canceledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    },

    pdfUrl: { type: String },
    xml: { type: String, select: false },

    events: { type: [eventSchema], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// Nota so com meses avulsos nao tem cobranca: o indice ignora a lista vazia.
const ACTIVE_INVOICE_INDEX = {
  unique: true,
  partialFilterExpression: { active: true, 'invoices.0': { $exists: true } },
  name: 'one_active_fiscal_document_per_invoice',
};
const ACTIVE_MANUAL_INDEX = {
  unique: true,
  partialFilterExpression: { active: true, 'manualKeys.0': { $exists: true } },
  name: 'one_active_fiscal_document_per_manual_month',
};
fiscalDocumentSchema.index({ school_id: 1, invoices: 1 }, ACTIVE_INVOICE_INDEX);
fiscalDocumentSchema.index({ school_id: 1, student: 1, manualKeys: 1 }, ACTIVE_MANUAL_INDEX);
fiscalDocumentSchema.index({ school_id: 1, student: 1, createdAt: -1 });
fiscalDocumentSchema.index({ school_id: 1, status: 1, createdAt: -1 });


module.exports = mongoose.model('FiscalDocument', fiscalDocumentSchema);
