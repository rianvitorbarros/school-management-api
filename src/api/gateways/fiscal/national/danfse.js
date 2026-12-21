const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
const QRCode = require('qrcode');

const municipalities = require('./municipios-ibge.json');
const { readTag, readAttr } = require('./dpsXml');

/**
 * DANFSe (documento auxiliar da NFS-e) no modelo nacional obrigatorio:
 * NT SE/CGNFS-e 008/2026 (v1.03), Anexo I - "DANFSe v2.1".
 * A API de PDF da Receita esta suspensa, entao o PDF e montado aqui com os
 * dados do XML autorizado, respeitando a ordem dos blocos, os tamanhos
 * (em cm) e as fontes da NT. O rodape do AcademyHub fica abaixo dos blocos.
 */
const PUBLIC_QUERY_URL = 'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=';

const CM = 72 / 2.54;
const PAGE_W = 595.28; // A4
const PAGE_H = 841.89;
const LEFT = 0.30 * CM;
const WIDTH = 20.40 * CM;
const COL = WIDTH / 4;
// Tamanhos da NT sao minimos; um pouco mais de altura deixa a leitura folgada.
const ROW = 0.74 * CM;
const ID_ROW = 0.76 * CM;
const NOTE_ROW = 0.52 * CM;

const BLACK = rgb(0, 0, 0);
const SHADE = rgb(0.95, 0.95, 0.95); // cinza claro 5%
const RED = rgb(0.85, 0, 0);
const MUTED = rgb(0.38, 0.38, 0.38);
const BRAND = rgb(41 / 255, 102 / 255, 166 / 255);

const asset = (name) => {
  try { return fs.readFileSync(path.join(__dirname, 'assets', name)); } catch (_) { return null; }
};
const NFSE_LOGO = asset('nfse-logo.png');
const ACADEMYHUB_LOGO = asset('academyhub-logo.png');

// Descricoes dos codigos do leiaute (a NT manda imprimir a descricao, nao o numero).
const LABELS = {
  ambGer: { 1: 'Prefeitura', 2: 'Sistema Nacional NFS-e' },
  tpAmb: { 1: 'Produção', 2: 'Produção Restrita' },
  tpEmit: { 1: 'Prestador', 2: 'Tomador', 3: 'Intermediário' },
  cStat: { 100: 'NFS-e Gerada', 101: 'NFS-e de Substituição Gerada', 102: 'NFS-e de Decisão Judicial', 103: 'NFS-e Avulsa' },
  opSimpNac: { 1: 'Não Optante', 2: 'Optante - Microempreendedor Individual (MEI)', 3: 'Optante - ME ou EPP' },
  regApTribSN: {
    1: 'Regime de apuração dos tributos federais e municipal pelo Simples Nacional',
    2: 'Regime de apuração dos tributos federais pelo SN e o ISSQN pela NFS-e conforme legislação municipal',
    3: 'Regime de apuração dos tributos federais e municipal pela NFS-e conforme legislações federal e municipal',
  },
  regEspTrib: { 0: 'Nenhum', 1: 'Ato Cooperado (Cooperativa)', 2: 'Estimativa', 3: 'Microempresa Municipal', 4: 'Notário ou Registrador', 5: 'Profissional Autônomo', 6: 'Sociedade de Profissionais' },
  tribISSQN: { 1: 'Operação Tributável', 2: 'Imunidade', 3: 'Exportação de Serviço', 4: 'Não Incidência' },
  tpRetISSQN: { 1: 'Não Retido', 2: 'Retido pelo Tomador', 3: 'Retido pelo Intermediário' },
};
const label = (group, code, fallback = '-') => (code === undefined || code === '' ? fallback : (LABELS[group][code] || code));

function section(xml, name) {
  const match = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(String(xml || ''));
  return match ? match[1] : '';
}

const cityName = (code) => {
  const item = municipalities[String(code || '')];
  return item ? `${item[0]} / ${item[1]}` : (code || '');
};

function money(value) {
  const number = Number(value);
  if (value === undefined || value === '' || !Number.isFinite(number)) return 'R$';
  return `R$ ${number.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

const percent = (value) => {
  const number = Number(value);
  return value === undefined || value === '' || !Number.isFinite(number) ? '%' : `${number.toFixed(2).replace('.', ',')}%`;
};

function formatDoc(value) {
  const d = String(value || '').replace(/\D/g, '');
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return value || '-';
}

const formatCep = (value) => {
  const d = String(value || '').replace(/\D/g, '');
  return d.length === 8 ? d.replace(/^(\d{2})(\d{3})(\d{3})$/, '$1.$2-$3') : (value || '');
};

const formatPhone = (value) => {
  const d = String(value || '').replace(/\D/g, '');
  if (d.length === 11) return d.replace(/^(\d{2})(\d{5})(\d{4})$/, '($1) $2-$3');
  if (d.length === 10) return d.replace(/^(\d{2})(\d{4})(\d{4})$/, '($1) $2-$3');
  return value || '-';
};

/** Data/hora do proprio XML (horario de Brasilia), sem converter fuso. */
function formatDateTime(value, { seconds = true } = {}) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(value || ''));
  if (!m) return value || '-';
  const time = m[4] ? ` ${m[4]}:${m[5]}${seconds ? `:${m[6] || '00'}` : ''}` : '';
  return `${m[3]}/${m[2]}/${m[1]}${time}`;
}

/** "dd/mm/aaaa às hh:mm" no horario de Brasilia, para o rodape. */
function brasiliaNow(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.day}/${parts.month}/${parts.year} às ${parts.hour}:${parts.minute}`;
}

function address(node) {
  const nat = section(node, 'endNac') || node;
  return {
    line: [readTag(node, 'xLgr'), readTag(node, 'nro'), readTag(node, 'xCpl'), readTag(node, 'xBairro')].filter(Boolean).join(', '),
    cityCode: readTag(nat, 'cMun') || '',
    zipCode: readTag(nat, 'CEP') || '',
  };
}

/** Dados que o PDF mostra, lidos do XML oficial (NFSe/infNFSe com a DPS dentro). */
function extract(xml) {
  const inf = section(xml, 'infNFSe');
  const infDps = section(inf, 'infDPS');
  const emit = section(inf, 'emit');
  const emitAddress = address(section(emit, 'enderNac'));
  const prest = section(infDps, 'prest');
  const taker = section(infDps, 'toma');
  const takerAddress = address(section(taker, 'end'));
  const regTrib = section(prest, 'regTrib');
  const tribMun = section(infDps, 'tribMun');
  const totTrib = section(infDps, 'totTrib');
  const values = section(inf, 'valores');
  const id = readAttr(xml, 'infNFSe', 'Id') || '';
  const issuerCity = emitAddress.cityCode || readTag(infDps, 'cLocEmi');
  return {
    accessKey: id.replace(/^NFS/, '').replace(/^PREVIA$/, ''),
    number: readTag(inf, 'nNFSe'),
    processedAt: readTag(inf, 'dhProc'),
    issuedAt: readTag(infDps, 'dhEmi'),
    competence: readTag(infDps, 'dCompet'),
    dpsSeries: readTag(infDps, 'serie'),
    dpsNumber: readTag(infDps, 'nDPS'),
    environment: readTag(infDps, 'tpAmb') === '2' ? 2 : 1,
    generator: readTag(inf, 'ambGer') || '2',
    emitterType: readTag(infDps, 'tpEmit') || '1',
    status: readTag(inf, 'cStat'),
    purpose: readTag(infDps, 'finNFSe'),
    issuer: {
      name: readTag(emit, 'xNome'),
      document: readTag(emit, 'CNPJ') || readTag(emit, 'CPF'),
      municipalRegistration: readTag(emit, 'IM'),
      phone: readTag(emit, 'fone') || readTag(prest, 'fone'),
      email: readTag(emit, 'email') || readTag(prest, 'email'),
      address: emitAddress.line,
      cityCode: issuerCity,
      city: cityName(issuerCity),
      zipCode: emitAddress.zipCode,
    },
    taker: taker ? {
      name: readTag(taker, 'xNome'),
      document: readTag(taker, 'CPF') || readTag(taker, 'CNPJ') || readTag(taker, 'NIF'),
      municipalRegistration: readTag(taker, 'IM'),
      phone: readTag(taker, 'fone'),
      email: readTag(taker, 'email'),
      address: takerAddress.line,
      cityCode: takerAddress.cityCode,
      city: cityName(takerAddress.cityCode),
      zipCode: takerAddress.zipCode,
    } : null,
    service: {
      nationalTaxCode: readTag(infDps, 'cTribNac'),
      municipalTaxCode: readTag(infDps, 'cTribMun'),
      nationalTaxDescription: readTag(inf, 'xTribNac') || readTag(inf, 'xTribMun'),
      nbsCode: readTag(infDps, 'cNBS'),
      description: readTag(infDps, 'xDescServ') || '',
      placeCode: readTag(infDps, 'cLocPrestacao'),
      place: readTag(inf, 'xLocPrestacao') ? `${readTag(inf, 'xLocPrestacao')}` : cityName(readTag(infDps, 'cLocPrestacao')),
      incidence: readTag(inf, 'xLocIncid') || cityName(readTag(inf, 'cLocIncid') || readTag(infDps, 'cLocPrestacao')),
      additionalInfo: readTag(infDps, 'xInfComp') || '',
    },
    taxation: {
      simplesOption: readTag(regTrib, 'opSimpNac'),
      simplesRegime: readTag(regTrib, 'regApTribSN'),
      specialRegime: readTag(regTrib, 'regEspTrib'),
      issTaxation: readTag(tribMun, 'tribISSQN'),
      issRetention: readTag(tribMun, 'tpRetISSQN') || readTag(infDps, 'tpRetISSQN'),
      issRate: readTag(tribMun, 'pAliq'),
      municipalTaxCode: readTag(infDps, 'cTribMun'),
      nbsCode: readTag(infDps, 'cNBS'),
      simplesTotalPercent: readTag(totTrib, 'pTotTribSN'),
    },
    values: {
      service: readTag(infDps, 'vServ'),
      unconditionalDiscount: readTag(infDps, 'vDescIncond'),
      conditionalDiscount: readTag(infDps, 'vDescCond'),
      issBase: readTag(values, 'vBC'),
      issRate: readTag(values, 'pAliqAplic'),
      iss: readTag(values, 'vISSQN'),
      totalWithheld: readTag(values, 'vTotalRet'),
      net: readTag(values, 'vLiq'),
    },
  };
}

// As fontes padrao do PDF (Helvetica = metrica da Arial) so desenham WinAnsi.
const safe = (value) => String(value ?? '')
  .replace(/[\u2013\u2014]/g, '-')
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/[\u201C\u201D]/g, '"')
  .replace(/[^\x20-\x7E\u00A0-\u00FF\n]/g, '?');

/** Quebra o texto em linhas que cabem na largura. */
function wrap(font, size, value, width) {
  const lines = [];
  safe(value).split('\n').forEach((paragraph) => {
    let line = '';
    paragraph.split(/\s+/).filter(Boolean).forEach((word) => {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width || !line) line = next;
      else { lines.push(line); line = word; }
    });
    lines.push(line);
  });
  return lines;
}

/** Corta com reticencias o que passa da largura (regra da NT). */
function fit(font, size, value, width) {
  let text = safe(value);
  if (font.widthOfTextAtSize(text, size) <= width) return text;
  while (text.length > 1 && font.widthOfTextAtSize(`${text}...`, size) > width) text = text.slice(0, -1);
  return `${text.trimEnd()}...`;
}

async function render(xml, { canceled = false, preview = false, generatedAt = new Date() } = {}) {
  const data = extract(xml);
  const pdf = await PDFDocument.create();
  pdf.setTitle(preview ? 'Prévia da NFS-e' : `NFS-e ${data.number || ''}`);
  pdf.setCreator('AcademyHub');
  pdf.setProducer('AcademyHub');
  const page = pdf.addPage([PAGE_W, PAGE_H]);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  // Coordenadas de cima para baixo, em pontos, como na NT.
  const text = (value, x, top, { size = 7, font = regular, color = BLACK } = {}) => {
    page.drawText(safe(value), { x, y: PAGE_H - top - size, size, font, color });
  };
  const centered = (value, x, w, top, opts = {}) => {
    const font = opts.font || regular;
    const size = opts.size || 7;
    const width = font.widthOfTextAtSize(safe(value), size);
    text(value, x + (w - width) / 2, top, opts);
  };
  const hline = (top, x = LEFT, w = WIDTH) => {
    page.drawLine({ start: { x, y: PAGE_H - top }, end: { x: x + w, y: PAGE_H - top }, thickness: 0.5, color: BLACK });
  };
  const shade = (x, top, w, h) => page.drawRectangle({ x, y: PAGE_H - top - h, width: w, height: h, color: SHADE });

  let y = 0.30 * CM;

  // ---------- Cabecalho ----------
  const headerH = 1.16 * CM;
  shade(LEFT, y, WIDTH, headerH);
  if (NFSE_LOGO) {
    const logo = await pdf.embedPng(NFSE_LOGO);
    const scale = Math.min((4.00 * CM) / logo.width, (0.85 * CM) / logo.height);
    page.drawImage(logo, { x: 0.49 * CM, y: PAGE_H - 0.44 * CM - logo.height * scale, width: logo.width * scale, height: logo.height * scale });
  } else {
    text('NFS-e', 0.49 * CM, 0.50 * CM, { size: 16, font: bold });
  }
  const titleX = 5.41 * CM;
  const titleW = 10.19 * CM;
  centered('DANFSe v2.1', titleX, titleW, y + (preview || data.environment === 2 ? 2 : 6), { size: 9, font: bold });
  centered('Documento Auxiliar da NFS-e', titleX, titleW, y + (preview || data.environment === 2 ? 11.5 : 17), { size: 9, font: bold });
  if (preview) centered('PRÉVIA PARA CONFERÊNCIA - SEM VALOR FISCAL', titleX, titleW, y + 21, { size: 9, font: bold, color: BRAND });
  else if (data.environment === 2) centered('NFS-e SEM VALIDADE JURÍDICA', titleX, titleW, y + 21, { size: 9, font: bold, color: RED });
  const rightX = 15.62 * CM;
  const rightW = 5.09 * CM - 4;
  const municipality = wrap(regular, 8, `Município: ${(data.issuer.city || '-').replace(' / ', ' - ')}`, rightW).slice(0, 2);
  municipality.forEach((line, i) => text(line, rightX, y + 3 + i * 9, { size: 8 }));
  const envTop = y + 3 + municipality.length * 9 + 1;
  text(`Ambiente Gerador: ${label('ambGer', data.generator)}`, rightX, envTop, { size: 6 });
  text(`Tipo de Ambiente: ${label('tpAmb', String(data.environment))}`, rightX, envTop + 7.5, { size: 6 });
  y += headerH;
  hline(y);

  // ---------- Celulas ----------
  // cell: { title, value, span, shade, bold, titleCaps, block, lines }
  const drawRow = (cells, height = ROW, { cols = 4, width = WIDTH } = {}) => {
    const colWidth = width / cols;
    let col = 0;
    cells.forEach((cell) => {
      if (!cell) { col += 1; return; }
      const span = cell.span || 1;
      const x = LEFT + col * colWidth;
      const w = colWidth * span;
      if (cell.shade || cell.block) shade(x, y, w, height);
      const pad = 2.5;
      if (cell.block) {
        text(cell.block, x + pad, y + 4, { size: 7, font: bold });
      } else if (cell.title) {
        const titleSize = cell.caps ? 7 : 6;
        text(fit(bold, titleSize, cell.title, w - pad * 2), x + pad, y + 3, { size: titleSize, font: bold });
      }
      if (cell.value !== undefined) {
        const size = 7;
        const font = cell.bold ? bold : regular;
        const top = cell.block ? y + 4 + 9.5 : y + 3 + (cell.caps ? 9 : 8.5);
        text(fit(font, size, cell.value === '' ? '-' : cell.value, w - pad * 2), x + pad, top, { size, font });
      }
      col += span;
    });
    y += height;
  };
  const blockLine = () => hline(y);

  // ---------- Dados da NFS-e ----------
  const idTop = y;
  const idWidth = 15.30 * CM;
  const keyText = preview ? 'Gerada pela Receita no momento da emissão' : (data.accessKey || '-');
  drawRow([{ title: 'CHAVE DE ACESSO DA NFS-e', caps: true, value: keyText, span: 3 }], 0.77 * CM, { width: idWidth, cols: 3 });
  drawRow([
    { title: 'NÚMERO DA NFS-e', caps: true, value: preview ? 'Definido na emissão' : data.number },
    { title: 'COMPETÊNCIA DA NFS-e', caps: true, value: formatDateTime(data.competence) },
    { title: 'DATA E HORA DA EMISSÃO DA NFS-e', caps: true, value: preview ? '-' : formatDateTime(data.processedAt) },
  ], ID_ROW, { width: idWidth, cols: 3 });
  drawRow([
    { title: 'NÚMERO DA DPS', caps: true, value: data.dpsNumber },
    { title: 'SÉRIE DA DPS', caps: true, value: data.dpsSeries },
    { title: 'DATA E HORA DA EMISSÃO DA DPS', caps: true, value: formatDateTime(data.issuedAt) },
  ], ID_ROW, { width: idWidth, cols: 3 });
  drawRow([
    { title: 'EMITENTE DA NFS-e', caps: true, value: label('tpEmit', data.emitterType), shade: true },
    { title: 'SITUAÇÃO DA NFS-e', caps: true, value: preview ? 'Prévia (ainda não emitida)' : (canceled ? 'NFS-e Cancelada' : label('cStat', data.status, 'NFS-e Gerada')) },
    { title: 'FINALIDADE', caps: true, value: data.purpose ? `NFS-e ${data.purpose}` : 'NFS-e regular' },
  ], ID_ROW, { width: idWidth, cols: 3 });
  // QR Code: X 17,48 cm / Y 1,67 cm, 1,52 cm de lado.
  const qrSize = 1.52 * CM;
  const qrX = 17.48 * CM;
  const qrTop = 1.67 * CM;
  if (preview || !data.accessKey) {
    page.drawRectangle({
      x: qrX, y: PAGE_H - qrTop - qrSize, width: qrSize, height: qrSize, borderColor: MUTED, borderWidth: 0.5, borderDashArray: [2, 2],
    });
    centered('QR Code', qrX, qrSize, qrTop + qrSize / 2 - 8, { size: 6, color: MUTED });
    centered('na emissão', qrX, qrSize, qrTop + qrSize / 2, { size: 6, color: MUTED });
  } else {
    const qr = await QRCode.toBuffer(`${PUBLIC_QUERY_URL}${data.accessKey}`, { errorCorrectionLevel: 'M', margin: 0, width: 240 });
    const qrImage = await pdf.embedPng(qr);
    page.drawImage(qrImage, { x: qrX, y: PAGE_H - qrTop - qrSize, width: qrSize, height: qrSize });
  }
  const qrNote = 'A autenticidade desta NFS-e pode ser verificada pela leitura deste código QR ou pela consulta da chave de acesso no portal nacional da NFS-e';
  wrap(regular, 6, qrNote, 4.72 * CM).slice(0, 3).forEach((line, i) => text(line, 15.80 * CM, 3.36 * CM + i * 7, { size: 6 }));
  y = Math.max(y, idTop + 2.86 * CM);
  blockLine();

  // ---------- Prestador / Fornecedor ----------
  const issuer = data.issuer;
  drawRow([
    { block: 'PRESTADOR / FORNECEDOR' },
    { title: 'CNPJ / CPF / NIF', value: formatDoc(issuer.document) },
    { title: 'Indicador Municipal (Inscrição)', value: issuer.municipalRegistration || '-' },
    { title: 'Telefone', value: formatPhone(issuer.phone) },
  ]);
  drawRow([
    { title: 'Nome / Nome Empresarial', value: issuer.name, span: 2 },
    { title: 'Município / Sigla UF', value: issuer.city || '-' },
    { title: 'Código IBGE / CEP', value: [issuer.cityCode, formatCep(issuer.zipCode)].filter(Boolean).join(' / ') || '-' },
  ]);
  drawRow([
    { title: 'Endereço', value: issuer.address || '-', span: 2 },
    { title: 'E-mail', value: issuer.email || '-', span: 2 },
  ]);
  const tax = data.taxation;
  drawRow([
    { title: 'Simples Nacional na Data de Competência', value: label('opSimpNac', tax.simplesOption) },
    { title: 'Regime de Apuração Tributária pelo SN', value: tax.simplesOption === '3' ? label('regApTribSN', tax.simplesRegime) : '-', span: 2 },
    { title: 'Reg. Apur. Tributária pelo SN para IBS/CBS', value: '-' },
  ]);
  blockLine();

  // ---------- Tomador / Adquirente ----------
  const taker = data.taker;
  if (taker && (taker.name || taker.document)) {
    drawRow([
      { block: 'TOMADOR / ADQUIRENTE' },
      { title: 'CNPJ / CPF / NIF', value: formatDoc(taker.document) },
      { title: 'Indicador Municipal (Inscrição)', value: taker.municipalRegistration || '-' },
      { title: 'Telefone', value: formatPhone(taker.phone) },
    ]);
    drawRow([
      { title: 'Nome / Nome Empresarial', value: taker.name, span: 2 },
      { title: 'Município / Sigla UF', value: taker.city || '-' },
      { title: 'Código IBGE / CEP', value: [taker.cityCode, formatCep(taker.zipCode)].filter(Boolean).join(' / ') || '-' },
    ]);
    drawRow([
      { title: 'Endereço', value: taker.address || '-', span: 2 },
      { title: 'E-mail', value: taker.email || '-', span: 2 },
    ]);
  } else {
    drawRow([{ block: 'TOMADOR/ADQUIRENTE DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e', span: 4 }], NOTE_ROW);
  }
  blockLine();
  drawRow([{ block: 'O DESTINATÁRIO É O PRÓPRIO TOMADOR/ADQUIRENTE DA OPERAÇÃO', span: 4 }], NOTE_ROW);
  blockLine();
  drawRow([{ block: 'INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e', span: 4 }], NOTE_ROW);
  blockLine();

  // ---------- Servico prestado ----------
  const service = data.service;
  drawRow([
    { block: 'SERVIÇO PRESTADO' },
    { title: 'Código de Tributação Nacional / Municipal', value: [service.nationalTaxCode, service.municipalTaxCode].filter(Boolean).join(' / ') || '-' },
    { title: 'Código da NBS', value: service.nbsCode || '-' },
    { title: 'Local da Prestação / Sigla UF / País', value: service.place ? `${service.place} / Brasil` : '-' },
  ]);
  if (service.nationalTaxDescription) {
    drawRow([{ title: 'Descrição do Código de Tributação Nacional / Municipal', value: service.nationalTaxDescription, span: 4 }]);
  }

  // Descricao do servico: altura conforme o texto (ganha o espaco que sobrar no fim).
  const descLines = wrap(regular, 7, service.description || '-', WIDTH - 5);
  const descStart = y;
  text('Descrição do Serviço', LEFT + 2.5, y + 3.5, { size: 6, font: bold });
  const descHeight = Math.max(1.5 * CM, 13 + descLines.length * 9 + 4);
  y += descHeight;
  const descBodyTop = descStart + 13;
  blockLine();

  // ---------- Tributacao municipal (ISSQN) ----------
  const values = data.values;
  const withheld = tax.issRetention === '2' || tax.issRetention === '3';
  drawRow([
    { block: 'TRIBUTAÇÃO MUNICIPAL (ISSQN)' },
    { title: 'Tipo de Tributação do ISSQN', value: label('tribISSQN', tax.issTaxation, 'Operação Tributável') },
    { title: 'Município / Sigla UF / País de Incidência do ISSQN', value: service.incidence ? `${service.incidence} / Brasil` : '-', span: 2 },
  ]);
  drawRow([
    { title: 'Regime Especial de Tributação do ISSQN', value: label('regEspTrib', tax.specialRegime, 'Nenhum') },
    { title: 'Tipo de Imunidade do ISSQN', value: '-' },
    { title: 'Suspensão da Exigibilidade do ISSQN', value: 'Não' },
    { title: 'Número Processo Suspensão', value: '-' },
  ]);
  drawRow([
    { title: 'BC ISSQN', value: money(values.issBase) },
    { title: 'Alíquota Aplicada', value: percent(values.issRate || tax.issRate) },
    { title: 'Retenção do ISSQN', value: label('tpRetISSQN', tax.issRetention, 'Não Retido') },
    { title: 'ISSQN Apurado', value: money(values.iss) },
  ]);
  blockLine();

  // ---------- Tributacao federal (exceto CBS) ----------
  drawRow([
    { block: 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)' },
    { title: 'IRRF', value: 'R$' },
    { title: 'Contribuição Previdenciária - Retida', value: 'R$' },
    { title: 'Contribuições Sociais - Retidas', value: 'R$' },
  ]);
  if (String(data.competence || '').slice(0, 4) <= '2026') {
    drawRow([
      { title: 'PIS - Débito Apuração Própria', value: 'R$' },
      { title: 'COFINS - Débito Apuração Própria', value: 'R$' },
      { title: 'Descrição Contrib. Sociais - Retidas', value: '-', span: 2 },
    ]);
  }
  blockLine();

  // ---------- Tributacao IBS / CBS ----------
  drawRow([
    { block: 'TRIBUTAÇÃO IBS / CBS' },
    { title: 'CST / cClassTrib', value: '-' },
    { title: 'Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF', value: '-', span: 2 },
  ]);
  drawRow([
    { title: 'Ajustes de Base de Cálculo', value: 'R$' },
    { title: 'Base de Cálculo Após Ajustes', value: 'R$' },
    { title: 'Red. Alíquota IBS / Red. Alíquota CBS', value: '% / % / %' },
    { title: 'Alíquota - IBS UF / IBS Mun', value: '% / %' },
  ]);
  drawRow([
    { title: 'Alíq. Efetiva Municipal - IBS', value: '%' },
    { title: 'Valor Apurado Municipal - IBS', value: 'R$' },
    { title: 'Alíq. Efetiva Estadual - IBS', value: '%' },
    { title: 'Valor Apurado Estadual - IBS', value: 'R$' },
  ]);
  drawRow([
    { title: 'Valor Total Apurado - IBS', value: 'R$' },
    { title: 'Alíquota - CBS', value: '%' },
    { title: 'Alíquota Efetiva - CBS', value: '%' },
    { title: 'Valor Total Apurado - CBS', value: 'R$' },
  ]);
  blockLine();

  // ---------- Valor total ----------
  drawRow([
    { block: 'VALOR TOTAL DA NFS-e' },
    { title: 'VALOR DA OPERAÇÃO / SERVIÇO', caps: true, value: money(values.service), bold: true },
    { title: 'Desconto Incondicionado', value: money(values.unconditionalDiscount) },
    { title: 'Desconto Condicionado', value: money(values.conditionalDiscount) },
  ]);
  const net = values.net || values.service;
  drawRow([
    { title: 'Total das Retenções (ISSQN / Federais)', value: money(values.totalWithheld || (withheld ? values.iss : undefined)) },
    { title: 'VALOR LÍQUIDO DA NFS-e', caps: true, value: money(net), bold: true },
    { title: 'Total do IBS/CBS', value: 'R$' },
    { title: 'VALOR LÍQUIDO DA NFS-e + IBS/CBS', caps: true, value: money(net), bold: true, shade: true },
  ]);
  blockLine();

  // ---------- Informacoes complementares ----------
  const notes = [];
  if (service.additionalInfo) notes.push(service.additionalInfo);
  if (tax.simplesTotalPercent) {
    notes.push(`Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012: Alíquota no Simples Nacional: ${percent(tax.simplesTotalPercent)}`);
  }
  if (tax.simplesOption === '2' || tax.simplesOption === '3') {
    notes.push('Documento emitido por ME ou EPP optante pelo Simples Nacional. ISSQN e tributos federais recolhidos no DAS.');
  }
  const infoTop = y;
  shade(LEFT, y, WIDTH, NOTE_ROW);
  text('INFORMAÇÕES COMPLEMENTARES', LEFT + 2.5, y + 4, { size: 7, font: bold });
  const noteLines = notes.flatMap((note) => wrap(regular, 7, note, WIDTH - 5));
  noteLines.forEach((line, i) => text(line, LEFT + 2.5, infoTop + NOTE_ROW + 4 + i * 9, { size: 7 }));

  // O espaco livre fica com a descricao e as informacoes complementares (item 2.3 da NT).
  const footerH = 1.0 * CM;
  const bottom = PAGE_H - 0.30 * CM - footerH;
  const infoMin = Math.max(2.0 * CM, NOTE_ROW + 8 + noteLines.length * 9);
  // Descricao do servico desenhada agora (depois de saber o espaco).
  descLines.forEach((line, i) => text(line, LEFT + 2.5, descBodyTop + i * 9, { size: 7 }));
  y = Math.max(infoTop + infoMin, bottom);
  hline(y);

  // ---------- Rodape AcademyHub ----------
  const footTop = y + 5;
  let footX = LEFT + 5;
  if (ACADEMYHUB_LOGO) {
    const logo = await pdf.embedPng(ACADEMYHUB_LOGO);
    const h = 0.62 * CM;
    const w = (logo.width / logo.height) * h;
    page.drawImage(logo, { x: footX, y: PAGE_H - footTop - h, width: w, height: h });
    footX += w + 5;
  }
  const when = preview
    ? `Prévia gerada pelo sistema AcademyHub em ${brasiliaNow(generatedAt)}`
    : `NFS-e emitida pelo sistema AcademyHub em ${formatDateTime(data.processedAt || data.issuedAt, { seconds: false }).replace(' ', ' às ')}`;
  text('AcademyHub', footX, footTop + 1, { size: 8.5, font: bold, color: BRAND });
  text(when, footX, footTop + 11, { size: 6.5, color: MUTED });
  const consult = preview ? 'Conferência antes da emissão. Este documento não substitui a NFS-e.' : 'Consulta pública: www.nfse.gov.br/ConsultaPublica';
  const consultW = regular.widthOfTextAtSize(safe(consult), 6.5);
  text(consult, LEFT + WIDTH - consultW - 5, footTop + 11, { size: 6.5, color: MUTED });

  // Borda da pagina (1 pt).
  page.drawRectangle({
    x: LEFT, y: PAGE_H - (y + footerH), width: WIDTH, height: y + footerH - 0.30 * CM, borderColor: BLACK, borderWidth: 1,
  });

  const stamp = (value, color) => {
    const size = 64;
    const w = bold.widthOfTextAtSize(value, size);
    const angle = 35;
    const rad = (angle * Math.PI) / 180;
    page.drawText(safe(value), {
      x: PAGE_W / 2 - (w / 2) * Math.cos(rad), y: PAGE_H / 2 - (w / 2) * Math.sin(rad), size, font: bold, color, opacity: 0.13, rotate: degrees(angle),
    });
  };
  if (canceled) stamp('CANCELADA', RED);
  else if (preview) stamp('PRÉVIA', BRAND);

  return Buffer.from(await pdf.save());
}

module.exports = { render, extract, PUBLIC_QUERY_URL };
