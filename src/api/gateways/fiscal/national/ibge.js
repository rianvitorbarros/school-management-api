const municipalities = require('./municipios-ibge.json');

const digits = (value) => String(value || '').replace(/\D/g, '');
const normalize = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

// Indice "cidade|uf" -> codigo IBGE, montado uma vez.
let cityIndex = null;

/** Codigo IBGE (7 digitos) a partir do nome da cidade e da UF. */
function cityCodeOf(city, state) {
  if (!cityIndex) {
    cityIndex = new Map();
    Object.entries(municipalities).forEach(([code, [name, uf]]) => cityIndex.set(`${normalize(name)}|${uf.toLowerCase()}`, code));
  }
  return cityIndex.get(`${normalize(city)}|${String(state || '').trim().toLowerCase()}`) || null;
}

/**
 * Codigo IBGE da escola. A cidade/UF de Contato e Endereco manda: se ela for
 * encontrada na tabela do IBGE, vale o codigo dela (corrige um codigo digitado
 * errado). Se a cidade nao for reconhecida, vale o codigo informado.
 */
function schoolCityCode(school = {}) {
  const fromCity = cityCodeOf(school.address?.city, school.address?.state);
  if (fromCity) return fromCity;
  const informed = digits(school.fiscalConfig?.issuer?.ibgeCityCode);
  return informed.length === 7 ? informed : null;
}

module.exports = { cityCodeOf, schoolCityCode };
