const mongoose = require('mongoose');

// Mesma colecao usada pela aprovacao de matriculas web: tudo que ocupa vaga na
// escola passa por uma unica fila.
const COLLECTION = 'registration_approval_locks';
const LEASE_MS = 5 * 60 * 1000;
const RETRY_MS = 150;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function busyError() {
  return Object.assign(new Error('Outra operação de matrícula está em andamento. Tente novamente.'), {
    statusCode: 409, code: 'ENROLLMENT_LOCKED',
  });
}

/** Reserva a escola. A reserva expira sozinha se o processo cair. */
async function acquireEnrollmentLock(schoolId, { waitMs = 0 } = {}) {
  const token = new mongoose.Types.ObjectId().toString();
  const deadline = Date.now() + waitMs;
  for (;;) {
    const now = new Date();
    try {
      await mongoose.connection.collection(COLLECTION).updateOne(
        { _id: String(schoolId), expiresAt: { $lte: now } },
        { $set: { token, expiresAt: new Date(now.getTime() + LEASE_MS) } },
        { upsert: true }
      );
      return token;
    } catch (error) {
      if (error.code !== 11000) throw error;
      if (Date.now() >= deadline) throw busyError();
      await wait(RETRY_MS);
    }
  }
}

async function releaseEnrollmentLock(schoolId, token) {
  await mongoose.connection.collection(COLLECTION)
    .deleteOne({ _id: String(schoolId), token }).catch(() => {});
}

/** Executa uma operacao de vaga por vez na escola, esperando a anterior. */
async function withEnrollmentLock(schoolId, run) {
  const token = await acquireEnrollmentLock(schoolId, { waitMs: 8000 });
  try {
    return await run();
  } finally {
    await releaseEnrollmentLock(schoolId, token);
  }
}

module.exports = { acquireEnrollmentLock, releaseEnrollmentLock, withEnrollmentLock };
