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
 * Codigo IBGE da escola: o informado na configuracao fiscal ou, se vazio, o
 * da cidade/UF do endereco cadastrado em Contato e Endereco.
 */
function schoolCityCode(school = {}) {
  const informed = digits(school.fiscalConfig?.issuer?.ibgeCityCode);
  if (informed.length === 7) return informed;
  return cityCodeOf(school.address?.city, school.address?.state);
}

module.exports = { cityCodeOf, schoolCityCode };
