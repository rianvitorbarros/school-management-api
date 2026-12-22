const mongoose = require('mongoose');

const SchoolSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    publicIdentifier: {
      type: String,
      trim: true,
      lowercase: true,
      sparse: true,
      unique: true,
    },
    legalName: { type: String },
    cnpj: { type: String },
    stateRegistration: { type: String },
    municipalRegistration: { type: String },
    inepCode: {
      type: String,
      trim: true,
      validate: {
        validator: (value) => value == null || value === '' || /^\d{8}$/.test(value),
        message: 'Codigo INEP deve conter exatamente 8 digitos numericos.',
      },
    },

    // Diferencia a operação institucional da escola.
    educationModel: {
      type: String,
      enum: ['regular', 'technical_apprenticeship'],
      default: 'regular',
    },

    academicSettings: {
      regularWeeklyScheduleMode: {
        type: String,
        enum: ['period_specific', 'shared_across_periods'],
        default: 'period_specific',
      },
    },

    // Novo campo para o Ato Autorizativo/Portaria
    authorizationProtocol: { type: String },

    contactPhone: { type: String },
    contactEmail: { type: String },

    address: {
      street: String,
      number: String,
      neighborhood: String,
      city: String,
      state: String,
      zipCode: String,
    },

    logo: {
      data: { type: Buffer, select: false },
      contentType: { type: String },
    },

    logoUrl: { type: String },

    platformContact: {
      responsibleName: { type: String, trim: true },
      responsibleEmail: { type: String, trim: true, lowercase: true },
      responsiblePhone: { type: String, trim: true },
    },

    platformAccess: {
      status: {
        type: String,
        enum: ['active', 'inactive', 'blocked', 'trial', 'cancelled'],
        default: 'active',
        index: true,
      },
      isBlocked: {
        type: Boolean,
        default: false,
        index: true,
      },
      reason: { type: String, trim: true, default: '' },
      notes: { type: String, trim: true, default: '' },
      blockedAt: { type: Date, default: null },
      blockedUntil: { type: Date, default: null },
      blockedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'PlatformAdmin', default: null },
      unblockedAt: { type: Date, default: null },
      unblockedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'PlatformAdmin', default: null },
      unblockNotes: { type: String, trim: true, default: '' },
    },

    preferredGateway: {
      type: String,
      enum: ['MERCADOPAGO', 'CORA'],
      default: 'MERCADOPAGO',
    },

    mercadoPagoConfig: {
      prodAccessToken: { type: String, select: false },
      prodPublicKey: { type: String },
      prodClientId: { type: String, select: false },
      prodClientSecret: { type: String, select: false },
      isConfigured: { type: Boolean, default: false },
    },

    coraConfig: {
      isSandbox: { type: Boolean, default: false },
      defaultInterest: {
        percentage: { type: Number, default: 0 },
      },
      defaultFine: {
        percentage: { type: Number, default: 0 },
      },
      defaultDiscount: {
        type: Number,
        default: 0,
      },
      sandbox: {
        clientId: { type: String },
        certificateContent: { type: String, select: false },
        privateKeyContent: { type: String, select: false },
      },
      production: {
        clientId: { type: String },
        certificateContent: { type: String, select: false },
        privateKeyContent: { type: String, select: false },
      },
      isConfigured: { type: Boolean, default: false },
    },

    // Emissao de NFS-e das mensalidades. Nesta etapa a emissao e manual
    // (a pedido do responsavel); nada e emitido automaticamente.
    fiscalConfig: {
      environment: {
        type: String,
        enum: ['homologation', 'production'],
        default: 'homologation',
      },
      // simulated: ambiente de testes interno, sem envio a prefeitura.
      // national: Emissor Nacional (Sefin Nacional). municipal: sistema proprio da prefeitura.
      provider: {
        type: String,
        enum: ['simulated', 'national', 'municipal'],
        default: 'simulated',
      },
      issuer: {
        ibgeCityCode: { type: String, trim: true },
        addressComplement: { type: String, trim: true },
      },
      taxation: {
        taxRegime: {
          type: String,
          enum: ['simples_nacional', 'mei', 'lucro_presumido', 'lucro_real', null],
          default: null,
        },
        serviceListItem: { type: String, trim: true }, // LC 116, ex.: 8.01
        nationalTaxCode: { type: String, trim: true },
        municipalTaxCode: { type: String, trim: true },
        nbsCode: { type: String, trim: true },
        cnae: { type: String, trim: true },
        issRate: { type: Number, min: 0, max: 5 }, // percentual
        // Simples Nacional (ME/EPP): aliquota aproximada dos tributos na nota
        // (Lei 12.741/2012). Vai em pTotTribSN; a Receita recusa indTotTrib (E0712).
        simplesTotalPercent: { type: Number, min: 0, max: 100 },
        issWithheld: { type: Boolean, default: false },
      },
      rules: {
        grouping: {
          type: String,
          enum: ['per_invoice', 'per_request'],
          default: 'per_invoice',
        },
        billableCategories: {
          type: [String],
          default: ['tuition', 'enrollment', 'negotiation', 'other'],
        },
        includeLateFees: { type: Boolean, default: true },
        showDiscounts: { type: Boolean, default: true },
      },
      descriptionTemplate: { type: String, trim: true },
      numbering: {
        series: { type: String, trim: true, default: '1' },
        nextNumber: { type: Number, min: 1 },
        // Contador das notas do ambiente de testes interno (provider simulated).
        simulatedLast: { type: Number, default: 0 },
        // Ultimo numero de DPS usado no Emissor Nacional, por ambiente.
        dpsLast: {
          homologation: { type: Number, default: 0 },
          production: { type: Number, default: 0 },
        },
      },
      certificate: {
        // PFX e senha cifrados (AES-256-GCM) com FISCAL_SECRET_KEY.
        encryptedPfx: { type: String, select: false },
        encryptedPassword: { type: String, select: false },
        subject: { type: String },
        taxId: { type: String },
        validFrom: { type: Date },
        validUntil: { type: Date },
        uploadedAt: { type: Date },
        uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      },
      updatedAt: { type: Date },
      updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    },

    whatsapp: {
      status: {
        type: String,
        enum: ['disconnected', 'connecting', 'qr_pending', 'connected', 'error'],
        default: 'disconnected',
        index: true,
      },
      instanceName: {
        type: String,
        index: true,
      },
      qrCode: {
        type: String,
        default: null,
        select: false,
      },
      connectedPhone: {
        type: String,
        default: null,
      },
      profileName: {
        type: String,
        default: null,
      },
      lastSyncAt: {
        type: Date,
        default: null,
      },
      lastConnectedAt: {
        type: Date,
        default: null,
      },
      lastDisconnectedAt: {
        type: Date,
        default: null,
      },
      lastError: {
        type: String,
        default: null,
      },
    },
  },
  {
    timestamps: true,
  }
);

SchoolSchema.set('toJSON', {
  transform: function (doc, ret) {
    if (ret.mercadoPagoConfig) {
      delete ret.mercadoPagoConfig.prodAccessToken;
      delete ret.mercadoPagoConfig.prodClientSecret;
    }

    if (ret.coraConfig) {
      if (ret.coraConfig.sandbox) {
        delete ret.coraConfig.sandbox.certificateContent;
        delete ret.coraConfig.sandbox.privateKeyContent;
      }

      if (ret.coraConfig.production) {
        delete ret.coraConfig.production.certificateContent;
        delete ret.coraConfig.production.privateKeyContent;
      }
    }

    if (ret.whatsapp) {
      delete ret.whatsapp.qrCode;
    }

    if (ret.fiscalConfig?.certificate) {
      delete ret.fiscalConfig.certificate.encryptedPfx;
      delete ret.fiscalConfig.certificate.encryptedPassword;
    }

    return ret;
  },
});

module.exports = mongoose.model('School', SchoolSchema);
