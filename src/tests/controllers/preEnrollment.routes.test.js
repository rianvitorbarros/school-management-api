const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'segredo-de-teste';
const appEmitter = require('../../loaders/eventEmitter');
const service = require('../../api/services/preEnrollment.service');
const reEnrollmentService = require('../../api/services/reEnrollment.service');
const routes = require('../../api/routes/reEnrollment.routes');

const tokenFor = (role, extra = {}) => jwt.sign({ id: '507f1f77bcf86cd799439011', school_id: 'escola-do-token', role, ...extra }, process.env.JWT_SECRET);

async function withServer(run) {
  const app = express().use(express.json()).use('/api', routes);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = async (method, path, role, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { 'content-type': 'application/json', ...(role ? { authorization: `Bearer ${tokenFor(role)}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  try { await run(call); } finally { await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }); }
}

test('professor, financeiro e aluno não gerenciam rematrícula; sem token é 401', async (t) => {
  const never = () => { throw new Error('não deveria chegar ao serviço'); };
  t.mock.method(service, 'confirm', never);
  t.mock.method(service, 'cancel', never);
  t.mock.method(reEnrollmentService, 'approveRequest', never);
  t.mock.method(reEnrollmentService, 'rejectRequest', never);
  t.mock.method(reEnrollmentService, 'effectivateRequest', never);
  await withServer(async (call) => {
    assert.equal((await call('PUT', '/pre-enrollments/1', null, {})).status, 401);
    for (const role of ['Professor', 'Financeiro', 'student']) {
      for (const [method, path] of [
        ['GET', '/pre-enrollments/1'], ['GET', '/pre-enrollments/1/options'], ['PUT', '/pre-enrollments/1'], ['POST', '/pre-enrollments/1/cancel'],
        ['POST', '/re-enrollment-requests/1/approve'], ['POST', '/re-enrollment-requests/1/reject'], ['POST', '/re-enrollment-requests/1/effectivate'],
      ]) assert.equal((await call(method, path, role, method === 'GET' ? null : {})).status, 403, `${role} ${path}`);
    }
  });
});

test('escola, autor e permissão vêm do token, nunca do corpo; pais não são avisados', async (t) => {
  const calls = [];
  const events = [];
  t.mock.method(service, 'confirm', async (input) => { calls.push(input); return { changed: true, state: 'APPROVED', targetYear: 2027, student: { id: '1' } }; });
  t.mock.method(appEmitter, 'emit', (name, payload) => { events.push([name, payload]); return true; });
  await withServer(async (call) => {
    const forged = { targetYear: 2027, targetClassId: 'c', schoolId: 'outra', actorId: 'outro', canChooseOtherGrade: true };
    assert.equal((await call('PUT', '/pre-enrollments/1', 'Secretaria', forged)).status, 200);
    assert.equal((await call('PUT', '/pre-enrollments/1', 'Coordenador', forged)).status, 200);
  });
  assert.deepEqual(calls.map((item) => [item.schoolId, item.actorId, item.canChooseOtherGrade]), [
    ['escola-do-token', '507f1f77bcf86cd799439011', false], ['escola-do-token', '507f1f77bcf86cd799439011', true],
  ]);
  const names = events.map(([name]) => name).filter((name) => name.startsWith('re_enrollment'));
  assert.deepEqual(names, ['re_enrollment:updated', 're_enrollment:updated']);
});
