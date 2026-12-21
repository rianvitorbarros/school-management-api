const forge = require('node-forge');

/**
 * Abre o certificado A1 (.pfx) com node-forge, que aceita os arquivos
 * "legados" (RC2/3DES) que o OpenSSL 3 do Node recusa, e devolve PEMs
 * prontos para a assinatura e para o mTLS com a Sefin Nacional.
 */
function loadA1(pfxBase64, password) {
  let p12;
  try {
    const der = forge.util.decode64(String(pfxBase64 || '').replace(/^data:.*;base64,/, ''));
    p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(der), false, String(password || ''));
  } catch (_) {
    throw new Error('Não foi possível abrir o certificado: senha incorreta ou arquivo .pfx inválido.');
  }
  const bags = (type) => (p12.getBags({ bagType: type })[type] || []);
  const { pkcs8ShroudedKeyBag, keyBag, certBag } = forge.pki.oids;
  const key = [...bags(pkcs8ShroudedKeyBag), ...bags(keyBag)].map((bag) => bag.key).find(Boolean);
  if (!key) throw new Error('O certificado não contém chave privada.');

  const certificates = bags(certBag).map((bag) => bag.cert).filter(Boolean);
  // O certificado do titular e o que corresponde a chave privada.
  const holder = certificates.find((cert) => cert.publicKey?.n?.equals?.(key.n) && cert.publicKey?.e?.equals?.(key.e));
  if (!holder) throw new Error('O certificado não corresponde à chave privada do arquivo.');

  const certificatePem = forge.pki.certificateToPem(holder);
  const commonName = String(holder.subject.getField('CN')?.value || '');
  return {
    keyPem: forge.pki.privateKeyToPem(key),
    certificatePem,
    chainPem: [certificatePem, ...certificates.filter((cert) => cert !== holder).map((cert) => forge.pki.certificateToPem(cert))].join(''),
    certificateBase64: forge.util.encode64(forge.asn1.toDer(forge.pki.certificateToAsn1(holder)).getBytes()),
    subject: commonName,
    // e-CNPJ ICP-Brasil: CN = "RAZAO SOCIAL:CNPJ"
    taxId: /:(\d{14})$/.exec(commonName)?.[1] || null,
    validFrom: holder.validity.notBefore,
    validUntil: holder.validity.notAfter,
  };
}

module.exports = { loadA1 };
