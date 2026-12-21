const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const forge = require('node-forge');
const { PDFDocument, PDFName, PDFString, StandardFonts } = require('pdf-lib');

const { loadA1 } = require('../../api/gateways/fiscal/national/certificate');
const { signWithSchoolCertificate, SLOT_URI } = require('../../api/services/schoolPdfSigner.service');

function fakeCertificate() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '0a1b2c';
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const attrs = [{ name: 'commonName', value: 'ESCOLA TESTE LTDA:11222333000181' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], 'senha', { algorithm: '3des' });
  return loadA1(forge.util.encode64(forge.asn1.toDer(p12).getBytes()), 'senha');
}

const certificate = fakeCertificate();

async function declarationPdf({ withSlot = true } = {}) {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  page.drawText('Declaração de matrícula', { x: 50, y: 780, size: 14, font });
  if (withSlot) {
    const link = pdfDoc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [330, 90, 560, 140],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of(SLOT_URI) },
    });
    page.node.set(PDFName.of('Annots'), pdfDoc.context.obj([pdfDoc.context.register(link)]));
  }
  return Buffer.from(await pdfDoc.save());
}

/** Confere a assinatura como um leitor de PDF: ByteRange + PKCS#7 destacado. */
function verifySignature(signed) {
  const raw = signed.toString('latin1');
  const range = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(raw);
  assert.ok(range, 'ByteRange presente');
  const [a, b, c, d] = range.slice(1).map(Number);
  const content = Buffer.concat([signed.subarray(a, a + b), signed.subarray(c, c + d)]);
  const hex = raw.slice(a + b + 1, c - 1).replace(/0+$/, '');
  const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(forge.util.hexToBytes(hex.length % 2 ? `${hex}0` : hex)));
  const signerInfo = p7.rawCapture;
  const attrs = signerInfo.authenticatedAttributes;
  const digestAttr = attrs.find((attr) => forge.asn1.derToOid(attr.value[0].value) === forge.pki.oids.messageDigest);
  const messageDigest = Buffer.from(digestAttr.value[1].value[0].value, 'binary');
  assert.deepEqual(messageDigest, crypto.createHash('sha256').update(content).digest(), 'hash do conteúdo confere');

  const set = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, attrs);
  const signedAttrs = Buffer.from(forge.asn1.toDer(set).getBytes(), 'binary');
  const verifier = crypto.createVerify('sha256');
  verifier.update(signedAttrs);
  assert.ok(
    verifier.verify(certificate.certificatePem, Buffer.from(signerInfo.signature, 'binary')),
    'assinatura RSA confere com o certificado'
  );
}

test('assina com o certificado da escola e desenha o carimbo no quadro reservado', async () => {
  const now = new Date('2026-12-21T18:30:00Z');
  const result = await signWithSchoolCertificate('school-1', await declarationPdf(), {
    certificate,
    now,
    reason: 'Assinatura digital do documento Declaração de matrícula',
  });

  assert.equal(result.certificateSubject, 'ESCOLA TESTE LTDA:11222333000181');
  assert.equal(result.certificateSerialNumber, '0A1B2C');
  verifySignature(result.signedBytes);

  const raw = result.signedBytes.toString('latin1');
  assert.match(raw, /\/FT\s*\/Sig/);
  assert.match(raw, /\/Rect\s*\[\s*332 92 558 138\s*\]/, 'campo de assinatura no quadro (com recuo de 2pt)');
  assert.doesNotMatch(raw, /document-digital-signature-slot/, 'o link do quadro sai do PDF');

  const reopened = await PDFDocument.load(result.signedBytes);
  assert.equal(reopened.getPageCount(), 1);
});

test('sem quadro reservado, carimba no canto inferior direito', async () => {
  const result = await signWithSchoolCertificate('school-1', await declarationPdf({ withSlot: false }), { certificate });
  verifySignature(result.signedBytes);
  assert.match(result.signedBytes.toString('latin1'), /\/Rect\s*\[\s*359 62 571 110\s*\]/);
});

test('recusa o que não é PDF', async () => {
  await assert.rejects(
    signWithSchoolCertificate('school-1', Buffer.from('nao e pdf'), { certificate }),
    (error) => error.code === 'INVALID_PDF'
  );
});
