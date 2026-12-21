const express = require('express');

const controller = require('../controllers/fiscal.controller');
const { verifyToken } = require('../middlewares/auth.middleware');

const router = express.Router();

router.use(verifyToken);

// Configuracao da escola (Configuracoes > Nota Fiscal)
router.get('/config', controller.getConfig);
router.patch('/config', controller.updateConfig);
// Certificado (.pfx) em base64 no corpo JSON, com a senha.
router.put('/config/certificate', controller.uploadCertificate);
router.delete('/config/certificate', controller.removeCertificate);
// Teste de conexao com o Emissor Nacional (somente leitura).
router.post('/config/check-connection', controller.checkConnection);
router.get('/config/issued-history', controller.issuedHistory);

// Notas fiscais (ficha do aluno > Financeiro / Notas Fiscais)
router.post('/documents/preview', controller.preview);
router.post('/documents/preview-pdf', controller.previewPdf);
router.post('/documents', controller.issue);
router.get('/documents', controller.list);
router.get('/documents/:id', controller.getById);
router.get('/documents/:id/xml', controller.getXml);
router.get('/documents/:id/pdf', controller.getPdf);
router.post('/documents/:id/cancel', controller.cancel);
router.post('/documents/:id/retry', controller.retry);

module.exports = router;
