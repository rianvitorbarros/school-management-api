const test = require('node:test');
const assert = require('node:assert/strict');
const forge = require('node-forge');
const mongoose = require('mongoose');

const School = require('../../api/models/school.model');
const service = require('../../api/services/fiscalConfig.service');
const secretBox = require('../../api/utils/secretBox.util');

const CNPJ = '11222333000181';

function makePfx({ cn = `ESCOLA TESTE LTDA:${CNPJ}`, password = 'senha-teste', days = 365 } = {}) {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + days * 86400000);
  const attrs = [{ name: 'commonName', value: cn }, { name: 'countryName', value: 'BR' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: '3des' });
  return forge.util.encode64(forge.asn1.toDer(p12).getBytes());
}

function chain(value) {
  const proxy = new Proxy(function noop() {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve, reject) => Promise.resolve(value).then(resolve, reject);
      return () => proxy;
    },
  });
  return proxy;
}

test('segredos sao cifrados e so abrem com a mesma chave', () => {
  const previous = process.env.FISCAL_SECRET_KEY;
  try {
    delete process.env.FISCAL_SECRET_KEY;
    assert.throws(() => secretBox.seal('x'), (error) => error.code === 'FISCAL_SECRET_KEY_MISSING');
    process.env.FISCAL_SECRET_KEY = 'uma-chave-longa-de-teste-123';
    const sealed = secretBox.seal('senha do certificado');
    assert.doesNotMatch(sealed, /senha/);
    assert.equal(secretBox.open(sealed), 'senha do certificado');
    process.env.FISCAL_SECRET_KEY = 'outra-chave-longa-de-teste-456';
    assert.throws(() => secretBox.open(sealed));
  } finally {
    if (previous === undefined) delete process.env.FISCAL_SECRET_KEY; else process.env.FISCAL_SECRET_KEY = previous;
  }
});

test('atualizacao parcial valida os campos', () => {
  const set = service.buildUpdate({
    issuer: { ibgeCityCode: '1505536' },
    taxation: { taxRegime: 'simples_nacional', issRate: '2', serviceListItem: '8.01' },
    rules: { billableCategories: ['tuition', 'tuition', 'enrollment'], includeLateFees: false },
    numbering: { nextNumber: 129 },
  });
  assert.equal(set['fiscalConfig.issuer.ibgeCityCode'], '1505536');
  assert.equal(set['fiscalConfig.taxation.issRate'], 2);
  assert.deepEqual(set['fiscalConfig.rules.billableCategories'], ['tuition', 'enrollment']);
  assert.equal(set['fiscalConfig.rules.includeLateFees'], false);
  assert.equal(set['fiscalConfig.numbering.nextNumber'], 129);
  assert.equal('fiscalConfig.environment' in set, false);

  assert.throws(() => service.buildUpdate({ issuer: { ibgeCityCode: '15055' } }), /7 digitos/);
  assert.throws(() => service.buildUpdate({ taxation: { issRate: 6 } }), /entre 0 e 5/);
  assert.throws(() => service.buildUpdate({ rules: { billableCategories: ['pizza'] } }), /invalidas/);
  assert.throws(() => service.buildUpdate({ environment: 'qa' }), /Ambiente invalido/);
});

test('producao so liga com a configuracao completa', async () => {
  const original = School.findById;
  School.findById = () => chain({ _id: new mongoose.Types.ObjectId(), legalName: 'Escola', cnpj: CNPJ, fiscalConfig: {} });
  try {
    await assert.rejects(
      service.updateConfig('x', { environment: 'production' }, 'actor'),
      (error) => error.code === 'FISCAL_NOT_READY_FOR_PRODUCTION' && error.blockingReasons.length > 0
    );
  } finally {
    School.findById = original;
  }
});

test('certificado: le CNPJ e validade, recusa senha errada e CNPJ diferente', async () => {
  const pfx = makePfx();
  const info = service.inspectPfx(pfx, 'senha-teste');
  assert.equal(info.taxId, CNPJ);
  assert.ok(info.validUntil > new Date());
  assert.throws(() => service.inspectPfx(pfx, 'errada'), (error) => error.code === 'FISCAL_CERTIFICATE_UNREADABLE');

  const previous = process.env.FISCAL_SECRET_KEY;
  process.env.FISCAL_SECRET_KEY = 'uma-chave-longa-de-teste-123';
  const originals = { findById: School.findById, update: School.findByIdAndUpdate };
  let savedSet = null;
  School.findById = () => chain({ _id: 'school', legalName: 'Escola', cnpj: '11.222.333/0001-81' });
  School.findByIdAndUpdate = (_id, update) => { savedSet = update.$set; return chain({ _id: 'school', legalName: 'Escola', cnpj: CNPJ, fiscalConfig: { certificate: { validUntil: info.validUntil, taxId: CNPJ, subject: info.subject } } }); };
  try {
    const result = await service.uploadCertificate('school', { pfxBase64: pfx, password: 'senha-teste' }, 'actor');
    assert.equal(result.certificate.matchesSchoolCnpj, true);
    assert.equal(JSON.stringify(result).includes('encrypted'), false);
    assert.equal(secretBox.open(savedSet['fiscalConfig.certificate.encryptedPassword']), 'senha-teste');
    assert.equal(secretBox.open(savedSet['fiscalConfig.certificate.encryptedPfx']), pfx);

    await assert.rejects(
      service.uploadCertificate('school', { pfxBase64: makePfx({ cn: 'OUTRA EMPRESA:99999999000191' }), password: 'senha-teste' }, 'actor'),
      (error) => error.code === 'FISCAL_CERTIFICATE_CNPJ_MISMATCH'
    );
  } finally {
    School.findById = originals.findById;
    School.findByIdAndUpdate = originals.update;
    if (previous === undefined) delete process.env.FISCAL_SECRET_KEY; else process.env.FISCAL_SECRET_KEY = previous;
  }
});

test('JSON da escola nunca expoe o certificado cifrado', () => {
  const school = new School({
    name: 'Escola',
    fiscalConfig: { certificate: { encryptedPfx: 'v1:a:b:c', encryptedPassword: 'v1:a:b:c', subject: 'X' } },
  });
  const json = school.toJSON();
  assert.equal(json.fiscalConfig.certificate.subject, 'X');
  assert.equal(json.fiscalConfig.certificate.encryptedPfx, undefined);
  assert.equal(json.fiscalConfig.certificate.encryptedPassword, undefined);
  assert.equal(json.fiscalConfig.environment, 'homologation');
  assert.equal(json.fiscalConfig.provider, 'simulated');
});
