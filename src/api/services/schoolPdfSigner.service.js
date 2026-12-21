const forge = require('node-forge');
const { PDFDocument, PDFName, PDFArray, PDFDict, PDFRef, PDFString, PDFHexString, StandardFonts, rgb } = require('pdf-lib');
const { pdflibAddPlaceholder } = require('@signpdf/placeholder-pdf-lib');
const { SignPdf } = require('@signpdf/signpdf');
const { Signer, SUBFILTER_ADOBE_PKCS7_DETACHED } = require('@signpdf/utils');

const School = require('../models/school.model');
const secretBox = require('../utils/secretBox.util');
const { loadA1 } = require('../gateways/fiscal/national/certificate');

/**
 * Assina PDFs oficiais (declarações, históricos...) com o certificado A1 da
 * escola guardado no servidor, o mesmo usado na nota fiscal. É o caminho da
 * versão web e de qualquer estação sem o assinador do Windows.
 *
 * O carimbo segue o do assinador do desktop: ocupa o quadro reservado pelo
 * gerador do PDF (link "academyhub://document-digital-signature-slot") e traz
 * título, assinante e certificado com a data e a hora.
 */

const SLOT_URI = 'academyhub://document-digital-signature-slot';
const SLOT_INSET = 2;
const FALLBACK = { width: 212, height: 48, marginRight: 24, marginBottom: 62 };
const SIGNATURE_CREATOR = 'AcademyHub - assinatura com certificado da escola';
const TIME_ZONE = 'America/Belem';

function signerError(message, code, status = 422) {
  return Object.assign(new Error(message), { code, status, statusCode: status });
}

/** Assinante PKCS#7 destacado (adbe.pkcs7.detached) com a cadeia do .pfx. */
class SchoolCertificateSigner extends Signer {
  constructor(certificate) {
    super();
    this.key = forge.pki.privateKeyFromPem(certificate.keyPem);
    this.holder = forge.pki.certificateFromPem(certificate.certificatePem);
    const chain = splitPem(certificate.chainPem).map((pem) => forge.pki.certificateFromPem(pem));
    this.chain = chain.length ? chain : [this.holder];
  }

  async sign(pdfBuffer, signingTime = undefined) {
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(pdfBuffer.toString('binary'));
    for (const cert of this.chain) p7.addCertificate(cert);
    p7.addSigner({
      key: this.key,
      certificate: this.holder,
      digestAlgorithm: forge.pki.oids.sha256,
      authenticatedAttributes: [
        { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
        { type: forge.pki.oids.signingTime, value: signingTime || new Date() },
        { type: forge.pki.oids.messageDigest },
      ],
    });
    p7.sign({ detached: true });
    return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
  }
}

function splitPem(pem) {
  return String(pem || '').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
}

async function loadSchoolCertificate(schoolId) {
  const stored = await School.findById(schoolId)
    .select('name legalName +fiscalConfig.certificate.encryptedPfx +fiscalConfig.certificate.encryptedPassword')
    .lean();
  const sealed = stored?.fiscalConfig?.certificate;
  if (!sealed?.encryptedPfx || !sealed?.encryptedPassword) {
    throw signerError(
      'A escola ainda não enviou o certificado digital. Envie o .pfx em Configurações > Nota fiscal para assinar pela web.',
      'SCHOOL_CERTIFICATE_MISSING'
    );
  }
  const certificate = loadA1(secretBox.open(sealed.encryptedPfx), secretBox.open(sealed.encryptedPassword));
  if (certificate.validUntil <= new Date()) {
    throw signerError('O certificado digital da escola está vencido. Envie um certificado válido.', 'SCHOOL_CERTIFICATE_EXPIRED');
  }
  return { certificate, school: stored };
}

function annotationUri(annotation) {
  const action = annotation.lookupMaybe(PDFName.of('A'), PDFDict);
  const uri = action?.lookup(PDFName.of('URI'));
  if (uri instanceof PDFString || uri instanceof PDFHexString) return uri.decodeText();
  return null;
}

/** Procura o quadro de assinatura, da última página para a primeira. */
function findSignatureSlot(pdfDoc) {
  const pages = pdfDoc.getPages();
  for (let index = pages.length - 1; index >= 0; index -= 1) {
    const page = pages[index];
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i -= 1) {
      const ref = annots.get(i);
      const annotation = pdfDoc.context.lookupMaybe(ref, PDFDict);
      if (!annotation || annotationUri(annotation) !== SLOT_URI) continue;
      const rect = annotation.lookupMaybe(PDFName.of('Rect'), PDFArray);
      if (!rect || rect.size() < 4) continue;
      const [x1, y1, x2, y2] = [0, 1, 2, 3].map((n) => rect.lookup(n).asNumber());
      const left = Math.min(x1, x2) + SLOT_INSET;
      const bottom = Math.min(y1, y2) + SLOT_INSET;
      const right = Math.max(x1, x2) - SLOT_INSET;
      const top = Math.max(y1, y2) - SLOT_INSET;
      if (right - left < 120 || top - bottom < 24) continue;
      // O link do quadro só serve para achar o lugar; ele sai do PDF assinado.
      annots.remove(i);
      if (ref instanceof PDFRef) pdfDoc.context.delete(ref);
      return { page, rect: [left, bottom, right, top] };
    }
  }
  const page = pages[pages.length - 1];
  const { width } = page.getSize();
  const right = width - FALLBACK.marginRight;
  return {
    page,
    rect: [right - FALLBACK.width, FALLBACK.marginBottom, right, FALLBACK.marginBottom + FALLBACK.height],
  };
}

function formatStamp(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', {
    timeZone: TIME_ZONE, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

/** Fontes padrão do PDF só aceitam WinAnsi: troca o que não couber. */
function winAnsi(text) {
  return String(text || '')
    .replace(/[º°]/g, 'º')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '');
}

function fitText(font, text, maxWidth, size, minSize) {
  let current = size;
  while (current > minSize && font.widthOfTextAtSize(text, current) > maxWidth) current -= 0.2;
  if (font.widthOfTextAtSize(text, current) <= maxWidth) return { text, size: current };
  let cut = text;
  while (cut.length > 4 && font.widthOfTextAtSize(`${cut}...`, current) > maxWidth) cut = cut.slice(0, -1);
  return { text: `${cut.trimEnd()}...`, size: current };
}

async function drawStamp(pdfDoc, page, rect, lines) {
  const [left, bottom, right, top] = rect;
  const width = right - left;
  const height = top - bottom;
  const compact = height <= 30;
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const accent = compact ? 2 : 2.4;
  const padX = compact ? 6.8 : 8;
  const titleSize = compact ? 6.6 : 7.6;
  const bodySize = compact ? 5.9 : 6.8;

  page.drawRectangle({ x: left, y: bottom, width, height, color: rgb(1, 1, 1) });
  page.drawRectangle({
    x: left + 0.4, y: bottom + 0.4, width: width - 0.8, height: height - 0.8,
    borderColor: rgb(203 / 255, 213 / 255, 225 / 255), borderWidth: 0.8,
  });
  page.drawRectangle({ x: left, y: bottom, width: accent, height, color: rgb(30 / 255, 64 / 255, 175 / 255) });

  const textWidth = width - padX * 2 - accent;
  const rows = [
    { font: bold, size: titleSize, color: rgb(27 / 255, 38 / 255, 59 / 255), text: lines[0] },
    ...lines.slice(1).map((text) => ({ font: regular, size: bodySize, color: rgb(71 / 255, 85 / 255, 105 / 255), text })),
  ].map((row) => ({ ...row, ...fitText(row.font, winAnsi(row.text), textWidth, row.size, row.size - 1.4) }));
  const gap = compact ? 0.7 : 1.6;
  const blockHeight = rows.reduce((sum, row) => sum + row.size, 0) + gap * (rows.length - 1);
  let y = bottom + (height + blockHeight) / 2;
  for (const row of rows) {
    y -= row.size;
    page.drawText(row.text, { x: left + accent + padX, y: y + row.size * 0.18, size: row.size, font: row.font, color: row.color });
    y -= gap;
  }
}

function displayName(certificate, school) {
  const fromCertificate = String(certificate.subject || '').split(':')[0].trim();
  return String(school?.name || '').trim() || fromCertificate || 'Instituição de ensino';
}

/**
 * Assina [pdfBuffer] com o certificado da escola. Devolve o PDF assinado e os
 * dados do certificado para o registro do documento.
 */
async function signWithSchoolCertificate(schoolId, pdfBuffer, { reason, now = new Date(), certificate: injected } = {}) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw signerError('Envie o PDF do documento para assinar.', 'INVALID_PDF', 400);
  }
  const { certificate, school } = injected ? { certificate: injected, school: null } : await loadSchoolCertificate(schoolId);
  const signer = new SchoolCertificateSigner(certificate);

  let pdfDoc;
  try {
    pdfDoc = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  } catch (_) {
    throw signerError('O PDF enviado não pôde ser lido para assinatura.', 'INVALID_PDF', 400);
  }
  if (pdfDoc.isEncrypted) throw signerError('O PDF está protegido por senha e não pode ser assinado.', 'INVALID_PDF', 400);

  const holder = forge.pki.certificateFromPem(certificate.certificatePem);
  const serial = String(holder.serialNumber || '').toUpperCase();
  const signerName = displayName(certificate, school);
  const { page, rect } = findSignatureSlot(pdfDoc);
  await drawStamp(pdfDoc, page, rect, [
    'Documento assinado digitalmente',
    `Assinante: ${signerName}`,
    `Certificado: ${serial || certificate.subject} | ${formatStamp(now)}`,
  ]);

  const chainBytes = signer.chain.reduce(
    (sum, cert) => sum + forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).length(), 0
  );
  pdflibAddPlaceholder({
    pdfDoc,
    pdfPage: page,
    reason: winAnsi(reason || 'Assinatura digital de documento oficial'),
    contactInfo: '',
    name: winAnsi(String(certificate.subject || signerName)),
    location: 'AcademyHub',
    signingTime: now,
    signatureLength: Math.max(16384, chainBytes + 8192),
    subFilter: SUBFILTER_ADOBE_PKCS7_DETACHED,
    widgetRect: rect,
    appName: SIGNATURE_CREATOR,
  });
  const withPlaceholder = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
  const signed = await new SignPdf().sign(withPlaceholder, signer, now);

  return {
    signedBytes: signed,
    certificateSubject: certificate.subject,
    certificateSerialNumber: serial,
    certificateTaxId: certificate.taxId || null,
    certificateValidUntil: certificate.validUntil,
  };
}

module.exports = { signWithSchoolCertificate, loadSchoolCertificate, SLOT_URI };
