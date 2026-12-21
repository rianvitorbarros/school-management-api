const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
const QRCode = require('qrcode');

const municipalities = require('./municipios-ibge.json');
const { readTag, readAttr } = require('./dpsXml');

/**
 * DANFSe (documento auxiliar da NFS-e) gerado a partir do XML autorizado.
 * A API de PDF da Receita esta suspensa, entao o PDF e montado aqui com os
 * dados da propria nota e o QR Code da consulta publica.
 */
const PUBLIC_QUERY_URL = 'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=';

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
  if (!Number.isFinite(number)) return '-';
  return `R$ ${number.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

function formatDoc(value) {
  const d = String(value || '').replace(/\D/g, '');
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return value || '-';
}

function formatDateTime(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(String(value || ''));
  if (!m) return value || '-';
  return `${m[3]}/${m[2]}/${m[1]}${m[4] ? ` ${m[4]}:${m[5]}` : ''}`;
}

/** Dados que o PDF mostra, lidos do XML oficial (NFSe/infNFSe com a DPS dentro). */
function extract(xml) {
  const inf = section(xml, 'infNFSe');
  const infDps = section(inf, 'infDPS');
  const emit = section(inf, 'emit');
  const emitAddress = section(emit, 'enderNac');
  const taker = section(infDps, 'toma');
  const takerAddress = section(taker, 'end');
  const values = section(inf, 'valores');
  const id = readAttr(xml, 'infNFSe', 'Id') || '';
  return {
    accessKey: id.replace(/^NFS/, ''),
    number: readTag(inf, 'nNFSe'),
    processedAt: readTag(inf, 'dhProc'),
    issuedAt: readTag(infDps, 'dhEmi'),
    competence: readTag(infDps, 'dCompet'),
    dpsSeries: readTag(infDps, 'serie'),
    dpsNumber: readTag(infDps, 'nDPS'),
    environment: readTag(infDps, 'tpAmb') === '2' ? 2 : 1,
    issuer: {
      name: readTag(emit, 'xNome'),
      document: readTag(emit, 'CNPJ') || readTag(emit, 'CPF'),
      municipalRegistration: readTag(emit, 'IM'),
      address: [readTag(emitAddress, 'xLgr'), readTag(emitAddress, 'nro'), readTag(emitAddress, 'xBairro')].filter(Boolean).join(', '),
      city: cityName(readTag(emitAddress, 'cMun') || readTag(inf, 'cLocEmi')),
      zipCode: readTag(emitAddress, 'CEP'),
      email: readTag(emit, 'email'),
    },
    taker: {
      name: readTag(taker, 'xNome'),
      document: readTag(taker, 'CPF') || readTag(taker, 'CNPJ'),
      address: [readTag(takerAddress, 'xLgr'), readTag(takerAddress, 'nro'), readTag(takerAddress, 'xBairro')].filter(Boolean).join(', '),
      city: cityName(readTag(takerAddress, 'cMun')),
      zipCode: readTag(takerAddress, 'CEP'),
      email: readTag(taker, 'email'),
    },
    service: {
      nationalTaxCode: readTag(infDps, 'cTribNac'),
      nationalTaxDescription: readTag(inf, 'xTribNac'),
      description: readTag(infDps, 'xDescServ') || '',
      place: cityName(readTag(infDps, 'cLocPrestacao')),
    },
    taxation: {
      simplesOption: readTag(section(infDps, 'regTrib'), 'opSimpNac'),
      issRetention: readTag(infDps, 'tpRetISSQN'),
      issRate: readTag(infDps, 'pAliq'),
      municipalTaxCode: readTag(infDps, 'cTribMun'),
      nbsCode: readTag(infDps, 'cNBS'),
    },
    values: {
      service: readTag(infDps, 'vServ'),
      issBase: readTag(values, 'vBC'),
      issRate: readTag(values, 'pAliqAplic'),
      iss: readTag(values, 'vISSQN'),
      net: readTag(values, 'vLiq'),
    },
  };
}

/** Quebra o texto em linhas que cabem na largura. */
function wrap(font, size, value, width) {
  const lines = [];
  String(value || '').split('\n').forEach((paragraph) => {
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

// As fontes padrao do PDF so desenham WinAnsi; troca o que estiver fora.
const safe = (value) => String(value ?? '').replace(/[^\x20-\x7E\u00A0-\u00FF\n]/g, '?');

const SIMPLES_LABELS = {
  1: 'Não optante pelo Simples Nacional',
  2: 'Simples Nacional - MEI',
  3: 'Simples Nacional - ME/EPP',
};

async function render(xml, { canceled = false, preview = false } = {}) {
  const data = extract(xml);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`NFS-e ${data.number || ''}`);
  const page = pdf.addPage([595.28, 841.89]); // A4
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const margin = 36;
  const width = page.getWidth() - margin * 2;
  let y = page.getHeight() - margin;
  const gray = rgb(0.35, 0.38, 0.45);
  const dark = rgb(0.06, 0.09, 0.16);

  const draw = (value, x, top, size = 9, font = regular, color = dark) => {
    page.drawText(safe(value), { x, y: top, size, font, color });
  };

  if (preview) {
    // Previa: sem numero, sem chave e sem QR Code (a nota ainda nao existe).
    draw('PRÉVIA DA NFS-e', margin, y - 16, 18, bold);
    draw('Conferência antes da emissão - este documento não tem valor fiscal', margin, y - 32, 10, regular, gray);
    draw('Número da NFS-e: definido pela Receita ao emitir', margin, y - 52, 12, bold);
    draw(`Competência ${formatDateTime(data.competence)}  ·  DPS ${data.dpsSeries || '-'}/${data.dpsNumber || '-'}  ·  ${data.environment === 2 ? 'Ambiente de testes (Produção Restrita)' : 'Produção'}`, margin, y - 66, 8.5, regular, gray);
    y -= 86;
  } else {
    // Cabecalho com o QR Code da consulta publica.
    const qr = await QRCode.toBuffer(`${PUBLIC_QUERY_URL}${data.accessKey}`, { errorCorrectionLevel: 'M', margin: 0, width: 200 });
    const qrImage = await pdf.embedPng(qr);
    page.drawImage(qrImage, { x: margin + width - 72, y: y - 72, width: 72, height: 72 });
    draw('DANFSe', margin, y - 16, 18, bold);
    draw('Documento Auxiliar da Nota Fiscal de Serviço Eletrônica', margin, y - 32, 10, regular, gray);
    draw(`NFS-e nº ${data.number || '-'}`, margin, y - 52, 13, bold);
    draw(`Emitida em ${formatDateTime(data.processedAt || data.issuedAt)}  ·  Competência ${formatDateTime(data.competence)}  ·  DPS ${data.dpsSeries || '-'}/${data.dpsNumber || '-'}`, margin, y - 66, 8.5, regular, gray);
    y -= 86;
    draw('Chave de acesso', margin, y, 8, bold, gray);
    draw(data.accessKey.replace(/(\d{5})(?=\d)/g, '$1 '), margin, y - 12, 9.5, bold);
    draw('Consulte a autenticidade pelo QR Code ou pela chave de acesso em www.nfse.gov.br/ConsultaPublica', margin, y - 25, 7.5, regular, gray);
    y -= 40;
  }

  const box = (title, rows) => {
    const lineHeight = 12.5;
    const lines = rows.flatMap(([label, value]) => wrap(regular, 9, `${label}: ${value || '-'}`, width - 20).map((text, i) => ({ text, bold: i === 0 ? label : null })));
    const height = 22 + lines.length * lineHeight + 6;
    page.drawRectangle({ x: margin, y: y - height, width, height, borderColor: rgb(0.82, 0.85, 0.9), borderWidth: 0.8 });
    page.drawRectangle({ x: margin, y: y - 18, width, height: 18, color: rgb(0.95, 0.96, 0.97) });
    draw(title, margin + 10, y - 13, 9, bold);
    let cursor = y - 32;
    lines.forEach((line) => { draw(line.text, margin + 10, cursor, 9); cursor -= lineHeight; });
    y -= height + 10;
  };

  box('Prestador do serviço', [
    ['Nome / Razão social', data.issuer.name],
    ['CNPJ', formatDoc(data.issuer.document)],
    ['Inscrição municipal', data.issuer.municipalRegistration],
    ['Endereço', [data.issuer.address, data.issuer.city, data.issuer.zipCode && `CEP ${data.issuer.zipCode}`].filter(Boolean).join(' · ')],
  ]);
  box('Tomador do serviço', [
    ['Nome', data.taker.name],
    ['CPF / CNPJ', formatDoc(data.taker.document)],
    ['Endereço', [data.taker.address, data.taker.city, data.taker.zipCode && `CEP ${data.taker.zipCode}`].filter(Boolean).join(' · ')],
    ['E-mail', data.taker.email],
  ]);
  box('Serviço prestado', [
    ['Código de tributação nacional', [data.service.nationalTaxCode, data.service.nationalTaxDescription].filter(Boolean).join(' - ')],
    ['Local da prestação', data.service.place],
    ['Descrição', data.service.description],
  ]);
  if (preview) {
    const simples = SIMPLES_LABELS[data.taxation.simplesOption] || '-';
    box('Tributação (como será enviada à Receita)', [
      ['Regime', simples],
      ['ISS', data.taxation.simplesOption === '1'
        ? `alíquota ${data.taxation.issRate ? `${String(data.taxation.issRate).replace('.', ',')}%` : 'não informada'}`
        : 'recolhido no DAS do Simples Nacional (sem alíquota na nota)'],
      ['ISS retido pelo tomador', data.taxation.issRetention === '2' ? 'Sim' : 'Não'],
      ['Código NBS', data.taxation.nbsCode],
      ['Código de tributação municipal', data.taxation.municipalTaxCode],
    ]);
  }
  box('Valores', [
    ['Valor do serviço', money(data.values.service)],
    ['Base de cálculo do ISS', money(data.values.issBase)],
    ['Alíquota do ISS', data.values.issRate ? `${String(data.values.issRate).replace('.', ',')}%` : '-'],
    ['ISS', money(data.values.iss)],
    ['Valor líquido', money(data.values.net || data.values.service)],
  ]);

  const stamp = (text, color) => {
    page.drawText(text, {
      x: 90, y: 280, size: 46, font: bold, color, opacity: 0.18, rotate: degrees(35),
    });
  };
  if (preview) stamp('PRÉVIA', rgb(0.15, 0.3, 0.8));
  else if (data.environment === 2) stamp('SEM VALOR FISCAL', rgb(0.8, 0.1, 0.1));
  if (canceled) stamp('NFS-e CANCELADA', rgb(0.8, 0.1, 0.1));

  return Buffer.from(await pdf.save());
}

module.exports = { render, extract, PUBLIC_QUERY_URL };
