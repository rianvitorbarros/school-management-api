const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');
const forge = require('node-forge');

const School = require('../../api/models/school.model');
const { loadA1 } = require('../../api/gateways/fiscal/national/certificate');
const { signElement } = require('../../api/gateways/fiscal/national/signer');
const dpsXml = require('../../api/gateways/fiscal/national/dpsXml');
const danfse = require('../../api/gateways/fiscal/national/danfse');
const {
  NationalFiscalProvider, cityCodeOf, competenceDate,
} = require('../../api/gateways/fiscal/national/national.provider');

const SCHEMA_ROOT = path.join(__dirname, '..', '..', '..', 'assets', 'nfse-nacional');
const SCHEMA_DIRS = { '1.01': path.join(SCHEMA_ROOT, 'schemas'), '1.02': path.join(SCHEMA_ROOT, 'schemas-1.02') };
const CNPJ = '11222333000181';

// e-CNPJ de mentira (autoassinado), no formato ICP: CN = "RAZAO:CNPJ".
function fakeCertificate() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const attrs = [{ name: 'commonName', value: `ESCOLA TESTE LTDA:${CNPJ}` }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], 'senha-teste', { algorithm: '3des' });
  return forge.util.encode64(forge.asn1.toDer(p12).getBytes());
}

const pfxBase64 = fakeCertificate();
const certificate = loadA1(pfxBase64, 'senha-teste');

const school = {
  _id: '692f112794dc86da887afbeb',
  cnpj: CNPJ,
  municipalRegistration: '12345',
  fiscalConfig: {
    environment: 'homologation',
    provider: 'national',
    issuer: { ibgeCityCode: '1505536' },
    taxation: { taxRegime: 'simples_nacional', nationalTaxCode: '080101', nbsCode: '122012000', issRate: 2, simplesTotalPercent: 6 },
    numbering: { series: '1', nextNumber: 10 },
  },
};

const payload = {
  series: '1',
  competence: '2026-11',
  taker: {
    name: 'Maria & Oliveira <Mãe>',
    cpf: '529.982.247-25',
    email: 'maria@example.com',
    phone: '(94) 99999-0000',
    address: { street: 'Rua A', number: '10', neighborhood: 'Centro', city: 'Parauapebas', state: 'PA', zipCode: '68515-000' },
  },
  description: 'Prestação de serviços educacionais referente à mensalidade de novembro/2026 do(a) aluno(a) João, "5º ano".\nAno letivo 2026.',
  amountCents: 85000,
};

const provider = (request, extra = {}) => new NationalFiscalProvider(
  { ...school, ...extra },
  { request, certificate, now: () => new Date('2026-12-21T15:00:00Z') },
);

function stubNumbering(t) {
  let last = 0;
  t.mock.method(School, 'updateOne', async (filter, update) => {
    last = Math.max(last, Object.values(update.$max)[0]);
    return {};
  });
  t.mock.method(School, 'findByIdAndUpdate', () => ({
    lean: async () => { last += 1; return { fiscalConfig: { numbering: { dpsLast: { homologation: last } } } }; },
  }));
}

function signedDps() {
  const p = provider();
  const dps = p.buildDps(payload, 10);
  return p.signDps(dps, certificate);
}

const hasXmllint = spawnSync('xmllint', ['--version']).status === 0;

/**
 * O XSD oficial usa `^...$` em xs:pattern (a Sefin, em .NET, le como ancora).
 * Em XML Schema eles sao literais no libxml2, entao a copia para o teste tira as ancoras.
 */
const schemaDirs = {};
function schemas(layout) {
  if (schemaDirs[layout]) return schemaDirs[layout];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfse-xsd-'));
  fs.readdirSync(SCHEMA_DIRS[layout]).filter((f) => f.endsWith('.xsd')).forEach((f) => {
    const xsd = fs.readFileSync(path.join(SCHEMA_DIRS[layout], f), 'utf8').replace(/(<xs:pattern value=")\^([^"]*)\$(")/g, '$1$2$3');
    fs.writeFileSync(path.join(dir, f), xsd);
  });
  schemaDirs[layout] = dir;
  return dir;
}

function validate(xml, schema) {
  const layout = /_v(1\.0[12])\.xsd$/.exec(schema)[1];
  const file = path.join(os.tmpdir(), `nfse-${crypto.randomUUID()}.xml`);
  fs.writeFileSync(file, xml);
  try {
    execFileSync('xmllint', ['--noout', '--schema', path.join(schemas(layout), schema), file], { stdio: 'pipe' });
  } catch (error) {
    throw new Error(String(error.stderr || error.message));
  } finally {
    fs.unlinkSync(file);
  }
}
const hasLxml = spawnSync('python3', ['-c', 'import lxml']).status === 0;

test('o Id da DPS segue o leiaute (45 caracteres)', () => {
  const id = dpsXml.buildDpsId({ cityCode: '1505536', issuerDocument: CNPJ, series: 1, number: 10 });
  assert.equal(id, `DPS15055362${CNPJ}00001000000000000010`);
  assert.equal(id.length, 45);
});

test('o municipio do responsavel vira codigo IBGE e a competencia nunca fica no futuro', () => {
  assert.equal(cityCodeOf('parauapebas', 'pa'), '1505536');
  assert.equal(cityCodeOf('São Paulo', 'SP'), '3550308');
  const now = new Date('2026-12-21T15:00:00Z');
  assert.equal(competenceDate('2026-11', now), '2026-11-01');
  assert.equal(competenceDate('2027-02', now), '2026-12-21');
});

test('o endereço do tomador vindo do banco (subdocumento Mongoose) sai completo', { skip: !hasXmllint && 'xmllint ausente' }, () => {
  const FiscalDocument = require('../../api/models/fiscalDocument.model');
  const stored = new FiscalDocument({ taker: { name: 'Maria', cpf: '52998224725', address: payload.taker.address } });
  const p = provider();
  const { xml } = p.signDps(p.buildDps({ ...payload, taker: stored.taker }, 10), certificate);
  validate(xml, 'DPS_v1.02.xsd');
  assert.match(xml, /<endNac><cMun>1505536<\/cMun><CEP>68515000<\/CEP><\/endNac><xLgr>Rua A<\/xLgr><nro>10<\/nro><xBairro>Centro<\/xBairro>/);
});

test('a DPS assinada passa no XSD oficial (homologação: leiaute 1.02 da NT 009)', { skip: !hasXmllint && 'xmllint ausente' }, () => {
  const { xml } = signedDps();
  validate(xml, 'DPS_v1.02.xsd');
  assert.match(xml, /<DPS xmlns="[^"]+" versao="1\.02">/);
  assert.match(xml, /<tpEmit>1<\/tpEmit><finNFSe>0<\/finNFSe><cLocEmi>/);
  assert.match(xml, /<\/toma><indDest>0<\/indDest><serv>/);
  assert.match(xml, /<cTribNac>080101<\/cTribNac><cNBS>122012000<\/cNBS><xDescServ>/); // 1.02: NBS antes da descrição
  // ME/EPP: alíquota aproximada do Simples, nunca indTotTrib (regra E0712).
  assert.match(xml, /<totTrib><pTotTribSN>6\.00<\/pTotTribSN><\/totTrib>/);
  assert.doesNotMatch(xml, /indTotTrib/);
  assert.match(xml, /<toma><CPF>52998224725<\/CPF><xNome>Maria &amp; Oliveira &lt;Mãe&gt;<\/xNome><end><endNac><cMun>1505536<\/cMun><CEP>68515000<\/CEP>/);
  assert.match(xml, /<regTrib><opSimpNac>3<\/opSimpNac><regApTribSN>1<\/regApTribSN><regEspTrib>0<\/regEspTrib><\/regTrib>/);
  assert.doesNotMatch(xml, /<pAliq>/); // Simples: aliquota vem do municipio
});

test('em produção a DPS segue no leiaute 1.01 (endpoint /SefinNacional da transição)', { skip: !hasXmllint && 'xmllint ausente' }, () => {
  const p = provider(undefined, { fiscalConfig: { ...school.fiscalConfig, environment: 'production' } });
  const { xml } = p.signDps(p.buildDps(payload, 10), certificate);
  validate(xml, 'DPS_v1.01.xsd');
  assert.doesNotMatch(xml, /finNFSe|indDest/);
  assert.match(xml, /<\/xDescServ><cNBS>122012000<\/cNBS><\/cServ>/); // 1.01: NBS depois
  assert.equal(dpsXml.layoutFor('production', { FISCAL_NFSE_PRODUCTION_LAYOUT: '1.02' }), '1.02');
  assert.equal(dpsXml.layoutFor('homologation', {}), '1.02');
});

test('o pedido de cancelamento assinado passa no XSD oficial', { skip: !hasXmllint && 'xmllint ausente' }, () => {
  const build = (accessKey) => dpsXml.buildInfCancellation({
    environment: 2, accessKey, authorDocument: CNPJ, reason: 'Valor da mensalidade lançado errado.', at: new Date(),
  });
  const legacy = build('1'.repeat(50));
  validate(dpsXml.wrapCancellation(signElement(legacy.inf, legacy.id, certificate)), 'pedRegEvento_v1.01.xsd');
  // Na 1.02 a chave de acesso pode ter letras.
  const key = `150553621${CNPJ}${"1".repeat(22)}ABCD7`;
  assert.equal(key.length, 50);
  const current = build(key);
  validate(dpsXml.wrapCancellation(signElement(current.inf, current.id, certificate), '1.02'), 'pedRegEvento_v1.02.xsd');
});

test('a assinatura confere numa canonicalizacao independente (lxml, C14N exclusiva)', { skip: !hasLxml && 'lxml ausente' }, () => {
  const { xml } = signedDps();
  // Le o documento ja montado, canonicaliza infDPS e SignedInfo como um verificador faria.
  const script = [
    'import sys, base64, hashlib',
    'from lxml import etree',
    'doc = etree.fromstring(sys.stdin.buffer.read())',
    "ns = {'n': 'http://www.sped.fazenda.gov.br/nfse', 'd': 'http://www.w3.org/2000/09/xmldsig#'}",
    "inf = doc.find('n:infDPS', ns)",
    "si = doc.find('d:Signature/d:SignedInfo', ns)",
    "dig = base64.b64encode(hashlib.sha256(etree.tostring(inf, method='c14n', exclusive=True)).digest()).decode()",
    "print(dig)",
    "print(base64.b64encode(etree.tostring(si, method='c14n', exclusive=True)).decode())",
    "print(doc.find('d:Signature/d:SignatureValue', ns).text)",
    "print(si.find('d:Reference/d:DigestValue', ns).text)",
  ].join('\n');
  const out = execFileSync('python3', ['-I', '-c', script], { input: xml.replace(/^<\?xml[^>]*\?>/, '') }).toString().trim().split('\n');
  const [digest, signedInfoB64, signatureValue, declaredDigest] = out;
  assert.equal(digest, declaredDigest, 'digest da infDPS');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(signedInfoB64, 'base64'), certificate.certificatePem, Buffer.from(signatureValue, 'base64'));
  assert.ok(ok, 'assinatura RSA do SignedInfo');
});

const nfseXml = (key) => `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${key}"><xLocEmi>Parauapebas</xLocEmi><nNFSe>27</nNFSe><dhProc>2026-12-21T12:00:05-03:00</dhProc><emit><CNPJ>${CNPJ}</CNPJ><IM>12345</IM><xNome>ESCOLA TESTE LTDA</xNome><enderNac><xLgr>Rua B</xLgr><nro>1</nro><xBairro>Centro</xBairro><cMun>1505536</cMun><UF>PA</UF><CEP>68515000</CEP></enderNac></emit><valores><vBC>850.00</vBC><pAliqAplic>2.00</pAliqAplic><vISSQN>17.00</vISSQN><vLiq>850.00</vLiq></valores><DPS><infDPS Id="DPSx"><tpAmb>2</tpAmb><dhEmi>2026-12-21T11:59:00-03:00</dhEmi><serie>1</serie><nDPS>10</nDPS><dCompet>2026-11-01</dCompet><toma><CPF>52998224725</CPF><xNome>Maria</xNome></toma><serv><locPrest><cLocPrestacao>1505536</cLocPrestacao></locPrest><cServ><cTribNac>080101</cTribNac><xDescServ>Mensalidade novembro</xDescServ></cServ></serv><valores><vServPrest><vServ>850.00</vServ></vServPrest></valores></infDPS></DPS></infNFSe></NFSe>`;
const KEY = '15055362112223330001810000000000002712345678901234'.slice(0, 50);
const gz = (text) => zlib.gzipSync(Buffer.from(text)).toString('base64');

test('emissao aceita: guarda chave, numero e XML', async (t) => {
  stubNumbering(t);
  const calls = [];
  const request = async (method, url, json) => {
    calls.push([method, url]);
    assert.equal(method, 'POST');
    assert.match(url, /producaorestrita.*\/SefinNacional\/nfse$/);
    const sent = zlib.gunzipSync(Buffer.from(json.dpsXmlGZipB64, 'base64')).toString();
    assert.match(sent, /<nDPS>10<\/nDPS>/); // comeca no "proximo numero" configurado
    return { status: 201, body: JSON.stringify({ chaveAcesso: KEY, nfseXmlGZipB64: gz(nfseXml(KEY)) }) };
  };
  let prepared;
  const result = await provider(request).issue(payload, { onPrepared: async (id) => { prepared = id; } });
  assert.equal(result.status, 'issued');
  assert.equal(result.accessKey, KEY);
  assert.equal(result.number, '27');
  assert.equal(result.dpsId, prepared);
  assert.equal(calls.length, 1);
});

test('emissao recusada: devolve o codigo e a descricao da Receita', async (t) => {
  stubNumbering(t);
  const request = async () => ({ status: 400, body: JSON.stringify({ erros: [{ codigo: 'E0037', descricao: 'Município sem convênio.' }] }) });
  const result = await provider(request).issue(payload);
  assert.equal(result.status, 'rejected');
  assert.equal(result.rejection.code, 'E0037');
  assert.match(result.rejection.message, /convênio/);
});

test('sem resposta: fica processando e o reenvio recupera pela DPS sem emitir de novo', async (t) => {
  stubNumbering(t);
  const first = await provider(async () => { throw Object.assign(new Error('timeout'), { code: 'FISCAL_TIMEOUT' }); }).issue(payload);
  assert.equal(first.status, 'processing');
  assert.ok(first.dpsId);

  const methods = [];
  const request = async (method, url) => {
    methods.push(method);
    if (url.endsWith(`/dps/${first.dpsId}`)) return { status: 200, body: JSON.stringify({ chaveAcesso: KEY }) };
    if (url.endsWith(`/nfse/${KEY}`)) return { status: 200, body: JSON.stringify({ chaveAcesso: KEY, nfseXmlGZipB64: gz(nfseXml(KEY)) }) };
    throw new Error(`chamada inesperada ${method} ${url}`);
  };
  const second = await provider(request).issue(payload, { previousDpsId: first.dpsId });
  assert.equal(second.status, 'issued');
  assert.deepEqual(methods, ['GET', 'GET']); // nada de POST
});

test('certificado de outro CNPJ e recusado antes de qualquer envio', async () => {
  const result = await provider(async () => { throw new Error('nao deveria chamar'); }, { cnpj: '45588698000146' }).issue(payload);
  assert.equal(result.status, 'rejected');
  assert.equal(result.rejection.code, 'FISCAL_CERTIFICATE_CNPJ_MISMATCH');
});

test('cancelamento: registra o evento 101101', async () => {
  const request = async (method, url, json) => {
    if (method === 'GET') return { status: 404, body: '' };
    assert.match(url, new RegExp(`/nfse/${KEY}/eventos$`));
    const sent = zlib.gunzipSync(Buffer.from(json.pedidoRegistroEventoXmlGZipB64, 'base64')).toString();
    assert.match(sent, /<e101101><xDesc>Cancelamento de NFS-e<\/xDesc><cMotivo>1<\/cMotivo>/);
    const evento = '<evento><infEvento><dhProc>2026-12-21T12:10:00-03:00</dhProc></infEvento></evento>';
    return { status: 201, body: JSON.stringify({ eventos: [{ arquivoXml: Buffer.from(gz(evento)).toString('base64') }] }) };
  };
  const result = await provider(request).cancel({ accessKey: KEY }, 'Mensalidade lançada em duplicidade.', { reasonCode: 1 });
  assert.equal(result.status, 'canceled');
});

test('o PDF (DANFSe) sai da nota autorizada, com tarja de teste na homologacao', async () => {
  const pdf = await danfse.render(nfseXml(KEY));
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  const data = danfse.extract(nfseXml(KEY));
  assert.equal(data.number, '27');
  assert.equal(data.environment, 2);
  assert.equal(data.issuer.city, 'Parauapebas / PA');
});

test('historico: le as notas ja emitidas no ADN de producao e sugere o proximo numero', async () => {
  const note = (n, { cnpj = CNPJ, serie = '70000' } = {}) => nfseXml(`K${n}`)
    .replace('<nNFSe>27</nNFSe>', `<nNFSe>${n}</nNFSe>`)
    .replace(`<emit><CNPJ>${CNPJ}</CNPJ>`, `<emit><CNPJ>${cnpj}</CNPJ>`)
    .replace('<serie>1</serie>', `<serie>${serie}</serie>`)
    .replace('<nDPS>10</nDPS>', `<nDPS>${n - 42}</nDPS>`);
  const docs = [];
  for (let n = 1; n <= 122; n += 1) docs.push({ NSU: n, ChaveAcesso: `K${n}`, TipoDocumento: 'NFSE', ArquivoXml: gz(note(n)) });
  // nota recebida (a escola como tomadora) nao conta
  docs.push({ NSU: 123, ChaveAcesso: 'R1', TipoDocumento: 'NFSE', ArquivoXml: gz(note(900, { cnpj: '99888777000166' })) });
  docs.push({ NSU: 124, ChaveAcesso: 'K122', TipoDocumento: 'EVENTO', ArquivoXml: gz('<evento><infEvento><e101101><cMotivo>1</cMotivo></e101101></infEvento></evento>') });

  const urls = [];
  const request = async (method, url) => {
    urls.push(url);
    assert.equal(method, 'GET');
    const from = Number(/\/contribuintes\/DFe\/(\d+)\?cnpjConsulta=(\d+)&lote=true$/.exec(url)[1]);
    const batch = docs.filter((doc) => doc.NSU > from).slice(0, 50);
    if (!batch.length) return { status: 200, body: JSON.stringify({ StatusProcessamento: 'NENHUM_DOCUMENTO_LOCALIZADO' }) };
    return { status: 200, body: JSON.stringify({ StatusProcessamento: 'DOCUMENTOS_LOCALIZADOS', LoteDFe: batch }) };
  };

  const result = await provider(request).issuedHistory();
  assert.ok(urls.every((url) => url.startsWith('https://adn.nfse.gov.br/contribuintes/DFe/')), 'consulta a producao');
  assert.ok(urls[0].includes(`cnpjConsulta=${CNPJ}`));
  assert.equal(result.complete, true);
  assert.equal(result.total, 122);
  assert.equal(result.last.number, 122);
  assert.equal(result.last.series, '70000');
  assert.equal(result.last.canceled, true);
  assert.equal(result.canceledCount, 1);
  assert.deepEqual(result.series, [{ series: '70000', count: 122, lastDpsNumber: 80 }]);
  assert.equal(result.ourSeriesUsed, false);
  assert.equal(result.suggestedNextNumber, 123);
});
