const mongoose = require('mongoose');
const { Schema } = mongoose;

const classSnapshotSchema = new Schema({
  id: { type: String, default: null },
  name: { type: String, default: '' },
  level: { type: String, default: '' },
  grade: { type: String, default: '' },
  shift: { type: String, default: '' },
}, { _id: false });

// A escola pode pre-matricular um aluno sem responsavel cadastrado, sem periodo
// aberto ou antes de publicar a mensalidade. Pedidos dos pais exigem tudo.
function requiredForGuardians() { return this.origin !== 'SCHOOL'; }

const reEnrollmentRequestSchema = new Schema({
  school_id: { type: Schema.Types.ObjectId, ref: 'School', required: true, index: true },
  studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true, index: true },
  studentNameSnapshot: { type: String, required: true, trim: true },
  guardianId: { type: Schema.Types.ObjectId, ref: 'Tutor', required: requiredForGuardians, default: null, index: true },
  guardianNameSnapshot: { type: String, required: true, trim: true },
  currentEnrollmentId: { type: Schema.Types.ObjectId, ref: 'Enrollment', required: true, index: true },
  approvalEnrollmentId: { type: Schema.Types.ObjectId, ref: 'Enrollment', default: null },
  enrollmentCreatedAt: { type: Date, default: null },
  enrollmentCreatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  academicYearFrom: { type: Number, required: true },
  academicYearTo: { type: Number, required: true, index: true },
  currentClassId: { type: Schema.Types.ObjectId, ref: 'Class', required: true },
  currentClassSnapshot: { type: classSnapshotSchema, required: true },
  targetGradeName: { type: String, required: true, trim: true },
  targetLevelName: { type: String, required: true, trim: true },
  targetShiftName: { type: String, required: true, trim: true },
  targetClassId: { type: Schema.Types.ObjectId, ref: 'Class', default: null },
  targetClassSnapshot: { type: classSnapshotSchema, default: null },
  periodId: { type: Schema.Types.ObjectId, ref: 'ReEnrollmentPeriod', required: requiredForGuardians, default: null },
  financialStatusAtRequest: { type: String, enum: ['CLEAR', 'OVERDUE'], required: true },
  financialOverdueCountAtRequest: { type: Number, default: 0, min: 0 },
  monthlyFeeSnapshotCents: { type: Number, required: true, min: 0 },
  pricingAcademicYear: { type: Number, required: true },
  pricingVersionId: { type: Schema.Types.ObjectId, ref: 'AcademicMonthlyFeePlan', required: requiredForGuardians, default: null },
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'], default: 'PENDING', index: true },
  origin: { type: String, enum: ['GUARDIAN_PORTAL', 'PUBLIC_LINK', 'SCHOOL'], default: 'GUARDIAN_PORTAL' },
  reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  reviewedAt: { type: Date, default: null },
  rejectionReason: { type: String, trim: true, default: '' },
  notes: { type: String, trim: true, maxlength: 500, default: '' },
  // Preenchida quando a escola escolhe uma serie fora da progressao.
  gradeChangeReason: { type: String, trim: true, maxlength: 300, default: '' },
  cancelledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  cancelledAt: { type: Date, default: null },
  cancellationReason: { type: String, trim: true, maxlength: 300, default: '' },
}, { timestamps: true });

// Makes retries and double-clicks safe while still allowing a new request after rejection/cancellation.
reEnrollmentRequestSchema.index(
  { school_id: 1, studentId: 1, academicYearTo: 1 },
  { unique: true, partialFilterExpression: { status: 'PENDING' }, name: 'uniq_pending_reenrollment_per_student_year' }
);
reEnrollmentRequestSchema.index({ school_id: 1, status: 1, academicYearTo: 1, createdAt: -1 });

// Um pedido em analise ou aprovado por aluno e ano. Criado na subida da API
// (loaders/reEnrollmentIndexes), que so avisa se houver duplicados antigos.
const ACTIVE_REQUEST_INDEX = [
  { school_id: 1, studentId: 1, academicYearTo: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['PENDING', 'APPROVED'] } }, name: 'uniq_active_reenrollment_per_student_year' },
];

module.exports = mongoose.model('ReEnrollmentRequest', reEnrollmentRequestSchema);
module.exports.ACTIVE_REQUEST_INDEX = ACTIVE_REQUEST_INDEX;
