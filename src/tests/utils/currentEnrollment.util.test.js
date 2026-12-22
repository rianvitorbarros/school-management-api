const test = require('node:test');
const assert = require('node:assert/strict');
const { pickCurrentEnrollment } = require('../../api/utils/currentEnrollment.util');

test('a pré-matrícula do próximo ano não vira a matrícula atual antes da hora', () => {
  const current = { id: 'a', academicYear: 2026, enrollmentDate: '2026-01-15' };
  const next = { id: 'b', academicYear: 2027, enrollmentDate: '2026-12-22' };
  assert.equal(pickCurrentEnrollment([next, current], 2026), current);
  assert.equal(pickCurrentEnrollment([current, next], 2027), next);
});

test('sem matrícula no ano corrente, usa a mais recente ou a próxima futura', () => {
  const old = { academicYear: 2024 };
  const last = { academicYear: 2025 };
  assert.equal(pickCurrentEnrollment([old, last], 2026), last);
  const future = { academicYear: 2027 };
  assert.equal(pickCurrentEnrollment([{ academicYear: 2028 }, future], 2026), future);
  assert.equal(pickCurrentEnrollment([], 2026), null);
});
