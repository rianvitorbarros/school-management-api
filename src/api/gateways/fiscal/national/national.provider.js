const School = require('../../../models/school.model');
const secretBox = require('../../../utils/secretBox.util');
const { loadA1 } = require('./certificate');
const { signElement } = require('./signer');
const xml = require('./dpsXml');
const { SefinClient } = require('./sefinClient');
const { cityCodeOf, schoolCityCode } = require('./ibge');

const APP_VERSION = 'AcademyHub 1.0';
const digits = (value) => String(value || '').replace(/\D/g, '');

/** Regime tributario da configuracao -> grupo regTrib da DPS. */
function regimeOf(taxRegime) {
  if (taxRegime === 'mei') return { opSimpNac: 2, regEspTrib: 0 };
  if (taxRegime === 'simples_nacional') return { opSimpNac: 3, regApTribSN: 1, regEspTrib: 0 };
  return { opSimpNac: 1, regEspTrib: 0 };
}

/** Hoje (AAAA-MM-DD) no horario de Brasilia. */
const todayBrasilia = (now = new Date()) => xml.brasiliaDateTime(now).slice(0, 10);

/**
 * Data de competencia: primeiro dia do mes da cobranca. Nunca depois da
 * emissao (a Receita recusa com E0015), entao mensalidade adiantada usa hoje.
 */
function competenceDate(competence, now = new Date()) {
  const today = todayBrasilia(now);
  const candidate = /^\d{4}-\d{2}$/.test(String(competence)) ? `${competence}-01` : today;
  return candidate > today ? today : candidate;
}

/**
 * Emissor Nacional da NFS-e (Sefin Nacional). Monta a DPS, assina com o
 * certificado A1 guardado (cifrado) no cadastro da escola e envia por mTLS.
 *
 * Mesmo contrato do emissor de testes (ver fiscalProvider.factory.js), com
 * duas diferencas: grava o Id da DPS antes de enviar (onPrepared) e, se a
 * resposta se perder, recupera a nota pelo Id em vez de emitir de novo.
 */
class NationalFiscalProvider {
  constructor(school, options = {}) {
    this.school = school;
    this.name = 'national';
    this.environment = school?.fiscalConfig?.environment === 'production' ? 'production' : 'homologation';
    this.tpAmb = this.environment === 'production' ? 1 : 2;
    this.layout = xml.layoutFor(this.environment, options.env);
    this.options = options; // { request, now } para testes
  }

  async loadCertificate() {
    if (this.options.certificate) return this.options.certificate;
    const stored = await School.findById(this.school._id)
      .select('+fiscalConfig.certificate.encryptedPfx +fiscalConfig.certificate.encryptedPassword')
      .lean();
    const sealed = stored?.fiscalConfig?.certificate;
    if (!sealed?.encryptedPfx || !sealed?.encryptedPassword) {
      throw Object.assign(new Error('A escola ainda não enviou o certificado digital (.pfx).'), { code: 'FISCAL_CERTIFICATE_MISSING' });
    }
    const certificate = loadA1(secretBox.open(sealed.encryptedPfx), secretBox.open(sealed.encryptedPassword));
    if (certificate.validUntil <= new Date()) {
      throw Object.assign(new Error('O certificado digital da escola está vencido.'), { code: 'FISCAL_CERTIFICATE_EXPIRED' });
    }
    return certificate;
  }

  client(certificate, environment = this.environment) {
    return new SefinClient(certificate, environment, {
      request: this.options.request,
      layout: xml.layoutFor(environment, this.options.env),
    });
  }

  now() {
    return this.options.now ? this.options.now() : new Date();
  }

  /** Proximo numero de DPS (contador atomico por ambiente, a partir do "proximo numero" configurado). */
  async nextDpsNumber() {
    const path = `fiscalConfig.numbering.dpsLast.${this.environment}`;
    const start = Number(this.school.fiscalConfig?.numbering?.nextNumber) || 1;
    await School.updateOne({ _id: this.school._id }, { $max: { [path]: start - 1 } });
    const updated = await School.findByIdAndUpdate(this.school._id, { $inc: { [path]: 1 } }, { new: true, projection: { [path]: 1 } }).lean();
    return updated.fiscalConfig.numbering.dpsLast[this.environment];
  }

  /** Dados da DPS a partir do que o servico de notas manda. */
  buildDps(payload, number) {
    const school = this.school;
    const fiscal = school.fiscalConfig || {};
    const cityCode = schoolCityCode(school);
    // Aceita subdocumento do Mongoose: espalhar um ({ ...sub }) perde CEP, rua e bairro.
    const rawAddress = payload.taker?.address || {};
    const takerAddress = typeof rawAddress.toObject === 'function' ? rawAddress.toObject() : rawAddress;
    const takerCity = takerAddress.ibgeCityCode || cityCodeOf(takerAddress.city, takerAddress.state);
    const regime = regimeOf(fiscal.taxation?.taxRegime);
    const issRate = Number(fiscal.taxation?.issRate);

    return {
      environment: this.tpAmb,
      layout: this.layout,
      issuedAt: new Date(this.now().getTime() - 60 * 1000), // margem: a Receita recusa horario no futuro (E0008)
      appVersion: APP_VERSION,
      series: Number(payload.series || fiscal.numbering?.series || 1),
      number,
      competenceDate: competenceDate(payload.competence, this.now()),
      issuer: {
        document: school.cnpj,
        cityCode,
        municipalRegistration: digits(school.municipalRegistration) || undefined,
        regime,
      },
      taker: payload.taker && {
        document: payload.taker.cpf,
        name: payload.taker.name,
        // Endereco so vai quando o municipio e identificado (o grupo exige o codigo IBGE).
        address: takerCity && takerAddress.street && takerAddress.neighborhood && digits(takerAddress.zipCode).length === 8
          ? { ...takerAddress, cityCode: takerCity }
          : undefined,
        phone: payload.taker.phone,
        email: payload.taker.email || undefined,
      },
      service: {
        placeCityCode: cityCode,
        nationalTaxCode: digits(fiscal.taxation?.nationalTaxCode),
        municipalTaxCode: digits(fiscal.taxation?.municipalTaxCode) || undefined,
        nbsCode: digits(fiscal.taxation?.nbsCode) || undefined,
        description: payload.description,
      },
      values: {
        amountCents: payload.amountCents,
        issTaxation: 1,
        issRetention: fiscal.taxation?.issWithheld ? 2 : 1,
        // No Simples a aliquota vem da parametrizacao do municipio; fora dele, a configurada.
        issRate: regime.opSimpNac === 1 && Number.isFinite(issRate) && issRate > 0 ? issRate.toFixed(2) : undefined,
        pisCofins: regime.opSimpNac !== 1 ? { cst: '99', retention: 0 } : undefined,
        // ME/EPP: aliquota aproximada no Simples (pTotTribSN); indTotTrib e recusado (E0712).
        simplesTotalPercent: regime.opSimpNac === 3 && Number(fiscal.taxation?.simplesTotalPercent) > 0
          ? Number(fiscal.taxation.simplesTotalPercent).toFixed(2)
          : undefined,
      },
    };
  }

  /** Proximo numero de DPS sem reservar (para a previa). */
  peekDpsNumber() {
    const numbering = this.school.fiscalConfig?.numbering || {};
    const last = Number(numbering.dpsLast?.[this.environment]) || 0;
    return Math.max(last + 1, Number(numbering.nextNumber) || 1);
  }

  /**
   * XML no formato da NFS-e (infNFSe com a DPS dentro), sem assinatura e sem
   * numero da Receita, so para desenhar a previa. Nada e enviado.
   */
  previewXml(payload) {
    const school = this.school;
    const dps = this.buildDps(payload, this.peekDpsNumber());
    const { infDps } = xml.buildInfDps(dps);
    const tag = (name, value) => (value === undefined || value === null || value === '' ? '' : `<${name}>${xml.escapeText(value)}</${name}>`);
    const address = school.address || {};
    const amount = xml.formatAmount(payload.amountCents);
    const rate = Number(dps.values.issRate);
    const iss = Number.isFinite(rate) && rate > 0 ? ((payload.amountCents * rate) / 10000).toFixed(2) : undefined;
    return `<NFSe xmlns="${xml.NAMESPACE}" versao="${this.layout}"><infNFSe Id="NFSPREVIA">`
      + `<nNFSe></nNFSe>`
      + `<emit>${tag('CNPJ', digits(school.cnpj))}${tag('IM', dps.issuer.municipalRegistration)}${tag('xNome', school.legalName || school.name)}`
      + `<enderNac>${tag('xLgr', address.street)}${tag('nro', address.number)}${tag('xBairro', address.neighborhood)}${tag('cMun', dps.issuer.cityCode)}${tag('UF', address.state)}${tag('CEP', digits(address.zipCode))}</enderNac>`
      + `${tag('fone', digits(school.contactPhone))}${tag('email', school.contactEmail)}</emit>`
      + `<valores>${iss ? `${tag('vBC', amount)}${tag('pAliqAplic', rate.toFixed(2))}${tag('vISSQN', iss)}` : ''}${tag('vLiq', amount)}</valores>`
      + `<DPS>${infDps}</DPS></infNFSe></NFSe>`;
  }

  /** Monta e assina a DPS. Nao envia nada. */
  signDps(dps, certificate) {
    const { id, infDps } = xml.buildInfDps(dps);
    return { id, xml: xml.wrapDps(signElement(infDps, id, certificate), dps.layout || this.layout) };
  }

  static readIssued(accessKey, nfseXml) {
    return {
      status: 'issued',
      externalId: accessKey,
      accessKey,
      number: xml.readTag(nfseXml, 'nNFSe') || accessKey,
      verificationCode: accessKey,
      issuedAt: new Date(xml.readTag(nfseXml, 'dhProc') || Date.now()),
      xml: nfseXml,
    };
  }

  /**
   * @param payload dados da nota (servico de notas)
   * @param hooks.previousDpsId Id de uma DPS ja enviada sem resposta (reaproveita)
   * @param hooks.onPrepared(dpsId) grava o Id antes do envio
   */
  async issue(payload, hooks = {}) {
    const certificate = await this.loadCertificate();
    if (certificate.taxId && digits(certificate.taxId) !== digits(this.school.cnpj)) {
      return { status: 'rejected', rejection: { code: 'FISCAL_CERTIFICATE_CNPJ_MISMATCH', message: 'O certificado é de outro CNPJ.' } };
    }
    const client = this.client(certificate);
    try {
      // Envio anterior sem resposta: se a DPS ja virou nota, so recupera.
      if (hooks.previousDpsId) {
        const key = await client.accessKeyByDps(hooks.previousDpsId);
        if (key) {
          const found = await client.getNfse(key);
          return { ...NationalFiscalProvider.readIssued(found.accessKey, found.xml), dpsId: hooks.previousDpsId };
        }
      }

      const dps = this.buildDps(payload, await this.nextDpsNumber());
      const signed = this.signDps(dps, certificate);
      if (hooks.onPrepared) await hooks.onPrepared(signed.id);

      let result;
      try {
        result = await client.issue(signed.xml);
      } catch (error) {
        // Sem resposta: a nota pode ter sido gerada. Fica "processando" e o reenvio confere pelo Id.
        return {
          status: 'processing',
          dpsId: signed.id,
          rejection: { code: error.code || 'FISCAL_NO_RESPONSE', message: error.message || 'A Receita não respondeu.' },
        };
      }
      if (!result.ok) {
        const first = result.errors[0] || {};
        const message = result.errors.map((item) => [item.code, item.message].filter(Boolean).join(': ')).join(' | ')
          || `A Receita recusou a nota (HTTP ${result.status}).`;
        return { status: 'rejected', dpsId: signed.id, rejection: { code: first.code || `HTTP_${result.status}`, message } };
      }
      return { ...NationalFiscalProvider.readIssued(result.accessKey, result.xml), dpsId: signed.id };
    } finally {
      client.close();
    }
  }

  /** Evento de cancelamento (101101). Idempotente: se ja houver, devolve o existente. */
  async cancel(document, reason, { reasonCode = 9 } = {}) {
    const accessKey = document.accessKey || document.externalId;
    if (!xml.ACCESS_KEY.test(String(accessKey || ''))) {
      return { status: 'rejected', rejection: { code: 'FISCAL_ACCESS_KEY_MISSING', message: 'Nota sem chave de acesso do Emissor Nacional.' } };
    }
    const certificate = await this.loadCertificate();
    const client = this.client(certificate);
    try {
      const existing = await client.getEvent(accessKey, xml.EVENT_CODES.cancellation);
      if (existing) return { status: 'canceled', canceledAt: new Date(xml.readTag(existing, 'dhProc') || Date.now()), xml: existing };

      const { id, inf } = xml.buildInfCancellation({
        environment: this.tpAmb,
        accessKey,
        authorDocument: this.school.cnpj,
        reasonCode,
        reason,
        at: new Date(this.now().getTime() - 60 * 1000),
        appVersion: APP_VERSION,
      });
      const signed = xml.wrapCancellation(signElement(inf, id, certificate), this.layout);
      const result = await client.registerEvent(accessKey, signed);
      if (!result.ok) {
        const message = result.errors.map((item) => [item.code, item.message].filter(Boolean).join(': ')).join(' | ')
          || `A Receita recusou o cancelamento (HTTP ${result.status}).`;
        return { status: 'rejected', rejection: { code: result.errors[0]?.code || `HTTP_${result.status}`, message } };
      }
      return { status: 'canceled', canceledAt: new Date(xml.readTag(result.xml, 'dhProc') || Date.now()), xml: result.xml };
    } finally {
      client.close();
    }
  }

  /**
   * Teste de conexao (somente leitura): abre o certificado, fala com o ADN por
   * mTLS e pergunta se o municipio aceita emissao neste ambiente.
   */
  /**
   * Notas ja emitidas pela escola em um ambiente (por padrao, producao),
   * lidas do ADN com o certificado. Somente leitura: serve para alinhar a
   * numeracao antes da primeira emissao pelo AcademyHub.
   */
  async issuedHistory({ environment = 'production', maxBatches = 40 } = {}) {
    const certificate = await this.loadCertificate();
    const client = this.client(certificate, environment);
    const cnpj = digits(this.school.cnpj);
    const notes = [];
    const canceled = new Set();
    let cursor = 0;
    let complete = false;
    try {
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const docs = await client.distribution(cnpj, cursor);
        const fresh = docs.filter((doc) => doc.nsu > cursor || batch === 0);
        if (!fresh.length) { complete = true; break; }
        fresh.forEach((doc) => {
          if (!doc.xml) return;
          if (/<(?:\w+:)?infNFSe[\s>]/.test(doc.xml)) {
            const emit = (/<(?:\w+:)?emit>([\s\S]*?)<\/(?:\w+:)?emit>/.exec(doc.xml) || [])[1] || '';
            if (digits(xml.readTag(emit, 'CNPJ')) !== cnpj) return; // nota recebida (escola como tomadora)
            notes.push({
              number: Number(xml.readTag(doc.xml, 'nNFSe')) || null,
              accessKey: doc.accessKey || null,
              series: xml.readTag(doc.xml, 'serie') || null,
              dpsNumber: Number(xml.readTag(doc.xml, 'nDPS')) || null,
              issuedAt: xml.readTag(doc.xml, 'dhProc') || xml.readTag(doc.xml, 'dhEmi') || null,
              value: Number(xml.readTag(doc.xml, 'vServ')) || null,
            });
          } else if (/e101101|<(?:\w+:)?tpEvento>101101/.test(doc.xml) && doc.accessKey) {
            canceled.add(doc.accessKey);
          }
        });
        const next = Math.max(...fresh.map((doc) => doc.nsu));
        if (!(next > cursor)) { complete = true; break; }
        cursor = next;
      }
    } finally {
      client.close();
    }

    notes.sort((a, b) => (a.number || 0) - (b.number || 0));
    const last = notes[notes.length - 1] || null;
    const seriesMap = new Map();
    notes.forEach((note) => {
      const key = String(note.series || '');
      const current = seriesMap.get(key) || { series: key, count: 0, lastDpsNumber: 0 };
      current.count += 1;
      current.lastDpsNumber = Math.max(current.lastDpsNumber, note.dpsNumber || 0);
      seriesMap.set(key, current);
    });
    const ourSeries = String(Number(this.school.fiscalConfig?.numbering?.series) || 1);
    const usedInOurSeries = [...seriesMap.values()].find((item) => String(Number(item.series)) === ourSeries);
    const suggestedNextNumber = Math.max((last?.number || 0) + 1, (usedInOurSeries?.lastDpsNumber || 0) + 1);

    return {
      environment,
      complete,
      total: notes.length,
      canceledCount: notes.filter((note) => canceled.has(note.accessKey)).length,
      last: last && { ...last, canceled: canceled.has(last.accessKey) },
      series: [...seriesMap.values()],
      ourSeries,
      ourSeriesUsed: Boolean(usedInOurSeries),
      suggestedNextNumber,
    };
  }

  async checkConnection() {
    const certificate = await this.loadCertificate();
    const client = this.client(certificate);
    try {
      const cityCode = schoolCityCode(this.school);
      const agreement = cityCode ? await client.cityAgreement(cityCode) : null;
      return {
        environment: this.environment,
        certificate: { subject: certificate.subject, taxId: certificate.taxId, validUntil: certificate.validUntil },
        cityCode: cityCode || null,
        cityAgreement: agreement,
      };
    } finally {
      client.close();
    }
  }
}

module.exports = { NationalFiscalProvider, cityCodeOf, regimeOf, competenceDate };
