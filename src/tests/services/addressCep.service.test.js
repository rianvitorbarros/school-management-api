const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Student = require('../../api/models/student.model');
const Tutor = require('../../api/models/tutor.model');
const studentService = require('../../api/services/student.service');
const tutorService = require('../../api/services/tutor.service');
const { keepStoredCep } = require('../../api/utils/address.util');

const schoolId = new mongoose.Types.ObjectId();
const base = { street: 'Rua A', neighborhood: 'Centro', city: 'Teste', state: 'PA' };

const makeTutor = () => new Tutor({
  fullName: 'Pai Exemplo', birthDate: '1985-05-20', gender: 'Masculino',
  nationality: 'Brasileira', cpf: '52998224725', school_id: schoolId,
  address: { ...base, cep: '68515-000' },
});

/** Devolve o que o findOne encontraria, com ou sem select/populate/lean. */
const query = (value) => {
  const chain = { select: () => chain, populate: () => chain, lean: () => chain, then: (ok, fail) => Promise.resolve(value).then(ok, fail) };
  return chain;
};

test('keepStoredCep: só mantém o CEP gravado quando ele não foi enviado', () => {
  const stored = { cep: '68515-000' };
  assert.equal(keepStoredCep(base, stored).cep, '68515-000');
  assert.equal(keepStoredCep({ ...base, zipCode: null }, stored).cep, '68515-000');
  assert.equal(keepStoredCep({ ...base, zipCode: '01001-000' }, stored).cep, '01001-000');
  assert.equal(keepStoredCep({ ...base, cep: '01001-000' }, stored).cep, '01001-000');
  assert.equal(keepStoredCep({ ...base, cep: '' }, stored).cep, '', 'apagar de propósito vale');
  assert.equal(keepStoredCep(base, undefined).cep, '');
  assert.equal(keepStoredCep(undefined, stored), undefined);
});

test('PUT do responsável sem CEP não apaga o CEP gravado', async (t) => {
  const tutor = makeTutor();
  t.mock.method(Tutor, 'findOne', () => query(tutor));
  t.mock.method(tutor, 'save', async () => tutor);

  await tutorService.updateTutor(tutor._id, { phoneNumber: '94 1', address: { ...base, street: 'Rua B' } }, schoolId);
  assert.equal(tutor.address.street, 'Rua B');
  assert.equal(tutor.address.cep, '68515-000');

  await tutorService.updateTutor(tutor._id, { address: { ...base, cep: '01001-000' } }, schoolId);
  assert.equal(tutor.address.cep, '01001-000');
});

test('PUT do aluno sem CEP mantém o CEP do aluno e o dos responsáveis', async (t) => {
  const tutor = makeTutor();
  let sent;
  t.mock.method(Tutor, 'findOne', () => query(tutor));
  t.mock.method(Tutor, 'updateMany', async () => ({}));
  t.mock.method(tutor, 'save', async () => tutor);
  t.mock.method(Student, 'findOne', () => query({ address: { ...base, cep: '68515-000' } }));
  t.mock.method(Student, 'findOneAndUpdate', (_, payload) => {
    sent = payload;
    return query({ _id: new mongoose.Types.ObjectId() });
  });

  await studentService.updateStudent(String(new mongoose.Types.ObjectId()), {
    address: { ...base, street: 'Rua C' },
    tutors: [{ _id: String(tutor._id), relationship: 'Pai', address: { ...base, zipCode: null } }],
  }, schoolId);

  assert.deepEqual(sent.address, { ...base, street: 'Rua C', cep: '68515-000' });
  assert.equal(tutor.address.cep, '68515-000');
});
