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

Pendências financeiras vencidas e não pagas/canceladas bloqueiam a solicitação e a aprovação. Ao aprovar com turma de destino válida, cria-se a `Enrollment` do ano seguinte. Sem turma de destino, a solicitação é aprovada **sem** criar matrícula; nenhuma turma é criada automaticamente e a matrícula atual não é alterada.

Os eventos `re_enrollment:created`, `re_enrollment:approved` e `re_enrollment:rejected` geram notificações para equipe ou responsável. O script `src/scripts/configureReEnrollment.js` continua apenas como apoio/auditoria; a configuração operacional é feita pela interface administrativa.

## Aprovação e efetivação da matrícula

`APPROVED` continua significando que a escola aprovou a solicitação. A matrícula é identificada separadamente por `approvalEnrollmentId`: ausente, a solicitação aguarda definição de turma; presente, a matrícula do próximo ano está efetivada. `enrollmentCreatedAt` e `enrollmentCreatedBy` registram a operação.

`POST /api/re-enrollment-requests/:id/effectivate` recebe `targetClassId` para concluir uma solicitação aprovada que aguardava turma. A mesma rotina interna usada na aprovação com turma valida escola, ano, nível, série e matrícula existente. Não há nova regra financeira nessa etapa: a política financeira é validada ao solicitar e revalidada ao aprovar.

## Link público de rematrícula

Link enviado pela escola (ex.: WhatsApp): `https://<app>/rematricula/<schoolId>`. Não exige login.

1. `GET /api/public/re-enrollment/:schoolId/context` — escola (nome, logo) e período aberto (`null` quando fechado).
2. `POST /api/public/re-enrollment/:schoolId/identify` `{ studentName }` — busca aluno ativo pelo nome completo (normalizado, sem acento) e devolve os responsáveis com CPF cadastrado: nome, parentesco e **apenas os 3 últimos dígitos** do CPF. Limite: 20 buscas/15 min por IP e escola.
3. `POST /api/public/re-enrollment/:schoolId/verify` `{ studentId, tutorId, cpf }` — o CPF digitado precisa ser o do responsável escolhido e o responsável precisa estar vinculado ao aluno (`Student.tutors`). Limite: 5 erros/15 min por aluno (`attemptsLeft` na resposta). Sucesso devolve um token curto (20 min, audience `public-re-enrollment`, assinado com `PUBLIC_RE_ENROLLMENT_SECRET` ou `JWT_SECRET`) e as opções.
4. `GET /api/public/re-enrollment/:schoolId/options` (Bearer token) — elegibilidade (mesmas regras do app: período, progressão, série final, pendência financeira, solicitação existente, mensalidade publicada) e as turmas da próxima série no ano de destino, com vagas (`capacity` − matrículas ativas − pedidos pendentes/aprovados para a turma), status `OPEN`/`FEW`/`FULL`, `sameShift` e mensalidade publicada por turno.
5. `POST /api/public/re-enrollment/:schoolId/submit` (Bearer token) `{ targetClassId }` — cria a mesma `ReEnrollmentRequest` do app, com `origin: 'PUBLIC_LINK'`, turma/turno escolhidos e snapshot da mensalidade. Devolve `protocol` (`RM<ano>-<6 hex>`). Pedido pendente existente é devolvido (idempotente). Dispara `re_enrollment:created`.

`GET /api/public/re-enrollment/:schoolId/og-image` gera a imagem 1000×1000 (JPEG) da prévia do link com a logo e o nome da escola, o mascote e "Rematrícula" (`generic` gera a versão sem escola). Cache de 6 h em memória. Fontes e mascote ficam em `assets/public-re-enrollment/` (fontes OFL). O app web injeta essa imagem nas tags OG via Netlify Edge Function.

A trava de tentativas é em memória (por instância); reiniciar a API zera os contadores.
