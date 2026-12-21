# Assinatura de documentos oficiais com o certificado da escola

Usada pela versão web, ou por qualquer estação sem o assinador do Windows. O PDF é assinado no servidor com o certificado A1 (e-CNPJ) que a escola enviou em Configurações > Nota fiscal. É o mesmo certificado da NFS-e e fica guardado cifrado com `FISCAL_SECRET_KEY`.

## Endpoint

`POST /api/official-documents/sign-with-school-certificate` (multipart)

- `file`: PDF gerado pelo AcademyHub, sem assinatura.
- Os outros campos são os mesmos de `POST /api/official-documents`: `studentId`, `documentType`, `requestId` e `guardianIds[]`.
- `signatureReason` é opcional e vai no campo "motivo" da assinatura.

O servidor assina e registra o documento no mesmo passo. A resposta é igual à do upload e traz `signatureProvider = school_a1_certificate`, `certificateSubject` e `certificateSerialNumber`.

Quem pode usar: os mesmos perfis que emitem nota fiscal, isto é, a gestão e a secretaria (`canIssue`). Professor e aluno recebem 403.

Erros:

| Status | Código | Quando |
|---|---|---|
| 422 | `SCHOOL_CERTIFICATE_MISSING` | A escola não enviou o .pfx. |
| 422 | `SCHOOL_CERTIFICATE_EXPIRED` | O certificado está vencido. |
| 400 | `INVALID_PDF` / `file_required` | Não veio um PDF legível. |

## Assinatura

- Formato: PKCS#7 destacado (`adbe.pkcs7.detached`) com SHA-256 e a cadeia do .pfx. A assinatura cobre o documento inteiro.
- Carimbo visível: vai no quadro reservado pelo gerador do PDF (link `academyhub://document-digital-signature-slot`, com recuo de 2pt) e segue o modelo do assinador do Windows:
  - "Documento assinado digitalmente";
  - "Assinante: <nome da escola>";
  - "Certificado: <série> | dd/mm/aaaa hh:mm", no horário de Belém.
- O link do quadro é retirado do PDF assinado. Se o PDF não tiver quadro, o carimbo vai no canto inferior direito da última página.
- Implementação: `src/api/services/schoolPdfSigner.service.js`, com `pdf-lib` e `@signpdf`.
