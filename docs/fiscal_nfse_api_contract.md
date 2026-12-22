# NFS-e das mensalidades: contrato da API (etapa 1: emissão manual)

Nesta etapa a escola emite a nota **quando o responsável pede**, pela ficha do
aluno. Nada é emitido automaticamente.

Emissores (`provider`):

- `simulated`: emissor de testes interno, sem envio à Receita. Numeração
  `SIM-000001`, XML marcado como "Documento de teste sem valor fiscal". Recusado
  em produção.
- `national`: **Emissor Nacional da NFS-e** (Sefin Nacional), usado por
  Parauapebas desde 22/12/2025. A DPS (leiaute 1.01) é montada e assinada no
  servidor com o certificado A1 guardado cifrado no cadastro da escola, e
  enviada por mTLS. `environment: homologation` = Produção Restrita da Receita
  (notas sem valor fiscal); `production` = notas reais.

### Leiaute da DPS (NT SE/CGNFS-e 009)

| Ambiente | Leiaute | Endpoint |
|---|---|---|
| `homologation` (Produção Restrita) | 1.02 | `sefin.producaorestrita.nfse.gov.br/SefinNacional` |
| `production` (padrão) | 1.01 | `sefin.nfse.gov.br/SefinNacional` |
| `production` com `FISCAL_NFSE_PRODUCTION_LAYOUT=1.02` | 1.02 | `sefin.nfse.gov.br/v2` e `adn.nfse.gov.br/v2` |

- Desde 08/12/2026, a Produção Restrita recusa 1.01 com o erro E1235 ("versao 1.01 is invalid").
- Em Produção, o endpoint `/SefinNacional` aceita 1.01 durante a transição. A data de descontinuação sai em nota técnica, e então basta definir a variável acima.
- O leiaute 1.02 acrescenta `finNFSe` = 0 (NFS-e regular, logo depois de `tpEmit`) e `indDest` = 0 (o tomador é o destinatário, logo depois de `toma`). A chave de acesso passa a ter letras (`[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]`).
- Os schemas oficiais ficam em `assets/nfse-nacional/schemas` (1.01) e em `assets/nfse-nacional/schemas-1.02` (pacote `esquemas-xsd-producao-restrita-20261208`).

### Emissor Nacional: como funciona

- Numeração da DPS: série `numbering.series` (1 a 49999) e contador atômico por
  ambiente, começando em `numbering.nextNumber`. O número da NFS-e é dado pela
  Receita e fica em `number`; a chave de acesso (50 dígitos) em `accessKey`.
- O Id da DPS é gravado antes do envio (`dpsId`). Se a Receita não responder, a
  nota fica `processing`; `POST /documents/:id/retry` confere pelo Id e recupera
  a nota, sem emitir em dobro.
- Recusa: `rejection.code` traz o código da Receita (ex.: `E0037`).
- Cancelamento: evento 101101 (`reasonCode` 1 erro na emissão, 2 serviço não
  prestado, 9 outros; padrão 9).
- Simples Nacional: `opSimpNac 3`, sem `pAliq` (a alíquota vem da parametrização
  do município) e PIS/COFINS CST 99. Fora do Simples, `pAliq` = `taxation.issRate`.
- Para emitir na Produção Restrita o checklist exige: razão social e CNPJ,
  endereço com código IBGE, regime tributário, código de tributação nacional
  (6 dígitos; ensino regular = `080101`) e certificado válido.
- XSDs oficiais em `assets/nfse-nacional/schemas`; o teste valida a DPS e o
  pedido de cancelamento neles e confere a assinatura com uma canonicalização
  independente.

Todas as rotas exigem o token de um usuário da escola (`verifyToken`).

| Perfil | Consultar e emitir | Configurar e cancelar |
|---|---|---|
| Admin, Coordenador | sim | sim |
| Staff (secretaria) | sim | não |
| Professor, aluno | não | não |

## Variável de ambiente

- `FISCAL_SECRET_KEY`: texto longo (16+ caracteres) usado para cifrar o
  certificado digital e a senha (AES-256-GCM). Sem ela, o envio do certificado
  responde `503 FISCAL_SECRET_KEY_MISSING`; o resto funciona.

## Configuração (Configurações > Nota Fiscal)

### `GET /api/fiscal/config`

Configuração sem segredos e o checklist da tela.

```json
{
  "schoolId": "...",
  "issuer": { "legalName": "...", "cnpj": "...", "municipalRegistration": "...", "address": {}, "ibgeCityCode": "1505536", "addressComplement": "Sala 01" },
  "environment": "homologation",
  "provider": "simulated",
  "taxation": { "taxRegime": "simples_nacional", "serviceListItem": "8.01", "nationalTaxCode": null, "cnae": "8513-9/00", "issRate": null, "issWithheld": false },
  "rules": { "grouping": "per_invoice", "billableCategories": ["tuition", "enrollment", "negotiation", "other"], "includeLateFees": true, "showDiscounts": true },
  "descriptionTemplate": "Prestação de serviços educacionais referente {referente} {do_aluno} {aluno}, {turma}, ano letivo {ano_letivo}.",
  "numbering": { "series": "1", "nextNumber": null },
  "certificate": { "subject": "ESCOLA EXEMPLO LTDA:11222333000181", "taxId": "11222333000181", "validFrom": "...", "validUntil": "...", "uploadedAt": "...", "matchesSchoolCnpj": true },
  "readiness": {
    "items": [{ "key": "issuer_identity", "group": "issuer", "label": "Razao social e CNPJ", "done": true }],
    "doneCount": 6, "totalCount": 10,
    "canIssueSimulation": true, "canIssueProduction": false
  }
}
```

Itens do checklist (`readiness.items[].key`): `issuer_identity`,
`municipal_registration`, `issuer_address`, `tax_regime`, `service_item`,
`national_tax_code`, `iss_rate`, `description`, `certificate`, `emitter`.

- `canIssueSimulation`: razão social e CNPJ válido. Basta para o ambiente de testes.
- `canIssueProduction`: os 10 itens prontos.

Razão social, CNPJ, inscrição municipal e endereço continuam vindo do cadastro
da escola (`PUT /api/schools/...`); aqui ficam só os campos fiscais novos.

### `PATCH /api/fiscal/config` (Admin/Coordenador)

Atualização parcial: só os campos enviados mudam. Mesmo formato do `GET`
(`environment`, `provider`, `issuer.ibgeCityCode`, `issuer.addressComplement`,
`taxation.*`, `rules.*`, `descriptionTemplate`, `numbering.series`,
`numbering.nextNumber`). Passar `environment: "production"` com o checklist
incompleto responde `409 FISCAL_NOT_READY_FOR_PRODUCTION` com
`blockingReasons`.

Etiquetas aceitas no texto da nota:

| Etiqueta | Exemplo |
|---|---|
| `{referente}` | "à mensalidade de novembro de 2026", "às mensalidades de agosto a novembro de 2026", "à matrícula de janeiro de 2027 e à mensalidade de janeiro de 2027" |
| `{do_aluno}` | "do aluno" / "da aluna" (pelo sexo do cadastro; "de" quando "Outro") |
| `{o_aluno}` | "o aluno" / "a aluna" |
| `{meses}` (= `{mes_ano}`) | "outubro e novembro de 2026", "dezembro de 2026 e janeiro de 2027" |
| `{cobranca}` | "mensalidade" / "mensalidades" |
| `{aluno}`, `{turma}`, `{responsavel}`, `{ano_letivo}`, `{desconto}` | dados do aluno e da cobrança |

Modelos antigos com "do(a) aluno(a)" e "à {cobranca} de {mes_ano}" são
ajustados sozinhos (concordância e plural); o modelo padrão antigo salvo é
trocado pelo novo. Com `showDiscounts`, o desconto é acrescentado ao fim
mesmo sem `{desconto}`.

O PDF (DANFSe e prévia) segue o modelo nacional obrigatório "DANFSe v2.1"
(NT SE/CGNFS-e 008/2026, Anexo I), com o rodapé "emitida pelo sistema
AcademyHub em dd/mm/aaaa às hh:mm".

Categorias (`billableCategories`): `tuition` (mensalidade), `enrollment`
(matrícula), `negotiation` (acordo), `material`, `uniform`, `event`, `other`.
A categoria vem de `Invoice.category` (campo novo, opcional) ou é deduzida da
descrição da cobrança.

### `PUT /api/fiscal/config/certificate` (Admin/Coordenador)

```json
{ "pfxBase64": "<conteúdo do .pfx em base64>", "password": "..." }
```

Abre o certificado, confere validade e se o CNPJ é o da escola, e grava o
arquivo e a senha cifrados. Erros: `FISCAL_CERTIFICATE_UNREADABLE`,
`FISCAL_CERTIFICATE_NO_KEY`, `FISCAL_CERTIFICATE_EXPIRED`,
`FISCAL_CERTIFICATE_CNPJ_MISMATCH`, `FISCAL_SECRET_KEY_MISSING`.

### `DELETE /api/fiscal/config/certificate` (Admin/Coordenador)

### `POST /api/fiscal/config/check-connection` (Admin/Coordenador)

Somente leitura: abre o certificado guardado, conecta ao ADN por mTLS e
pergunta se o município aceita emissão no ambiente configurado.

```json
{ "ok": true, "environment": "homologation", "certificate": { "subject": "...", "taxId": "...", "validUntil": "..." },
  "cityCode": "1505536", "cityAgreement": true }
```

`cityAgreement`: `true`, `false` (sem convênio neste ambiente: a emissão seria
recusada com E0037) ou `null` (não foi possível apurar). Com falha de conexão
ou de certificado: `{ "ok": false, "error": { "code", "message" } }`.

### `GET /api/fiscal/config/issued-history?environment=production` (Admin/Coordenador)

Somente leitura: com o certificado guardado, lê no ADN (`/contribuintes/DFe/{NSU}`)
as NFS-e que a escola já emitiu, por padrão em **produção** (onde estão as notas
reais, inclusive as do portal gov.br). Serve para alinhar série e próximo número
antes da primeira emissão pelo AcademyHub.

```json
{ "ok": true, "environment": "production", "complete": true, "total": 122, "canceledCount": 1,
  "last": { "number": 122, "series": "70000", "dpsNumber": 80, "issuedAt": "...", "accessKey": "...", "value": 850, "canceled": false },
  "series": [{ "series": "70000", "count": 122, "lastDpsNumber": 80 }],
  "ourSeries": "1", "ourSeriesUsed": false, "suggestedNextNumber": 123 }
```

`number` é o número da NFS-e (dado pela Receita); `series`/`dpsNumber` são a
série e o número da DPS. `suggestedNextNumber` = maior entre (última NFS-e + 1)
e (último nº de DPS já usado na nossa série + 1). Notas recebidas (escola como
tomadora) não entram. Falha: `{ "ok": false, "error": { "code", "message" } }`.

Campos novos em `taxation`: `municipalTaxCode` (opcional) e `nbsCode`
(9 dígitos, opcional).

## Notas (ficha do aluno > Financeiro e Notas Fiscais)

### `GET /api/fiscal/documents/:id/pdf`

DANFSe em PDF, montado a partir do XML autorizado (a API de PDF da Receita está
suspensa). Só para notas do Emissor Nacional emitidas ou canceladas. Notas da
Produção Restrita saem com a tarja "SEM VALOR FISCAL".

### `POST /api/fiscal/documents/preview`

O que a janela "Emitir nota fiscal" mostra antes de confirmar. Não grava nada.

```json
{
  "studentId": "...",
  "invoiceIds": ["...", "..."],
  "grouping": "per_invoice",
  "takerTutorId": "opcional: outro responsável vinculado ao aluno"
}
```

Resposta:

```json
{
  "environment": "homologation",
  "provider": "simulated",
  "grouping": "per_invoice",
  "issuer": { "legalName": "COLEGIO A SEMENTINHA LTDA", "cnpj": "45588698000146" },
  "service": { "serviceListItem": "8.01", "series": "1" },
  "taker": { "type": "tutor", "tutorId": "...", "name": "Maria Oliveira", "cpf": "52998224725", "email": "...", "phone": "...", "relationship": "Mãe", "address": { "zipCode": "68515000" } },
  "takerOptions": [{ "tutorId": "...", "name": "...", "relationship": "Pai", "isFinancial": false }],
  "takerIssues": [{ "code": "TAKER_ZIPCODE_MISSING", "field": "address.zipCode", "message": "..." }],
  "warnings": [{ "code": "TAKER_EMAIL_MISSING", "message": "..." }],
  "invoiceIssues": [{ "invoiceId": "...", "code": "INVOICE_NOT_PAID", "message": "..." }],
  "schoolIssue": null,
  "documents": [{
    "invoiceIds": ["..."],
    "invoices": [{ "id": "...", "description": "...", "category": "tuition", "competence": "2026-11", "amountCents": 85000 }],
    "competence": "2026-11",
    "amountCents": 85000, "originalAmountCents": 90000, "discountCents": 5000, "lateFeesCents": 0,
    "description": "Prestação de serviços educacionais ..."
  }],
  "totalAmountCents": 85000,
  "canIssue": true
}
```

- Tomador: o responsável financeiro do aluno (`financialTutorId`); se
  `financialResp` for `STUDENT`, o próprio aluno.
- `grouping`: `per_invoice` (uma nota por mensalidade) ou `per_request`
  (uma nota com todas as selecionadas).
- Valor: o que foi pago. Pagou menos, a nota sai com o valor pago (desconto);
  pagou mais, juros e multa entram se `includeLateFees`.
- Competência: mês do vencimento (horário de Brasília).

Códigos em `invoiceIssues`: `INVOICE_NOT_FOUND`, `INVOICE_NOT_PAID`,
`INVOICE_CATEGORY_NOT_BILLABLE`, `INVOICE_ALREADY_HAS_DOCUMENT`
(traz `fiscalDocumentId`), `INVOICE_ZERO_AMOUNT`.
Códigos em `takerIssues`: `TAKER_MISSING`, `TAKER_NAME_MISSING`,
`TAKER_CPF_MISSING`, `TAKER_CPF_INVALID`, `TAKER_ADDRESS_INCOMPLETE`,
`TAKER_CITY_MISSING`, `TAKER_ZIPCODE_MISSING`.

### `POST /api/fiscal/documents`

Emite. Mesmo corpo da prévia, mais:

```json
{
  "request": { "requesterType": "mother", "requesterName": "Maria", "channel": "whatsapp", "note": "Para declaração do IR" },
  "delivery": { "channels": ["email", "whatsapp"] }
}
```

- `requesterType`: `mother`, `father`, `guardian`, `student`, `school`, `other`.
- `channel`: `whatsapp`, `counter` (balcão), `email`, `app`, `phone`, `other`.
- `delivery.channels`: `email`, `whatsapp`, `download`. **Nesta etapa o envio
  fica registrado como pendente (`delivery.status: "pending"`); o disparo por
  e-mail e WhatsApp entra junto com o emissor real, que fornece o PDF oficial.**

Resposta `201`: `{ "documents": [FiscalDocument], "conflicts": [{ "invoiceIds": [], "error": {} }] }`.
Com pendências: `422 FISCAL_CANNOT_ISSUE` com `blockingReasons` e
`meta.takerIssues`, `meta.invoiceIssues`, `meta.schoolIssue`.

Uma mensalidade só pode estar em uma nota ativa (processando ou emitida):
há um índice único no banco. Duas pessoas emitindo ao mesmo tempo recebem a
segunda em `conflicts`.

### `GET /api/fiscal/documents`

Filtros: `studentId`, `invoiceId`, `status` (vírgulas: `processing,issued,rejected,canceled`),
`year` (competência), `page`, `limit` (até 200).
Resposta: `{ "items": [FiscalDocument], "total": 5, "page": 1, "limit": 50 }`.

Sem `studentId`, lista a escola toda (base da futura aba global no módulo Mensalidades).

### `GET /api/fiscal/documents/:id`
### `GET /api/fiscal/documents/:id/xml`

Baixa o XML (`application/xml`).

### `POST /api/fiscal/documents/:id/cancel` (Admin/Coordenador)

`{ "reason": "pelo menos 15 caracteres" }`. Só notas `issued`. A mensalidade
fica livre para uma nova nota.

### `POST /api/fiscal/documents/:id/retry`

Reenvia uma nota `rejected` com os dados atuais do responsável (depois de
corrigir o cadastro).

### FiscalDocument

```json
{
  "id": "...",
  "student": { "_id": "...", "fullName": "..." },
  "invoices": ["..."],
  "status": "issued",
  "active": true,
  "environment": "homologation",
  "provider": "simulated",
  "isSimulation": true,
  "number": "SIM-000001", "series": "1", "verificationCode": "A1B2C3D4", "issuedAt": "...",
  "competence": "2026-11",
  "amountCents": 85000, "originalAmountCents": 90000, "discountCents": 5000, "lateFeesCents": 0,
  "description": "...",
  "service": { "serviceListItem": "8.01", "issRate": 2 },
  "issuer": { "legalName": "...", "cnpj": "..." },
  "taker": { "type": "tutor", "name": "Maria Oliveira", "cpf": "***.982.247-**", "email": "...", "address": {} },
  "request": { "requesterType": "mother", "channel": "whatsapp", "note": "..." },
  "delivery": { "channels": ["email"], "status": "pending" },
  "rejection": { "code": "E160", "message": "CEP do tomador inválido" },
  "cancellation": { "reason": "...", "canceledAt": "...", "canceledBy": "..." },
  "hasXml": true,
  "events": [
    { "type": "requested", "at": "...", "actor": { "fullName": "Ana Souza" }, "message": "..." },
    { "type": "sent_to_provider", "at": "..." },
    { "type": "issued", "at": "...", "message": "Nota SIM-000001" }
  ],
  "createdBy": { "fullName": "Ana Souza" },
  "createdAt": "..."
}
```

`events[].type`: `requested`, `delivery_requested`, `sent_to_provider`,
`issued`, `rejected`, `retry_requested`, `cancel_requested`, `canceled`.
É a linha do tempo da aba Notas Fiscais.

## Próximas etapas

1. Emissor real (Emissor Nacional ou prefeitura), assinando com o certificado
   guardado, e o PDF oficial da nota.
2. Envio por e-mail e WhatsApp com o PDF.
3. Aba global "Notas Fiscais" no módulo Mensalidades e exportação do mês.
4. Emissão automática no pagamento (pede um ponto único de "cobrança paga";
   hoje há cinco caminhos que marcam a cobrança como paga).

## Prévia e pagamento recebido por fora

### `POST /api/fiscal/documents/preview-pdf`

Mesmo corpo de `/documents/preview` (+ `documentIndex`, padrão 0). Devolve a
**prévia em PDF** da nota, montada com os mesmos dados da DPS que iria para a
Receita (prestador, tomador, serviço, tributação e valores), sem número, sem
chave e com a marca "PRÉVIA". Nada é enviado nem numerado.

### `fiscalChecks` em `/documents/preview`

Lista `{ level: ok|warning|error, label, detail }` com a conferência fiscal:
regime, ISS (Simples: recolhido no DAS; fora dele: alíquota entre 2% e 5%),
ISS retido, código de tributação nacional x item da LC 116, NBS, município
(IBGE), inscrição municipal, CPF e endereço do tomador, competência e valor.

### `externalPayments` (preview e emissão)

Para cobranças que não constam pagas (pendentes, vencidas ou canceladas porque
o responsável pagou por fora):

```json
{ "externalPayments": [{ "invoiceId": "...", "paidAt": "2026-12-05", "method": "pix|cash|transfer|card|other", "amountCents": 40000, "note": "Pix direto" }] }
```

Só a direção/coordenação pode declarar (`EXTERNAL_PAYMENT_FORBIDDEN` para a
secretaria). `amountCents` é opcional (padrão: valor da cobrança). O
financeiro do aluno **não muda**; a declaração fica gravada na nota
(`externalPayments`) e no histórico (`external_payment_declared`). Sem a
declaração, a cobrança não paga continua bloqueada (`INVOICE_NOT_PAID`).

### `manualItems` (preview e emissão): mês pago antes do sistema

Para meses que não existem como cobrança (a escola ainda não usava o sistema):

```json
{ "manualItems": [{ "competence": "2026-01", "category": "tuition", "amountCents": 40000, "paidAt": "2026-01-08", "method": "cash", "note": "..." }] }
```

- Só direção/coordenação (`MANUAL_ITEM_FORBIDDEN`). `invoiceIds` pode vir vazio
  quando há `manualItems`.
- O mês entra na nota como mais uma cobrança (texto, valor e agrupamento) e é
  gravado em `manualItems`; `manualKeys` (`AAAA-MM:categoria`) impede uma
  segunda nota ativa do mesmo mês para o aluno (`MANUAL_ITEM_ALREADY_HAS_DOCUMENT`,
  também garantido por índice único).
- Se o mês já existe como cobrança no sistema, a API recusa
  (`MANUAL_ITEM_EXISTS_IN_SYSTEM`) e pede para selecionar a cobrança.
- Evento `manual_item_declared` no histórico. O financeiro não muda.

