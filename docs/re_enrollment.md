# Rematrícula

## Fluxo

O responsável consulta `GET /api/guardian/re-enrollments/eligibility` e envia a solicitação por `POST /api/guardian/re-enrollments`. A API valida o vínculo do responsável, uma matrícula ativa no ano de origem, a progressão acadêmica e pendências financeiras vencidas. A solicitação preserva snapshots de aluno, responsável e turma.

`ReEnrollmentPeriod` define anos consecutivos, janela de datas e status `DRAFT`, `OPEN` ou `CLOSED`. A escola só pode manter um período `OPEN` por ano letivo de destino. `createdBy`, `updatedBy` e timestamps registram a operação administrativa.

`AcademicProgression` representa série para série, sempre no contexto da escola e do nível. Os valores de `level` e `grade` seguem o catálogo atualmente usado por `Class`; não representam turma concreta. Uma regra `TERMINAL` registra explicitamente a última série de um ciclo sem inventar série de destino.

## Administração

- `GET/POST /api/re-enrollment-periods`
- `GET/PATCH /api/re-enrollment-periods/:id`
- `POST /api/re-enrollment-periods/:id/activate`
- `POST /api/re-enrollment-periods/:id/close`
- `GET/POST/PATCH /api/academic-progressions`
- `POST /api/academic-progressions/:id/deactivate`
- `GET /api/admin/re-enrollment/readiness`

As rotas administrativas usam o token da escola; `school_id` nunca é recebido do cliente. O diagnóstico retorna contagens de configuração e de matrículas ativas sem expor nomes de alunos.

## Aprovação, finanças e notificações

Pendências financeiras vencidas e não pagas/canceladas bloqueiam a solicitação feita pelos pais (app e link público). Não bloqueiam a escola: na aprovação e na pré-matrícula aparecem só como aviso. Ao aprovar com turma de destino válida, cria-se a `Enrollment` do ano seguinte. Sem turma de destino, a solicitação é aprovada **sem** criar matrícula; nenhuma turma é criada automaticamente e a matrícula atual não é alterada.

Os eventos `re_enrollment:created`, `re_enrollment:approved` e `re_enrollment:rejected` geram notificações para equipe ou responsável. O script `src/scripts/configureReEnrollment.js` continua apenas como apoio/auditoria; a configuração operacional é feita pela interface administrativa.

## Aprovação e efetivação da matrícula

`APPROVED` continua significando que a escola aprovou a solicitação. A matrícula é identificada separadamente por `approvalEnrollmentId`: ausente, a solicitação aguarda definição de turma; presente, a matrícula do próximo ano está efetivada. `enrollmentCreatedAt` e `enrollmentCreatedBy` registram a operação.

`POST /api/re-enrollment-requests/:id/effectivate` recebe `targetClassId` para concluir uma solicitação aprovada que aguardava turma. A mesma rotina interna usada na aprovação com turma valida escola, ano, nível, série e matrícula existente. Não há nova regra financeira nessa etapa: a política financeira é validada ao solicitar.

## Pré-matrícula pela ficha do aluno

A escola faz a pré-matrícula sem esperar o pedido dos pais. Rotas (gestão e secretaria; escola e autor vêm do token):

- `GET /api/pre-enrollments/:studentId` — situação para o selo da ficha: `NONE`, `PENDING`, `APPROVED_WITHOUT_CLASS`, `APPROVED` ou `NO_CURRENT_ENROLLMENT`.
- `GET /api/pre-enrollments/:studentId/options` — progressão sugerida, turmas do próximo ano com vagas e mensalidade, faturas vencidas (aviso) e mensalidades do próximo ano.
- `PUT /api/pre-enrollments/:studentId` `{ targetYear, targetClassId, expectedClassId, guardianId, notes, gradeChangeReason }` — confirma, define a turma, aprova o pedido dos pais ou troca a turma. `expectedClassId` é a turma que a tela mostrava; se outra pessoa mudou antes, responde 409 `PRE_ENROLLMENT_CHANGED`.
- `POST /api/pre-enrollments/:studentId/cancel` `{ targetYear, reason, acknowledgeInvoices }` — remove só a matrícula do próximo ano. Havendo mensalidade do ano de destino, responde 409 `TARGET_YEAR_INVOICES` até vir `acknowledgeInvoices: true`; as mensalidades não são alteradas.

Usa a mesma `ReEnrollmentRequest`, com `origin: 'SCHOOL'` quando criada pela escola; pedido existente é reaproveitado. O índice `uniq_active_reenrollment_per_student_year` impede dois pedidos ativos por aluno e ano. Não gera cobrança nem aviso aos responsáveis: emite só `re_enrollment:updated`, que atualiza as telas abertas da escola.

Outra série exige `gradeChangeReason` e perfil de administração, direção ou coordenação. Sem mensalidade publicada, vale a `monthlyFee` da turma.

**Vagas.** Tudo que cria matrícula passa pela trava por escola (`utils/enrollmentLock.util.js`) e confere a capacidade em `services/classSeats.service.js` com a trava na mão. Turma sem capacidade definida não tem limite. Cada operação fica em `AuditLog` (`entity: 'ReEnrollmentRequest'`); o cancelamento guarda a cópia da matrícula removida.

**Matrícula atual.** Com a pré-matrícula, o aluno tem duas matrículas ativas. Quem precisa da atual usa `utils/currentEnrollment.util.js`, nunca a mais recente.

Testes com banco descartável: `TEST_MONGO_URI=mongodb://127.0.0.1:27017/test_pre_enrollment node --test src/tests/integration/preEnrollment.integration.test.js`.

## Link público de rematrícula

Link enviado pela escola (ex.: WhatsApp): `https://<app>/rematricula/<schoolId>`. Não exige login.

1. `GET /api/public/re-enrollment/:schoolId/context` — escola (nome, logo) e período aberto (`null` quando fechado).
2. `POST /api/public/re-enrollment/:schoolId/identify` `{ studentName }` — busca aluno ativo pelo nome completo (normalizado, sem acento) e devolve os responsáveis com CPF cadastrado: nome, parentesco e **apenas os 3 últimos dígitos** do CPF. Limite: 20 buscas/15 min por IP e escola.
3. `POST /api/public/re-enrollment/:schoolId/verify` `{ studentId, tutorId, cpf }` — o CPF digitado precisa ser o do responsável escolhido e o responsável precisa estar vinculado ao aluno (`Student.tutors`). Limite: 5 erros/15 min por aluno (`attemptsLeft` na resposta). Sucesso devolve um token curto (20 min, audience `public-re-enrollment`, assinado com `PUBLIC_RE_ENROLLMENT_SECRET` ou `JWT_SECRET`) e as opções.
4. `GET /api/public/re-enrollment/:schoolId/options` (Bearer token) — elegibilidade (mesmas regras do app: período, progressão, série final, pendência financeira, solicitação existente, mensalidade publicada) e as turmas da próxima série no ano de destino, com vagas (`capacity` − matrículas ativas − pedidos pendentes/aprovados para a turma), status `OPEN`/`FEW`/`FULL`, `sameShift` e mensalidade publicada por turno.
5. `POST /api/public/re-enrollment/:schoolId/submit` (Bearer token) `{ targetClassId }` — cria a mesma `ReEnrollmentRequest` do app, com `origin: 'PUBLIC_LINK'`, turma/turno escolhidos e snapshot da mensalidade. Devolve `protocol` (`RM<ano>-<6 hex>`). Pedido pendente existente é devolvido (idempotente). Dispara `re_enrollment:created`.

`GET /api/public/re-enrollment/:schoolId/og-image` gera a imagem 1000×1000 (JPEG) da prévia do link com a logo e o nome da escola, o mascote e "Rematrícula" (`generic` gera a versão sem escola). Cache de 6 h em memória. Fontes e mascote ficam em `assets/public-re-enrollment/` (fontes OFL). O app web injeta essa imagem nas tags OG via Netlify Edge Function.

A trava de tentativas é em memória (por instância); reiniciar a API zera os contadores.
