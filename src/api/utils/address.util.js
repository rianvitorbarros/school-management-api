const hasKey = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Endereco que vai substituir o gravado, sem perder o CEP.
 *
 * O endereco e trocado por inteiro a cada gravacao, e ha telas (e versoes
 * antigas do app) que nao mandam o campo "cep" ou o chamam de "zipCode". Sem
 * isto o CEP sumia e a nota fiscal passava a ser recusada. Quem manda "cep"
 * vazio esta apagando de proposito e e respeitado.
 */
function keepStoredCep(incoming, stored) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming;
  if (hasKey(incoming, 'cep') && (incoming.cep || !incoming.zipCode)) return incoming;
  return { ...incoming, cep: incoming.zipCode || stored?.cep || '' };
}

module.exports = { keepStoredCep };
