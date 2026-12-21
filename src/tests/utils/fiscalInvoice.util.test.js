const test = require('node:test');
const assert = require('node:assert/strict');

const util = require('../../api/utils/fiscalInvoice.util');

const VALID_CPF = '529.982.247-25';
const VALID_CNPJ = '11.222.333/0001-81';

test('categoria vem do campo ou e deduzida da descricao', () => {
  assert.equal(util.inferInvoiceCategory({ category: 'uniform', description: 'Mensalidade' }), 'uniform');
  assert.equal(util.inferInvoiceCategory({ description: 'Mensalidade Novembro - Ana' }), 'tuition');
  assert.equal(util.inferInvoiceCategory({ description: 'Taxa de Rematrícula 2027' }), 'enrollment');
  assert.equal(util.inferInvoiceCategory({ description: 'Acordo - Ana' }), 'negotiation');
  assert.equal(util.inferInvoiceCategory({ description: 'qualquer', paymentMethod: 'negotiation' }), 'negotiation');
  assert.equal(util.inferInvoiceCategory({ description: 'Material didático 2026' }), 'material');
  assert.equal(util.inferInvoiceCategory({ description: 'Passeio ao parque' }), 'event');
  assert.equal(util.inferInvoiceCategory({ description: 'Cobrança avulsa' }), 'other');
});

test('competencia usa o vencimento no horario de Brasilia', () => {
  // 01/12 01:00 UTC ainda e 30/11 no Brasil.
  assert.equal(util.competenceOf({ dueDate: new Date('2026-12-01T01:00:00Z') }), '2026-11');
  assert.equal(util.competenceOf({ dueDate: new Date('2026-12-10T12:00:00Z') }), '2026-12');
  assert.equal(util.competenceLabel('2026-03'), 'março/2026');
});

test('valor da nota: desconto, juros e pagamento pelo gateway', () => {
  assert.deepEqual(util.computeAmounts({ value: 85000 }), {
    amountCents: 85000, originalAmountCents: 85000, discountCents: 0, lateFeesCents: 0,
  });
  assert.deepEqual(util.computeAmounts({ value: 90000, paidAmount: 85000 }), {
    amountCents: 85000, originalAmountCents: 90000, discountCents: 5000, lateFeesCents: 0,
  });
  assert.equal(util.computeAmounts({ value: 85000, paidAmount: 87000 }).amountCents, 87000);
  assert.equal(util.computeAmounts({ value: 85000, paidAmount: 87000 }, { includeLateFees: false }).amountCents, 85000);
});

test('texto da nota troca as etiquetas e cita o desconto', () => {
  const text = util.renderDescription(null, {
    categoryLabel: 'mensalidade',
    competenceLabel: 'novembro/2026',
    studentName: 'Ana Clara',
    className: '2º Ano A',
    academicYear: 2026,
    discountCents: 5000,
    showDiscounts: true,
  });
  assert.equal(
    text,
    'Prestação de serviços educacionais referente à mensalidade de novembro/2026 do(a) aluno(a) Ana Clara, 2º Ano A, ano letivo 2026. Desconto concedido: R$ 50,00.'
  );
  assert.equal(util.renderDescription('Mensalidade {mes_ano} {desconhecida}', { competenceLabel: 'maio/2026' }), 'Mensalidade maio/2026 {desconhecida}');
  assert.equal(util.formatBRL(123456789), 'R$ 1.234.567,89');
});

test('validacao de CPF e CNPJ', () => {
  assert.equal(util.isValidCpf(VALID_CPF), true);
  assert.equal(util.isValidCpf('111.111.111-11'), false);
  assert.equal(util.isValidCpf('529.982.247-24'), false);
  assert.equal(util.isValidCnpj(VALID_CNPJ), true);
  assert.equal(util.isValidCnpj('11.222.333/0001-80'), false);
});

test('pendencias do tomador', () => {
  assert.equal(util.evaluateTaker(null)[0].code, 'TAKER_MISSING');
  const complete = {
    name: 'Maria', cpf: VALID_CPF, email: 'm@x.com',
    address: { street: 'Rua A', neighborhood: 'Centro', city: 'Parauapebas', state: 'PA', zipCode: '68515000' },
  };
  assert.deepEqual(util.evaluateTaker(complete), []);
  const codes = util.evaluateTaker({ name: 'Maria', cpf: '', address: { street: 'Rua A', neighborhood: 'Centro', city: 'X', state: 'PA', zipCode: '' } })
    .map((issue) => issue.code);
  assert.deepEqual(codes, ['TAKER_CPF_MISSING', 'TAKER_ZIPCODE_MISSING']);
  assert.equal(util.takerWarnings({ ...complete, email: '' })[0].code, 'TAKER_EMAIL_MISSING');
});

test('checklist de configuracao', () => {
  const empty = util.buildReadiness({});
  assert.equal(empty.totalCount, 10);
  assert.equal(empty.canIssueSimulation, false);
  assert.equal(empty.canIssueProduction, false);

  const school = {
    legalName: 'Escola Teste Ltda',
    cnpj: VALID_CNPJ,
    municipalRegistration: '123',
    address: { street: 'Rua A', city: 'Parauapebas', state: 'PA', zipCode: '68515-000' },
    fiscalConfig: {
      provider: 'national',
      issuer: { ibgeCityCode: '1505536' },
      taxation: { taxRegime: 'simples_nacional', serviceListItem: '8.01', nationalTaxCode: '080101', issRate: 2 },
      numbering: { nextNumber: 10 },
      certificate: { validUntil: new Date(Date.now() + 86400000), taxId: '11222333000181' },
    },
  };
  const full = util.buildReadiness(school);
  assert.equal(full.doneCount, 10);
  assert.equal(full.canIssueProduction, true);

  const otherCnpj = util.buildReadiness({ ...school, fiscalConfig: { ...school.fiscalConfig, certificate: { validUntil: new Date(Date.now() + 86400000), taxId: '99999999000191' } } });
  assert.equal(otherCnpj.items.find((item) => item.key === 'certificate').done, false);
  assert.equal(util.buildReadiness({ legalName: 'X', cnpj: VALID_CNPJ }).canIssueSimulation, true);

  // Sem codigo IBGE digitado: vale o da cidade/UF do endereco.
  const derived = util.buildReadiness({ ...school, fiscalConfig: { ...school.fiscalConfig, issuer: {} } });
  assert.equal(derived.items.find((item) => item.key === 'issuer_address').done, true);
  // Codigo digitado errado: a cidade do endereco corrige.
  const wrong = util.buildReadiness({ ...school, fiscalConfig: { ...school.fiscalConfig, issuer: { ibgeCityCode: '1234567' } } });
  assert.equal(wrong.items.find((item) => item.key === 'issuer_address').done, true);
  const { schoolCityCode } = require('../../api/gateways/fiscal/national/ibge');
  assert.equal(schoolCityCode({ ...school, fiscalConfig: { issuer: { ibgeCityCode: '1234567' } } }), '1505536');
  assert.equal(schoolCityCode({ address: { city: 'Cidade Inexistente', state: 'PA' }, fiscalConfig: { issuer: { ibgeCityCode: '1505536' } } }), '1505536');
  const unknownCity = util.buildReadiness({ ...school, address: { ...school.address, city: 'Cidade Inexistente' }, fiscalConfig: { ...school.fiscalConfig, issuer: {} } });
  assert.equal(unknownCity.items.find((item) => item.key === 'issuer_address').done, false);
});
