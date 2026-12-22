const https = require('https');
const zlib = require('zlib');

/**
 * Cliente da API Sefin Nacional (Emissor Nacional da NFS-e) e do ADN, com
 * autenticacao mutua (mTLS) pelo certificado A1 da escola. A verificacao TLS
 * do servidor fica sempre ligada.
 *
 * "Homologacao" no Sistema Nacional e a Producao Restrita (tpAmb = 2).
 */
const ENVIRONMENTS = {
  production: {
    tpAmb: 1,
    sefin: 'https://sefin.nfse.gov.br/SefinNacional',
    adn: 'https://adn.nfse.gov.br',
    // Endpoints novos da NT 009: so aceitam o leiaute 1.02.
    v2: { sefin: 'https://sefin.nfse.gov.br/v2', adn: 'https://adn.nfse.gov.br/v2' },
  },
  homologation: {
    tpAmb: 2,
    sefin: 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
    adn: 'https://adn.producaorestrita.nfse.gov.br',
  },
};

class SefinError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'SefinError';
    this.code = 'FISCAL_SEFIN_ERROR';
    this.status = status;
    this.body = body;
  }
}

const toGzipBase64 = (xml) => zlib.gzipSync(Buffer.from(xml, 'utf8')).toString('base64');

/**
 * Desembrulha o XML devolvido pela API. Observado em producao: as vezes vem
 * Base64(GZip(xml)), as vezes Base64(Base64(GZip(xml))).
 */
function decodeXml(content) {
  let current = String(content || '').trim();
  for (let layer = 0; layer < 4; layer += 1) {
    if (current.startsWith('<')) return current;
    const bytes = Buffer.from(current, 'base64');
    current = (bytes[0] === 0x1f && bytes[1] === 0x8b ? zlib.gunzipSync(bytes) : bytes).toString('utf8').trim();
  }
  if (current.startsWith('<')) return current;
  throw new Error('Não foi possível ler o XML devolvido pela Receita.');
}

/** A API devolve erro ora em `erro`, ora em `erros`. */
function errorsOf(json) {
  if (!json) return [];
  const list = json.erros || json.Erros || (json.erro ? [json.erro] : []);
  return (Array.isArray(list) ? list : [list]).map((item) => ({
    code: item?.codigo || item?.Codigo || '',
    message: [item?.descricao || item?.Descricao, item?.complemento || item?.Complemento].filter(Boolean).join(' — '),
  }));
}

/** Erro em formato que errorsOf nao conhece: mostra o que a Receita disse. */
function withFallback(errors, json, body) {
  if (errors.some((item) => item.code || item.message)) return errors;
  const detail = json?.mensagem || json?.message || json?.title
    || (json?.errors && JSON.stringify(json.errors))
    || String(body || '').replace(/\s+/g, ' ').trim();
  return detail ? [{ code: '', message: String(detail).slice(0, 500) }] : errors;
}

function parseJson(body) {
  try { return JSON.parse(body); } catch (_) { return undefined; }
}

class SefinClient {
  /**
   * @param {{ keyPem: string, chainPem: string }} certificate
   * @param {'production'|'homologation'} environment
   * @param {{ request?: Function, timeoutMs?: number }} options request injetavel para testes
   */
  constructor(certificate, environment, options = {}) {
    const urls = ENVIRONMENTS[environment];
    if (!urls) throw new Error(`Ambiente inválido: ${environment}`);
    // Producao no leiaute 1.02 vai para os endpoints /v2; a Producao Restrita
    // aceita 1.02 no mesmo /SefinNacional.
    this.urls = options.layout === '1.02' && urls.v2 ? { ...urls, ...urls.v2 } : urls;
    this.timeoutMs = options.timeoutMs || 60000;
    this.request = options.request || null;
    this.agent = options.request ? null : new https.Agent({ key: certificate.keyPem, cert: certificate.chainPem, keepAlive: false });
  }

  close() {
    this.agent?.destroy();
  }

  send(method, url, json, accept = 'application/json') {
    if (this.request) return this.request(method, url, json, accept);
    const body = json === undefined ? undefined : JSON.stringify(json);
    return new Promise((resolve, reject) => {
      const req = https.request(url, {
        method,
        agent: this.agent,
        timeout: this.timeoutMs,
        headers: {
          Accept: accept,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          resolve({ status: res.statusCode || 0, body: bytes.toString('utf8'), bytes });
        });
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error('A Receita não respondeu a tempo.'), { code: 'FISCAL_TIMEOUT' })));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  /** HEAD /dps/{id}: a DPS ja virou nota? (evita duplicidade) */
  async dpsProcessed(dpsId) {
    const r = await this.send('HEAD', `${this.urls.sefin}/dps/${dpsId}`);
    if (r.status === 200) return true;
    if (r.status === 404) return false;
    throw new SefinError(`Não foi possível verificar a DPS (HTTP ${r.status}).`, r.status, r.body);
  }

  /** GET /dps/{id}: chave de acesso da nota gerada a partir da DPS. */
  async accessKeyByDps(dpsId) {
    const r = await this.send('GET', `${this.urls.sefin}/dps/${dpsId}`);
    if (r.status === 404) return undefined;
    const json = parseJson(r.body);
    if (r.status !== 200 || !json) throw new SefinError(`Não foi possível consultar a DPS (HTTP ${r.status}).`, r.status, r.body);
    return json.chaveAcesso;
  }

  /** GET /nfse/{chave}: XML completo da nota. */
  async getNfse(accessKey) {
    const r = await this.send('GET', `${this.urls.sefin}/nfse/${accessKey}`);
    const json = parseJson(r.body);
    if (r.status !== 200 || !json?.nfseXmlGZipB64) {
      throw new SefinError(`Não foi possível consultar a nota (HTTP ${r.status}).`, r.status, r.body);
    }
    return { accessKey: json.chaveAcesso || accessKey, xml: decodeXml(json.nfseXmlGZipB64) };
  }

  /** POST /nfse: envia a DPS assinada. */
  async issue(signedDpsXml) {
    const r = await this.send('POST', `${this.urls.sefin}/nfse`, { dpsXmlGZipB64: toGzipBase64(signedDpsXml) });
    const json = parseJson(r.body);
    if (r.status === 201 && json?.chaveAcesso && json?.nfseXmlGZipB64) {
      return { ok: true, accessKey: json.chaveAcesso, xml: decodeXml(json.nfseXmlGZipB64), alerts: errorsOf({ erros: json.alertas }) };
    }
    if (!json) throw new SefinError(`Resposta inesperada da Receita (HTTP ${r.status}).`, r.status, r.body);
    return { ok: false, status: r.status, errors: withFallback(errorsOf(json), json, r.body) };
  }

  /** POST /nfse/{chave}/eventos: registra um evento (cancelamento). */
  async registerEvent(accessKey, signedEventXml) {
    const r = await this.send('POST', `${this.urls.sefin}/nfse/${accessKey}/eventos`, {
      pedidoRegistroEventoXmlGZipB64: toGzipBase64(signedEventXml),
    });
    const json = parseJson(r.body);
    const content = json?.eventoXmlGZipB64 || json?.eventos?.[0]?.arquivoXml;
    if ((r.status === 200 || r.status === 201) && content) return { ok: true, xml: decodeXml(content) };
    if (!json) throw new SefinError(`Resposta inesperada da Receita (HTTP ${r.status}).`, r.status, r.body);
    return { ok: false, status: r.status, errors: withFallback(errorsOf(json), json, r.body) };
  }

  /** GET /nfse/{chave}/eventos/{codigo}/1: evento ja registrado (idempotencia do cancelamento). */
  async getEvent(accessKey, code) {
    const r = await this.send('GET', `${this.urls.sefin}/nfse/${accessKey}/eventos/${code}/1`);
    if (r.status === 404) return undefined;
    const json = parseJson(r.body);
    const content = json?.eventoXmlGZipB64 || json?.eventos?.[0]?.arquivoXml;
    if (r.status !== 200 || !content) return undefined;
    return decodeXml(content);
  }

  /**
   * ADN: lote (ate 50) de documentos do CNPJ — NFS-e emitidas/recebidas e
   * eventos — a partir do NSU informado. Somente leitura. [] = nada novo.
   */
  async distribution(cnpj, fromNsu) {
    const r = await this.send('GET', `${this.urls.adn}/contribuintes/DFe/${fromNsu}?cnpjConsulta=${cnpj}&lote=true`);
    if (r.status === 404 || r.status === 204) return [];
    const json = parseJson(r.body);
    if (json?.StatusProcessamento === 'NENHUM_DOCUMENTO_LOCALIZADO') return [];
    if (r.status !== 200 || !json) {
      const detail = errorsOf(json).map((e) => [e.code, e.message].filter(Boolean).join(' ')).join('; ');
      throw new SefinError(`Não foi possível consultar as notas na Receita (HTTP ${r.status})${detail ? `: ${detail}` : ''}.`, r.status, r.body);
    }
    return (json.LoteDFe || []).map((doc) => ({
      nsu: Number(doc.NSU),
      accessKey: doc.ChaveAcesso,
      type: String(doc.TipoDocumento || '').toUpperCase(),
      xml: doc.ArquivoXml ? decodeXml(doc.ArquivoXml) : '',
    }));
  }

  /**
   * Convenio do municipio com o Sistema Nacional neste ambiente.
   * true / false / null (nao foi possivel apurar).
   */
  async cityAgreement(cityCode) {
    const r = await this.send('GET', `${this.urls.adn}/parametrizacao/${cityCode}/convenio`);
    if (r.status === 404) return false;
    const flag = parseJson(r.body)?.parametrosConvenio?.aderenteAmbienteNacional;
    return r.status === 200 && flag !== undefined ? flag === 1 : null;
  }
}

module.exports = { SefinClient, SefinError, ENVIRONMENTS, decodeXml, toGzipBase64 };
