const crypto = require('crypto');

const { ApiError } = require('./apiError');

/**
 * Cifra segredos (certificado digital e senha) antes de gravar no banco.
 * A chave vem de FISCAL_SECRET_KEY (qualquer texto longo; e derivada com SHA-256).
 * Sem a chave, nada e gravado: melhor falhar do que guardar o e-CNPJ em claro.
 */
const VERSION = 'v1';

function getKey() {
  const raw = process.env.FISCAL_SECRET_KEY;
  if (!raw || String(raw).trim().length < 16) {
    throw new ApiError({
      message: 'O servidor ainda nao tem a chave para guardar o certificado com seguranca (FISCAL_SECRET_KEY).',
      code: 'FISCAL_SECRET_KEY_MISSING',
      status: 503,
    });
  }
  return crypto.createHash('sha256').update(String(raw)).digest();
}

function seal(plainText) {
  const key = getKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
}

function open(sealed) {
  if (!sealed) return null;
  const [version, ivB64, tagB64, dataB64] = String(sealed).split(':');
  if (version !== VERSION || !ivB64 || !tagB64 || !dataB64) {
    throw new ApiError({ message: 'Segredo fiscal em formato desconhecido.', code: 'FISCAL_SECRET_INVALID', status: 500 });
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

module.exports = { seal, open };
