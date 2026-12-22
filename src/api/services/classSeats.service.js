const mongoose = require('mongoose');
const Enrollment = require('../models/enrollment.model');

const idOf = (value) => String(value?._id || value || '');

class ClassSeatsService {
  /**
   * Alunos com matricula ativa em cada turma. E a mesma conta das vagas
   * "sem matricula" do painel de ocupacao: aluno inativo nao ocupa vaga.
   */
  async occupied(schoolId, classIds, { exceptStudentId = null } = {}) {
    const ids = classIds.map((id) => new mongoose.Types.ObjectId(idOf(id)));
    if (!ids.length) return new Map();
    const rows = await Enrollment.aggregate([
      { $match: {
        school_id: new mongoose.Types.ObjectId(idOf(schoolId)),
        class: { $in: ids },
        status: 'Ativa',
        ...(exceptStudentId ? { student: { $ne: new mongoose.Types.ObjectId(idOf(exceptStudentId)) } } : {}),
      } },
      { $lookup: { from: 'students', localField: 'student', foreignField: '_id', pipeline: [{ $project: { isActive: 1 } }], as: 'person' } },
      { $match: { 'person.0': { $exists: true }, 'person.isActive': { $ne: false } } },
      { $group: { _id: '$class', total: { $sum: 1 } } },
    ]);
    return new Map(rows.map((row) => [idOf(row._id), row.total]));
  }

  /** Falha se a turma nao tem vaga para o aluno. Sem capacidade, nao ha limite. */
  async assertSeat({ schoolId, classDoc, studentId }) {
    if (!(classDoc.capacity > 0)) return;
    const total = (await this.occupied(schoolId, [classDoc._id], { exceptStudentId: studentId })).get(idOf(classDoc)) || 0;
    if (total < classDoc.capacity) return;
    throw Object.assign(
      new Error(`A turma ${classDoc.name} (${classDoc.shift}) está lotada: ${total} de ${classDoc.capacity} vagas ocupadas. Escolha outra turma.`),
      { statusCode: 409, code: 'TARGET_CLASS_FULL' }
    );
  }
}

module.exports = new ClassSeatsService();
