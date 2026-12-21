const crypto = require('crypto');

/**
 * Assinatura XMLDSig "enveloped" exigida pelo Padrao Nacional da NFS-e:
 * RSA-SHA256, digest SHA-256 e C14N exclusiva, sem prefixo de namespace.
 *
 * O elemento assinado chega ja na forma canonica (dpsXml.js monta o XML
 * compacto, com o namespace declarado nele e o escape da C14N), entao o
 * digest e calculado direto sobre o texto. O teste confere esse resultado com
 * uma canonicalizacao independente (lxml) e valida no XSD oficial.
 */

const DSIG_NS = 'http://www.w3.org/2000/09/xmldsig#';
const C14N_EXC = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256';
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';

function signedInfo(id, digest) {
  return `<SignedInfo xmlns="${DSIG_NS}">`
    + `<CanonicalizationMethod Algorithm="${C14N_EXC}"></CanonicalizationMethod>`
    + `<SignatureMethod Algorithm="${RSA_SHA256}"></SignatureMethod>`
    + `<Reference URI="#${id}">`
    + `<Transforms><Transform Algorithm="${ENVELOPED}"></Transform><Transform Algorithm="${C14N_EXC}"></Transform></Transforms>`
    + `<DigestMethod Algorithm="${SHA256}"></DigestMethod>`
    + `<DigestValue>${digest}</DigestValue>`
    + '</Reference></SignedInfo>';
}

/**
 * @param {string} canonicalElement elemento a assinar, na forma canonica
 *   (ex.: '<infDPS xmlns="..." Id="DPS...">...</infDPS>')
 * @param {string} id valor do atributo Id do elemento
 * @param {{ keyPem: string, certificateBase64: string }} certificate
 * @returns {string} o elemento seguido da <Signature>, para ir dentro do envelope
 */
function signElement(canonicalElement, id, certificate) {
  const digest = crypto.createHash('sha256').update(canonicalElement, 'utf8').digest('base64');
  const info = signedInfo(id, digest);
  const signature = crypto.sign('RSA-SHA256', Buffer.from(info, 'utf8'), certificate.keyPem).toString('base64');

  // No documento, o elemento herda o namespace do envelope e o SignedInfo o da Signature.
  const element = canonicalElement.replace(/^(<\w+) xmlns="[^"]*"/, '$1');
  const infoInDocument = info.replace(` xmlns="${DSIG_NS}"`, '');
  return `${element}<Signature xmlns="${DSIG_NS}">${infoInDocument}`
    + `<SignatureValue>${signature}</SignatureValue>`
    + `<KeyInfo><X509Data><X509Certificate>${certificate.certificateBase64}</X509Certificate></X509Data></KeyInfo>`
    + '</Signature>';
}

module.exports = { signElement, signedInfo };
