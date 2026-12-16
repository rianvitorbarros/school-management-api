// Generates the link-preview image (og:image) shared on WhatsApp for the
// public re-enrollment link. One 1000x1000 JPEG per school (logo + name),
// plus a generic version when the school cannot be resolved.
const path = require('path');
const axios = require('axios');
const mongoose = require('mongoose');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');
const School = require('../models/school.model');

const ASSETS = path.join(__dirname, '..', '..', '..', 'assets', 'public-re-enrollment');
const SIZE = 1000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const RAINBOW = ['#2E3192', '#00A651', '#FFD400', '#F7941D', '#ED1C24'];
const ARCS = ['#00A651', '#FFD400', '#F7941D', '#4F6BFF'];

let fontsReady = false;
let staticImages = null;
const cache = new Map();

// Illustrated art per year, with the top-left left empty for the school's
// logo and name. Years without art fall back to the drawn layout below.
const ART = { 2027: 'rematricula_2027_base.jpg' };
const ART_SIZE = 1080;
const artImages = new Map();

function loadArt(year) {
  const file = ART[year];
  if (!file) return null;
  if (!artImages.has(year)) artImages.set(year, loadImage(path.join(ASSETS, file)));
  return artImages.get(year);
}

function ensureFonts() {
  if (fontsReady) return;
  GlobalFonts.registerFromPath(path.join(ASSETS, 'fonts', 'baloo-2-latin-800-normal.woff2'), 'RematBaloo');
  GlobalFonts.registerFromPath(path.join(ASSETS, 'fonts', 'inter-latin-800-normal.woff2'), 'RematInter800');
  GlobalFonts.registerFromPath(path.join(ASSETS, 'fonts', 'inter-latin-700-normal.woff2'), 'RematInter700');
  fontsReady = true;
}

async function loadStatic() {
  if (!staticImages) {
    staticImages = Promise.all([
      loadImage(path.join(ASSETS, 'coruja_lapis.png')),
      loadImage(path.join(ASSETS, 'academyhub_hat.svg')),
    ]).then(([owl, hat]) => ({ owl, hat }));
  }
  return staticImages;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapLines(ctx, text, maxWidth) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (!current || ctx.measureText(candidate).width <= maxWidth) current = candidate;
    else { lines.push(current); current = word; }
  }
  if (current) lines.push(current);
  return lines;
}

// Finds a font size that keeps the school name within 3 lines.
function fitSchoolName(ctx, name) {
  for (const size of [40, 36, 32, 28]) {
    ctx.font = `${size}px RematBaloo`;
    const lines = wrapLines(ctx, name, 360);
    if (lines.length <= 3) return { size, lines };
    if (size === 28) {
      const kept = lines.slice(0, 3);
      let last = `${kept[2]}…`;
      while (ctx.measureText(last).width > 360 && last.length > 2) last = `${last.slice(0, -2).trimEnd()}…`;
      kept[2] = last;
      return { size, lines: kept };
    }
  }
  return { size: 28, lines: [] };
}

// With .lean() the logo comes as a BSON Binary, which the canvas cannot read.
function toBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data.buffer instanceof Uint8Array) return Buffer.from(data.buffer);
  if (data instanceof Uint8Array) return Buffer.from(data);
  return null;
}

async function fetchSchoolLogo(school) {
  try {
    const stored = toBuffer(school?.logo?.data);
    if (stored?.length) return await loadImage(stored);
    if (school?.logoUrl && /^https?:\/\//i.test(school.logoUrl)) {
      const response = await axios.get(school.logoUrl, { responseType: 'arraybuffer', timeout: 4000, maxContentLength: 5 * 1024 * 1024 });
      return await loadImage(Buffer.from(response.data));
    }
  } catch (_) { /* a broken logo never blocks the preview */ }
  return null;
}

function drawArcs(ctx) {
  ctx.save();
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 26;
  ARCS.forEach((color, index) => {
    const diameter = 520 - index * 56;
    const offset = index * 28;
    const left = SIZE + 200 - offset - diameter;
    const top = -230 + offset;
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.arc(left + diameter / 2, top + diameter / 2, diameter / 2 - 13, 0, Math.PI * 2);
    ctx.stroke();
  });
  ctx.restore();
}

function drawBrandPill(ctx, hat) {
  ctx.font = '24px RematInter800';
  const textWidth = ctx.measureText('AcademyHub').width;
  const width = 14 + 40 + 10 + textWidth + 22;
  const x = SIZE - 44 - width;
  const y = 36;
  ctx.fillStyle = 'rgba(255,255,255,0.95)';
  roundRect(ctx, x, y, width, 54, 27);
  ctx.fill();
  ctx.drawImage(hat, x + 14, y + 10, 40, 34);
  ctx.fillStyle = '#1E1E1E';
  ctx.textBaseline = 'middle';
  ctx.fillText('AcademyHub', x + 14 + 40 + 10, y + 28);
}

function drawCheckBadge(ctx, cx, cy) {
  ctx.fillStyle = '#047857';
  ctx.beginPath();
  ctx.arc(cx, cy, 22, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 3.4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(cx - 8, cy + 1);
  ctx.lineTo(cx - 2.5, cy + 6.5);
  ctx.lineTo(cx + 8.5, cy - 5.5);
  ctx.stroke();
}

function initialsOf(name) {
  return name.split(/\s+/).filter((part) => part.length > 2).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || name[0].toUpperCase();
}

async function renderArt({ art, schoolName, logo }) {
  const canvas = createCanvas(ART_SIZE, ART_SIZE);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(art, 0, 0, ART_SIZE, ART_SIZE);
  if (schoolName) {
    const R = 105;
    const cx = 64 + R;
    const cy = 64 + R;
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.beginPath(); ctx.arc(cx, cy, R + 12, 0, Math.PI * 2); ctx.fill();
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,20,0.45)';
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 10;
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    if (logo) {
      const scale = Math.min(170 / logo.width, 170 / logo.height);
      const w = logo.width * scale;
      const h = logo.height * scale;
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, R - 6, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(logo, cx - w / 2, cy - h / 2, w, h);
      ctx.restore();
    } else {
      ctx.fillStyle = '#26307A';
      ctx.font = '92px RematBaloo';
      ctx.textAlign = 'center';
      ctx.fillText(initialsOf(schoolName), cx, cy + 32);
      ctx.textAlign = 'left';
    }
    // The name sits under the logo, kept clear of the mascot's wing.
    let size = 36;
    let lines = [];
    for (size of [56, 50, 44, 40, 36]) {
      ctx.font = `${size}px RematBaloo`;
      lines = wrapLines(ctx, schoolName, 390);
      if (lines.length <= 3) break;
    }
    if (lines.length > 3) {
      lines = lines.slice(0, 3);
      let last = `${lines[2]}…`;
      while (ctx.measureText(last).width > 390 && last.length > 2) last = `${last.slice(0, -2).trimEnd()}…`;
      lines[2] = last;
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.shadowColor = 'rgba(0,0,30,0.55)';
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 4;
    let y = 64 + 2 * R + 30;
    for (const line of lines) {
      y += size;
      ctx.fillText(line, 64, y);
    }
  }
  return canvas.encode('jpeg', 88);
}

async function render({ schoolName = null, logo = null, academicYear = 2027 } = {}) {
  ensureFonts();
  const art = await loadArt(Number(academicYear));
  if (art) return renderArt({ art, schoolName, logo });
  const { owl, hat } = await loadStatic();
  const canvas = createCanvas(SIZE, SIZE);
  const ctx = canvas.getContext('2d');
  const isSchool = Boolean(schoolName);

  if (isSchool) {
    ctx.fillStyle = '#26307A';
  } else {
    const gradient = ctx.createLinearGradient(0, 0, 0, SIZE);
    gradient.addColorStop(0, '#1F4A85');
    gradient.addColorStop(1, '#2F64A3');
    ctx.fillStyle = gradient;
  }
  ctx.fillRect(0, 0, SIZE, SIZE);
  if (isSchool) drawArcs(ctx);
  drawBrandPill(ctx, hat);

  ctx.textBaseline = 'alphabetic';
  let cursor;
  if (isSchool) {
    const cx = 52 + 75;
    const cy = 64 + 75;
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    ctx.beginPath(); ctx.arc(cx, cy, 85, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath(); ctx.arc(cx, cy, 75, 0, Math.PI * 2); ctx.fill();
    if (logo) {
      const scale = Math.min(118 / logo.width, 118 / logo.height);
      const w = logo.width * scale;
      const h = logo.height * scale;
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, 72, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(logo, cx - w / 2, cy - h / 2, w, h);
      ctx.restore();
    } else {
      ctx.fillStyle = '#26307A';
      ctx.font = '64px RematBaloo';
      ctx.textAlign = 'center';
      ctx.fillText(initialsOf(schoolName), cx, cy + 22);
      ctx.textAlign = 'left';
    }
    const fitted = fitSchoolName(ctx, schoolName);
    ctx.font = `${fitted.size}px RematBaloo`;
    ctx.fillStyle = '#FFFFFF';
    cursor = 64 + 150 + 18;
    for (const line of fitted.lines) {
      cursor += fitted.size * 1.02;
      ctx.fillText(line, 52, cursor - fitted.size * 0.22);
    }
  } else {
    ctx.font = '28px RematInter800';
    ctx.fillStyle = '#FFFFFF';
    ctx.letterSpacing = '1.4px';
    cursor = 150;
    for (const line of ['PARA QUEM JÁ', 'ESTUDA NA ESCOLA']) {
      cursor += 36.4;
      ctx.fillText(line, 52, cursor - 8);
    }
    ctx.letterSpacing = '0px';
  }
  ctx.font = '172px RematBaloo';
  ctx.fillStyle = '#FFD400';
  ctx.fillText(String(academicYear), 48, cursor + 6 + 172 * 0.95 - 34);

  // White card with the headline.
  const card = { x: 40, y: 572, w: 920, h: 388 };
  ctx.save();
  ctx.shadowColor = 'rgba(10,15,50,0.35)';
  ctx.shadowBlur = 60;
  ctx.shadowOffsetY = 24;
  ctx.fillStyle = '#FFFFFF';
  roundRect(ctx, card.x, card.y, card.w, card.h, 44);
  ctx.fill();
  ctx.restore();
  if (isSchool) {
    ctx.save();
    roundRect(ctx, card.x, card.y, card.w, card.h, 44);
    ctx.clip();
    const stripe = card.w / RAINBOW.length;
    RAINBOW.forEach((color, index) => {
      ctx.fillStyle = color;
      ctx.fillRect(card.x + index * stripe, card.y + card.h - 18, stripe + 1, 18);
    });
    ctx.restore();
  }
  ctx.fillStyle = '#0F172A';
  ctx.font = '118px RematBaloo';
  ctx.fillText('Rematrícula', 92, 826);
  drawCheckBadge(ctx, 92 + 22, 880);
  ctx.fillStyle = '#334155';
  ctx.font = '32px RematInter700';
  ctx.textBaseline = 'middle';
  ctx.fillText('Garanta a vaga em 1 minuto, pelo link', 92 + 44 + 14, 881);

  // The mascot leans over the card, so it is drawn last.
  ctx.drawImage(owl, 432, 118, 560, 542);
  return canvas.encode('jpeg', 86);
}

async function imageForSchool(schoolId, academicYear = 2027) {
  const key = `${schoolId || 'generic'}:${academicYear}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.buffer;
  let school = null;
  if (schoolId && mongoose.isValidObjectId(schoolId)) {
    school = await School.findById(schoolId).select('name logoUrl +logo.data logo.contentType').lean();
  }
  const buffer = school
    ? await render({ schoolName: school.name, logo: await fetchSchoolLogo(school), academicYear })
    : await render({ academicYear });
  cache.set(key, { buffer, at: Date.now() });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return buffer;
}

module.exports = { render, imageForSchool, wrapLines, fetchSchoolLogo, toBuffer };
