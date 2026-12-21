const fiscalConfigService = require('../services/fiscalConfig.service');
const fiscalDocumentService = require('../services/fiscalDocument.service');
const { formatApiError } = require('../utils/apiError');
const { getFiscalContext } = require('../utils/fiscalPermission.util');

function handle(fn, { manage = false, status = 200 } = {}) {
  return async (req, res) => {
    try {
      const context = getFiscalContext(req, { manage });
      const result = await fn(req, context, res);
      if (res.headersSent) return undefined;
      return res.status(status).json(result);
    } catch (error) {
      const { status: httpStatus, body } = formatApiError(error);
      if (httpStatus >= 500) console.error('[Fiscal] Erro inesperado:', error);
      return res.status(httpStatus).json(body);
    }
  };
}

module.exports = {
  getConfig: handle((req, ctx) => fiscalConfigService.getConfig(ctx.schoolId)),
  updateConfig: handle((req, ctx) => fiscalConfigService.updateConfig(ctx.schoolId, req.body, ctx.actorId), { manage: true }),
  uploadCertificate: handle((req, ctx) => fiscalConfigService.uploadCertificate(ctx.schoolId, req.body, ctx.actorId), { manage: true }),
  checkConnection: handle((req, ctx) => fiscalConfigService.checkConnection(ctx.schoolId), { manage: true }),
  issuedHistory: handle((req, ctx) => fiscalConfigService.issuedHistory(ctx.schoolId, { environment: req.query.environment }), { manage: true }),
  removeCertificate: handle((req, ctx) => fiscalConfigService.removeCertificate(ctx.schoolId), { manage: true }),

  preview: handle((req, ctx) => fiscalDocumentService.preview(ctx.schoolId, req.body, { canManage: ctx.canManage })),
  previewPdf: handle(async (req, ctx, res) => {
    const { pdf, fileName } = await fiscalDocumentService.previewPdf(ctx.schoolId, req.body, { canManage: ctx.canManage });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);
    res.status(200).send(pdf);
  }),
  issue: handle((req, ctx) => fiscalDocumentService.issue(ctx, req.body), { status: 201 }),
  list: handle((req, ctx) => fiscalDocumentService.list(ctx.schoolId, req.query)),
  getById: handle((req, ctx) => fiscalDocumentService.getById(ctx.schoolId, req.params.id)),
  getXml: handle(async (req, ctx, res) => {
    const { xml, fileName } = await fiscalDocumentService.getXml(ctx.schoolId, req.params.id);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.status(200).send(xml);
  }),
  getPdf: handle(async (req, ctx, res) => {
    const { pdf, fileName } = await fiscalDocumentService.getPdf(ctx.schoolId, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.status(200).send(pdf);
  }),
  cancel: handle((req, ctx) => fiscalDocumentService.cancel(ctx, req.params.id, req.body), { manage: true }),
  retry: handle((req, ctx) => fiscalDocumentService.retry(ctx, req.params.id)),
};
