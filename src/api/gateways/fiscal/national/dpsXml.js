/**
 * XML do Padrao Nacional da NFS-e (leiautes 1.01 e 1.02): DPS e pedido de cancelamento.
 *
 * Leiaute 1.02 (NT SE/CGNFS-e 009): a Producao Restrita so aceita 1.02 desde
 * 08/12/2026; em Producao o endpoint /SefinNacional segue com 1.01 durante a
 * transicao e o /v2 so aceita 1.02. Na 1.02 entram finNFSe (depois de tpEmit)
 * e indDest (depois de toma), e a chave de acesso passa a ter letras.
 *
 * O XML sai compacto (sem espacos entre tags) e ja na forma canonica
 * (C14N exclusiva) do elemento assinado, o que permite assinar sem uma
 * biblioteca de XML: ver signer.js. Por isso o escape segue a regra da C14N
 * (texto: & < > e CR; atributo: & < " TAB LF CR).
 *
 * Ordem dos elementos conferida com os XSDs oficiais em assets/nfse-nacional.
 */

const NAMESPACE = 'http://www.sped.fazenda.gov.br/nfse';
const LAYOUT_VERSION = '1.01';
const LAYOUTS = ['1.01', '1.02'];

function assertLayout(layout) {
  if (!LAYOUTS.includes(layout)) throw new Error(`Leiaute da NFS-e não suportado: ${layout}`);
  return layout;
}

/** Leiaute de cada ambiente. Producao pode ir para 1.02 por FISCAL_NFSE_PRODUCTION_LAYOUT. */
function layoutFor(environment, env = process.env) {
  if (environment === 'production') return assertLayout(String(env.FISCAL_NFSE_PRODUCTION_LAYOUT || '1.01').trim());
  return '1.02';
}

/** Chave de acesso: 50 digitos (1.01) ou com letras (1.02). */
const ACCESS_KEY = /^[0-9A-Z]{50}$/;
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const MAX_DESCRIPTION = 2000;

/** Codigos de evento usados. */
const EVENT_CODES = { cancellation: '101101' };

// Caracteres de controle que o XML 1.0 nao aceita (mantem TAB e LF).
// eslint-disable-next-line no-control-regex
const INVALID_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function cleanText(value) {
  return String(value).replace(/\r\n?/g, '\n').replace(INVALID_CHARS, '');
}

function escapeText(value) {
  return cleanText(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  return cleanText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;');
}

/** Elemento com texto; '' quando o valor e opcional e esta ausente. */
function text(name, value) {
  if (value === undefined || value === null || value === '') return '';
  return `<${name}>${escapeText(value)}</${name}>`;
}

/** Elemento com filhos; '' quando nenhum filho tem conteudo. */
function group(name, children, attrs = []) {
  const content = children.filter(Boolean).join('');
  if (!content) return '';
  const rendered = attrs.map(([key, value]) => ` ${key}="${escapeAttr(value)}"`).join('');
  return `<${name}${rendered}>${content}</${name}>`;
}

const digits = (value) => String(value || '').replace(/\D/g, '');

function federalId(document) {
  const number = digits(document);
  if (number.length === 14) return { type: 'CNPJ', number };
  if (number.length === 11) return { type: 'CPF', number };
  throw new Error(`Documento inválido: ${document}`);
}

/** AAAA-MM-DDThh:mm:ss-03:00 (horario de Brasilia). */
function brasiliaDateTime(date) {
  const local = new Date(date.getTime() - 3 * 3600 * 1000);
  return `${local.toISOString().slice(0, 19)}-03:00`;
}

/**
 * Id da DPS: "DPS" + municipio (7) + tipo de inscricao (1 CPF, 2 CNPJ)
 * + inscricao (14) + serie (5) + numero (15) = 45 caracteres.
 */
function buildDpsId({ cityCode, issuerDocument, series, number }) {
  if (!/^\d{7}$/.test(String(cityCode))) throw new Error('Código IBGE do município deve ter 7 dígitos.');
  const serie = Number(series);
  const num = Number(number);
  // Serie 1 a 49999: aplicativo proprio do contribuinte (regra E0010).
  if (!Number.isInteger(serie) || serie < 1 || serie > 49999) throw new Error('Série da DPS deve estar entre 1 e 49999.');
  if (!Number.isInteger(num) || num < 1) throw new Error('Número da DPS inválido.');
  const issuer = federalId(issuerDocument);
  return `DPS${cityCode}${issuer.type === 'CPF' ? '1' : '2'}${issuer.number.padStart(14, '0')}`
    + `${String(serie).padStart(5, '0')}${String(num).padStart(15, '0')}`;
}

function formatAmount(cents) {
  if (!Number.isInteger(cents) || cents < 0) throw new Error(`Valor inválido: ${cents}`);
  return (cents / 100).toFixed(2);
}

const idElement = (document) => {
  const id = federalId(document);
  return text(id.type, id.number);
};

function takerXml(taker) {
  if (!taker) return '';
  const address = taker.address;
  return group('toma', [
    idElement(taker.document),
    text('xNome', taker.name),
    address && group('end', [
      group('endNac', [text('cMun', address.cityCode), text('CEP', digits(address.zipCode))]),
      text('xLgr', address.street),
      text('nro', address.number || 'S/N'),
      text('xCpl', address.complement),
      text('xBairro', address.neighborhood),
    ]),
    text('fone', digits(taker.phone) || undefined),
    text('email', taker.email),
  ]);
}

function taxesXml(values) {
  return group('trib', [
    group('tribMun', [
      text('tribISSQN', values.issTaxation ?? 1),
      text('tpRetISSQN', values.issRetention ?? 1),
      text('pAliq', values.issRate),
    ]),
    values.pisCofins && group('tribFed', [
      group('piscofins', [text('CST', values.pisCofins.cst), text('tpRetPisCofins', values.pisCofins.retention)]),
    ]),
    group('totTrib', [
      values.simplesTotalPercent ? text('pTotTribSN', values.simplesTotalPercent) : text('indTotTrib', 0),
    ]),
  ]);
}

/**
 * Monta a infDPS (ainda sem assinatura). Retorna { id, infDps } onde infDps
 * ja esta na forma canonica para assinar (com o namespace no proprio elemento).
 */
function buildInfDps(dps) {
  const description = cleanText(dps.service.description).trim();
  if (!description) throw new Error('Descrição do serviço vazia.');
  if (description.length > MAX_DESCRIPTION) throw new Error(`Descrição com ${description.length} caracteres (máximo ${MAX_DESCRIPTION}).`);

  const id = buildDpsId({
    cityCode: dps.issuer.cityCode,
    issuerDocument: dps.issuer.document,
    series: dps.series,
    number: dps.number,
  });
  const regime = dps.issuer.regime;
  const v102 = assertLayout(dps.layout || LAYOUT_VERSION) === '1.02';

  const content = [
    text('tpAmb', dps.environment),
    text('dhEmi', brasiliaDateTime(dps.issuedAt)),
    text('verAplic', String(dps.appVersion || 'AcademyHub').slice(0, 20)),
    text('serie', Number(dps.series)),
    text('nDPS', Number(dps.number)),
    text('dCompet', dps.competenceDate),
    text('tpEmit', 1), // 1 = prestador
    v102 ? text('finNFSe', 0) : '', // 0 = NFS-e regular
    text('cLocEmi', dps.issuer.cityCode),
    group('prest', [
      idElement(dps.issuer.document),
      text('IM', dps.issuer.municipalRegistration),
      text('fone', digits(dps.issuer.phone) || undefined),
      text('email', dps.issuer.email),
      group('regTrib', [
        text('opSimpNac', regime.opSimpNac),
        text('regApTribSN', regime.opSimpNac === 3 ? regime.regApTribSN : undefined),
        text('regEspTrib', regime.regEspTrib ?? 0),
      ]),
    ]),
    takerXml(dps.taker),
    // 0 = o destinatario e o proprio tomador (o responsavel que paga).
    v102 ? text('indDest', 0) : '',
    group('serv', [
      group('locPrest', [text('cLocPrestacao', dps.service.placeCityCode)]),
      // Na 1.02 o cNBS vem antes da descricao; na 1.01, depois.
      group('cServ', [
        text('cTribNac', dps.service.nationalTaxCode),
        text('cTribMun', dps.service.municipalTaxCode),
        v102 ? text('cNBS', dps.service.nbsCode) : '',
        text('xDescServ', description),
        v102 ? '' : text('cNBS', dps.service.nbsCode),
      ]),
    ]),
    group('valores', [
      group('vServPrest', [text('vServ', formatAmount(dps.values.amountCents))]),
      taxesXml(dps.values),
    ]),
  ].join('');

  return { id, infDps: `<infDPS xmlns="${NAMESPACE}" Id="${id}">${content}</infDPS>` };
}

/** Coloca a infDPS assinada dentro do envelope DPS. */
function wrapDps(signedInner, layout = LAYOUT_VERSION) {
  return `${XML_DECLARATION}<DPS xmlns="${NAMESPACE}" versao="${assertLayout(layout)}">${signedInner}</DPS>`;
}

/** Pedido de registro do evento de cancelamento (e101101). */
function buildInfCancellation({ environment, accessKey, authorDocument, reasonCode = 9, reason, at, appVersion }) {
  if (!ACCESS_KEY.test(String(accessKey))) throw new Error('Chave de acesso deve ter 50 caracteres.');
  const justification = cleanText(reason).trim();
  if (justification.length < 15 || justification.length > 255) {
    throw new Error('O motivo do cancelamento deve ter de 15 a 255 caracteres.');
  }
  const author = federalId(authorDocument);
  const id = `PRE${accessKey}${EVENT_CODES.cancellation}`;
  const content = [
    text('tpAmb', environment),
    text('verAplic', String(appVersion || 'AcademyHub').slice(0, 20)),
    text('dhEvento', brasiliaDateTime(at)),
    text(author.type === 'CNPJ' ? 'CNPJAutor' : 'CPFAutor', author.number),
    text('chNFSe', accessKey),
    group('e101101', [
      text('xDesc', 'Cancelamento de NFS-e'),
      text('cMotivo', reasonCode),
      text('xMotivo', justification),
    ]),
  ].join('');
  return { id, inf: `<infPedReg xmlns="${NAMESPACE}" Id="${id}">${content}</infPedReg>` };
}

function wrapCancellation(signedInner, layout = LAYOUT_VERSION) {
  return `${XML_DECLARATION}<pedRegEvento xmlns="${NAMESPACE}" versao="${assertLayout(layout)}">${signedInner}</pedRegEvento>`;
}

/** Valor do primeiro elemento <name> dentro de um XML (leitura simples das respostas). */
function readTag(xml, name) {
  const match = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([^<]*)</(?:\\w+:)?${name}>`).exec(String(xml || ''));
  return match ? match[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&') : undefined;
}

function readAttr(xml, element, attr) {
  const match = new RegExp(`<(?:\\w+:)?${element}\\s[^>]*${attr}="([^"]*)"`).exec(String(xml || ''));
  return match ? match[1] : undefined;
}

module.exports = {
  NAMESPACE,
  LAYOUT_VERSION,
  LAYOUTS,
  ACCESS_KEY,
  layoutFor,
  EVENT_CODES,
  buildDpsId,
  buildInfDps,
  wrapDps,
  buildInfCancellation,
  wrapCancellation,
  brasiliaDateTime,
  formatAmount,
  federalId,
  readTag,
  readAttr,
  escapeText,
};
