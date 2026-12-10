# finbank-v2-api

API NestJS/TypeScript do FinBank V2 (monólito modular, arquitetura hexagonal pragmática). Este repositório é público e autossuficiente: setup, execução e testes dependem só dele (e de `finbank-v2-web` e `finbank-v2-infra` para o ambiente completo). As referências a histórias (DEV-xxx) e decisões (PD-xx) vêm da documentação interna da equipe e não são necessárias para usar o projeto.

Estado atual (DEV-001, DEV-003, DEV-005, DEV-006, DEV-010, DEV-011, DEV-012, DEV-014, DEV-015, DEV-016, DEV-017, DEV-018, DEV-019 e DEV-020): bootstrap, composição de módulos, módulo técnico `health` (liveness e readiness), adaptador de persistência PostgreSQL/Prisma, contrato de domínio dos modos educacionais (sem endpoint e com catálogo de defeitos vazio) e núcleo de execução financeira (ledger de dupla entrada, PaymentExecution com estorno compensatório e reconciliação somente leitura, sem rota exposta), com a API conectando por um papel de execução de privilégios mínimos, e o modelo de identidades e vínculos com workspaces (consulta interna de acesso, sem rota) e autenticação por HTTP em `/api/v1/auth` e autorização por operação com consulta de workspaces do facilitador, administração de clientes, recuperação de acesso e linha de comando do operador. Sem PIX, worker ou rotas financeiras.

## Runtime e versões (PD-02, resolvida na DEV-001)

| Item | Versão |
|---|---|
| Node.js | 24.21.0 (`.nvmrc`; `engines: >=24.12.0 <25`) |
| npm | 11.19.0 (`packageManager`), lockfile versionado |
| Módulos | ESM (`"type": "module"`, `nodenext`); imports relativos com sufixo `.js` |
| NestJS | 12.4.2 (`common`, `core`, `platform-express`, `testing`) |
| TypeScript | 6.0.3 |
| Vitest | 4.1.12 |
| Prisma (`prisma`, `@prisma/client`, `@prisma/adapter-pg`) | 7.10.1 |
| PostgreSQL (testes e smoke) | imagem `postgres:18.6-alpine` |
| Testcontainers (`testcontainers`, `@testcontainers/postgresql`) | 12.2.1 |
| PactumJS (`pactum`) | 3.9.1 |
| Pact (`@pact-foundation/pact`, só desenvolvimento) | 17.1.4 |
| ESLint (`eslint`, `@eslint/js`, `typescript-eslint`, `globals`) | 10.15.0, 10.0.1, 8.72.2, 17.14.0 |

Dependências são fixadas com versão exata (`.npmrc`: `save-exact=true`, `engine-strict=true`). Atenção: o dist-tag `latest` do pacote `prisma` aponta para um release candidate da linha 8; sempre instalar com versão explícita. Atualizações exigem verificação de compatibilidade e registro em história.

## Comandos

```sh
npm ci                        # instala exatamente o lockfile
npm run prisma:generate       # gera o cliente Prisma em src/generated/ (ignorado pelo Git)
npm run lint                  # prisma generate + ESLint (typescript-eslint com tipos), --max-warnings 0
npm run typecheck             # prisma generate + tsc --noEmit (src, test e configs)
npm run build                 # prisma generate + compila src/ para dist/
npm start                     # node --import ./dist/telemetry.js dist/main.js, carregando .env se existir (requer build)
npm run start:worker          # worker do PIX Automático: node --import ./dist/telemetry-worker.js dist/worker.js (requer build)
npm test                      # testes unitários (sem Docker)
npm run test:integration      # integração com PostgreSQL real descartável (requer Docker em execução)
npm run prisma:migrate:deploy # aplica migrações pendentes no banco de DATABASE_URL
npm run prisma:migrate:status # mostra o estado das migrações no banco de DATABASE_URL
npm run audit:prod            # npm audit --omit=dev --audit-level=high (requer rede)
npm run test:contract         # verifica o contrato da interface web (Pact) com PostgreSQL real (requer Docker)
npm run verify                # audit:prod + lint + typecheck + test + build (sem Docker; requer rede)
```

**Limpeza depois dos testes:** o `test:integration` usa containers descartáveis (testcontainers), removidos ao fim. Para ver o que restou no Docker e o que pode ser limpo, rode `scripts/cleanup-advice.sh` no `finbank-v2-infra`, que só recomenda e não remove nada.

**Qualidade:** ESLint com `--max-warnings 0`, typecheck estrito, Vitest e PostgreSQL real nos testes de integração. Os testes cobrem o comportamento correto. Não há meta percentual de cobertura. Os testes de contrato HTTP (PactumJS) dos health checks fazem parte de `test:integration`.

## Dependências e auditoria (DEV-013)

`npm run verify` começa por `audit:prod`, que falha com qualquer aviso alto ou crítico em dependências de produção. O passo consulta o registro do npm: sem rede, o `verify` falha nesse ponto, e um aviso publicado depois pode fazê-lo falhar sem mudança de código.

Overrides em `package.json`, restritos ao pacote que puxa a versão afetada (nunca globais) e com versões publicadas há pelo menos 7 dias quando adotadas:

| Pacote que puxa | Override | Motivo |
|---|---|---|
| `@prisma/config` (CLI `prisma` 7.10.1) | `effect` 3.22.4 | o `@prisma/config` fixa `effect` 3.20.0, afetado por aviso alto (até 3.22.0) |
| `archiver-utils` (`testcontainers` → `archiver`) | `glob` 14.0.6, e `minimatch` 11.0.8 dentro dele | `glob` 10.5.0 e `minimatch` 9.0.9 afetados por avisos moderados |
| `@typescript-eslint/typescript-estree` (`typescript-eslint` 8.72.2) | `minimatch` 11.0.8 | `minimatch` 10.2.6 afetado por aviso moderado; é a versão usada por `typescript-eslint` 8.73.0 e pelo ESLint |

Compatibilidade verificada com as suítes, `prisma validate`/`migrate deploy` e expansão de padrões do `archiver-utils`. Ao atualizar Prisma, Testcontainers ou `typescript-eslint`, remova o override correspondente se a nova versão já trouxer a dependência corrigida e confirme com `npm audit` e `npm ls effect glob minimatch`. Situação na adoção: `npm audit` sem avisos (produção e desenvolvimento). Não usar `npm audit fix`: as correções sugeridas rebaixam dependências diretas.

**Exceção registrada (DEV-047, 2026-12-01):** um aviso crítico publicado no fim de novembro (GHSA-ghv9-86vm-4v8m, `cross-spawn` 7.0.6, injeção de comando no Windows, via `prisma` → `@prisma/dev` → `foreground-child`) fez o `audit:prod` falhar em qualquer mudança. A correção foi só no lockfile, para `cross-spawn` 7.1.2, dentro da faixa `^7.0.6` já declarada por `foreground-child`, sem override e sem alterar nenhuma outra versão (conferido no diff do lockfile). A 7.1.2 foi publicada em 2026-11-29, abaixo dos 7 dias da regra dos overrides; reavaliar depois de 2026-12-06 (`npm ls cross-spawn` e `npm audit`).

**Traces (DEV-047):** pacotes `@opentelemetry/*` com versões exatas (ver [Traces com OpenTelemetry](#traces-com-opentelemetry-dev-047)), publicados entre 2026-10-20 e 2026-11-12.

## Configuração por ambiente

Copie `.env.example` para `.env` (ignorado pelo Git) e ajuste localmente. Nunca versionar credenciais reais.

| Variável | Padrão | Regra |
|---|---|---|
| `PORT` | `3000` | Inteiro de 1 a 65535; valor inválido encerra com código 1 e mensagem sem coerção silenciosa |
| `DATABASE_URL` | — (obrigatória) | URL `postgres://` ou `postgresql://` com host; ausente ou inválida encerra com código 1. A mensagem nunca inclui o valor |
| `SESSION_IDLE_MINUTES` | `30` | Inteiro de 1 a 1440, menor ou igual a `SESSION_ABSOLUTE_MINUTES`; inválido encerra com código 1 |
| `SESSION_ABSOLUTE_MINUTES` | `480` | Inteiro de 1 a 1440; inválido encerra com código 1 |
| `COOKIE_TRANSPORT` | `secure` | `secure` ou `local-http`; inválido encerra com código 1 |
| `FINBANK_ENVIRONMENT` | `SHARED` | `ISOLATED` ou `SHARED`; classifica a implantação para os defeitos educacionais. Inválido encerra com código 1 |
| `TEMPORARY_CREDENTIAL_HOURS` | `24` | 1 a 168; validade da credencial temporária (também na linha de comando) |
| `LOGIN_MAX_ATTEMPTS` | `5` | 1 a 100 |
| `LOGIN_WINDOW_MINUTES` | `15` | 1 a 1440 |
| `LOGIN_RESTRICTION_SECONDS` | `30` | 1 a 3600 |
| `LOGIN_MAX_RESTRICTION_SECONDS` | `900` | Até 86400, não menor que a inicial |
| `EDUCATIONAL_CREDIT_MAX_PER_OPERATION` | `1000.00` | Reais com duas casas, positivo; máximo por crédito educacional |
| `EDUCATIONAL_CREDIT_MAX_PER_ACCOUNT` | `10000.00` | Reais com duas casas, não menor que o por crédito; total acumulado de créditos por conta |
| `TRACE_EXPORTER` | `none` | `none` ou `otlp`. Com `none`, os traces só correlacionam os logs e nada é enviado |
| `TRACE_OTLP_ENDPOINT` | — | Obrigatória com `otlp`: URL `http(s)` para a própria máquina (`localhost`, `127.0.0.1`, `[::1]`) ou para um serviço interno do ambiente (nome sem ponto, como `otel-collector`). Destino externo, IP de rede ou credencial na URL encerram com código 1 |
| `TRACE_SAMPLE_RATIO` | `1` | De 0 a 1 (até quatro casas): fração de traces novos amostrados quando há exportação |
| `LOG_EXPORTER` | `none` | `none` ou `otlp`. Com `otlp`, cada linha de log também vai ao Collector do ambiente (DEV-062); a saída padrão não muda |
| `LOG_OTLP_ENDPOINT` | — | Obrigatória com `otlp`, com as mesmas regras de `TRACE_OTLP_ENDPOINT` (por exemplo `http://otel-collector:4318/v1/logs`) |
| `METRIC_EXPORTER` | `none` | `none` ou `otlp`. Com `otlp`, as métricas da aplicação vão ao Collector do ambiente a cada 15 s (DEV-063) |
| `METRIC_OTLP_ENDPOINT` | — | Obrigatória com `otlp`, com as mesmas regras de `TRACE_OTLP_ENDPOINT` (por exemplo `http://otel-collector:4318/v1/metrics`) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` ou `silent` (desliga); nível mínimo dos logs estruturados. Inválido encerra com código 1 |

O worker (DEV-056) lê `DATABASE_URL`, `FINBANK_ENVIRONMENT`, `LOG_LEVEL`, as três `TRACE_*`, as duas `LOG_*` de exportação, as duas `METRIC_*` e as variáveis abaixo. Valor fora do limite encerra com código 1, sem ecoar o valor.

| Variável | Padrão | Regra |
|---|---|---|
| `WORKER_CYCLE_SECONDS` | `30` | Inteiro de 1 a 3600: intervalo do ciclo completo |
| `WORKER_LEASE_SECONDS` | `60` | Inteiro de 1 a 600: duração da reivindicação de uma ocorrência, pelo tempo real do banco |
| `WORKER_CLAIM_BATCH` | `50` | Inteiro de 1 a 500: ocorrências reivindicadas por workspace a cada ciclo |
| `WORKER_WAKE_POLL_MS` | `1000` | Inteiro de 100 a 10000: intervalo da consulta aos pedidos de ciclo imediato da varredura |
| `WORKER_RETRY_ATTEMPTS` | `3` | Inteiro de 1 a 10: tentativas técnicas de uma série antes da suspensão |
| `WORKER_RETRY_FIRST_DELAY_SECONDS` | `60` | Inteiro de 1 a 3600: espera depois da primeira falha técnica, pelo tempo real do banco |
| `WORKER_RETRY_NEXT_DELAY_SECONDS` | `300` | Inteiro de 1 a 86400: espera depois da segunda falha e das seguintes |
| `WORKER_RECOVERY_WINDOW_SECONDS` | `86400` | Inteiro de 60 a 604800: janela de recuperação, contada da primeira falha da série |
| `WORKER_OUTBOX_BATCH` | `100` | Inteiro de 1 a 500: eventos da outbox entregues por volta do laço |
| `WORKER_OUTBOX_ATTEMPTS` | `5` | Inteiro de 1 a 20: tentativas de entrega de um evento antes de `FAILED` |
| `WORKER_OUTBOX_RETRY_SECONDS` | `30` | Inteiro de 1 a 3600: espera base da nova entrega, dobrada a cada falha, até 3600 s |

## Logs estruturados (DEV-046)

Uma linha JSON por evento na saída padrão, sem dependência nova (`src/observability/`). Os logs não substituem a auditoria, o ledger nem os resultados financeiros.

- **Campos fixos:** `timestamp` (horário real, UTC), `service` (`finbank-v2-api`), `environment` (`FINBANK_ENVIRONMENT`), `level` e `event`.
- **Campos opcionais, por lista de permissão:** `correlationId`, `traceId` (com os traces, na próxima história), `workspaceId`, `operationId`, `method`, `route`, `status`, `durationMs`, `result`, `code`, `modality`, `count`, `context`, `errorType` e `message`. Campo fora da lista é descartado; texto só passa num formato restrito (sem `@`, `=`, `?`, `&`, aspas duplas ou quebra de linha), então e-mail, consulta, cookie e cabeçalho não saem nem por descuido.
- **Eventos:**
  - `http.request`: uma linha por requisição a `/api`, ao fim da resposta, com método, rota declarada (`/api/v1/facilitator/workspaces/:workspaceId`, ou `unmatched`, nunca a URL recebida), status, duração em ms, correlação (a mesma do `X-Correlation-ID`), workspace confirmado pela guarda e `code` do Problem Details. A confirmação do PIX, o crédito e a reconciliação acrescentam o resultado (`result`, `code`, `operationId`, `modality`, `count`).
  - `http.unexpected_error`: tipo do erro e correlação, nunca a mensagem.
  - `health.database`, `app.started`, `app.start_failed` e `nest.log` (logs internos do NestJS, só mensagem e contexto).
- **Nunca no log:** senha, credencial temporária, cookie, segredo de sessão, token CSRF, CPF, e-mail, telefone, chave PIX, justificativa, valores em reais, corpo, consulta e cabeçalhos. A data simulada não entra nesta etapa.
- **Módulos sem log:** os módulos de domínio não registram (teste de arquitetura); o controller só anota o resultado na requisição e a fronteira HTTP escreve.
- **Falha:** a escrita nunca lança exceção para quem registra; a linha de acesso sai depois da resposta. Com o destino falhando, operações, saldos e auditoria não mudam.
- **Testes:** as suítes rodam com `LOG_LEVEL=silent`; `test/integration/observability/` liga os logs e varre a saída.
- **Retenção e coleta:** a saída padrão é sempre a fonte. Com `LOG_EXPORTER=otlp`, a mesma linha vai também ao Collector (seção seguinte); retenção na stack de observabilidade do `finbank-v2-infra`.

## Traces com OpenTelemetry (DEV-047)

`src/telemetry.ts` é carregado antes da aplicação (`node --import ./dist/telemetry.js dist/main.js`, também no `npm start` e na imagem). A linha de comando do operador não é instrumentada.

- **Automático:** span de servidor para as rotas `/api` (instrumentação HTTP) e spans de persistência do `pg` (o Prisma 7 roda pelo `@prisma/adapter-pg`; o `pg` chega por `import` e passa pelo hook de ESM do OpenTelemetry, experimental, limitado a esse pacote). A rota declarada (`http.route`) entra no span de servidor pela guarda de acesso, que roda em toda rota roteada.
- **Domínio:** `access.authorize`, `auth.login`, `payment.execute` (tipo, resultado e código da recusa, sem valor), `pix.confirm`, `reconciliation.run` e `integrity.release`, criados nos adaptadores, na guarda e na rota de login por `src/observability/tracing.ts`. Domínio e aplicação não importam OpenTelemetry (teste de arquitetura). O resultado anotado na requisição (DEV-046) também vai para o span de servidor.
- **Atributos por lista de permissão** (`src/observability/attribute-filter.ts`, antes de qualquer exporter): método, rota, status, `db.system.name`, `db.operation.name` e `finbank.*` (resultado, código, tipo, operação, workspace, modalidade, contagem). Saem URL, query, cabeçalhos, IP, user agent e o texto SQL; eventos (exceções com mensagem e pilha) e mensagens de status também. O recurso só traz `service.name` e o ambiente (sem argumentos do processo ou host).
- **Propagação:** `traceparent` W3C válido continua o trace; malformado é descartado sem erro. A resposta não devolve contexto. O trace nunca participa de autorização.
- **Logs:** o log de acesso traz `traceId` e `spanId` do span de servidor.
- **Exportação:** desligada por padrão. Com `TRACE_EXPORTER=otlp`, envio em lote e assíncrono (`BatchSpanProcessor`, limite técnico de 2 s por envio) para o Collector do próprio ambiente; exporter fora do ar, lento ou com erro não muda respostas, saldos, lançamentos nem auditoria. Amostragem `ParentBased(TraceIdRatio(TRACE_SAMPLE_RATIO))`.
- **Testes:** `test/unit/observability/tracing.spec.ts` (filtro, spans de domínio, configuração) e `test/integration/observability/traces.process.spec.ts` (build real num processo filho, com receptor OTLP local em `127.0.0.1` e PostgreSQL real).
- **Coleta e painéis:** o Collector, o Tempo e o Grafana vêm com a stack de observabilidade do `finbank-v2-infra` (DEV-062).

## Cópia dos logs por OTLP (DEV-062)

Com `LOG_EXPORTER=otlp`, a API e o worker enviam cada linha de log também ao Collector do próprio ambiente (`@opentelemetry/sdk-logs` 3.1.1 e `@opentelemetry/exporter-logs-otlp-http` 0.301.2, carregados pelo preload de telemetria). Padrão desligado.

- **Mesmo conteúdo:** o corpo do registro é exatamente a linha JSON da saída padrão, depois da lista de permissão (`src/observability/otlp-logs.ts`, chamado pelo `JsonLog`). Nenhum campo novo; único atributo `level`, para índice de baixa cardinalidade. O recurso traz só `service.name` e o ambiente; o `traceId` vem do contexto ativo.
- **Falha:** envio em lote e assíncrono (`BatchLogRecordProcessor`, fila de 2048 registros, 2 s por envio). Collector fora do ar, lento ou com erro não muda respostas, saldos, lançamentos, auditoria nem a saída padrão; registros que não couberem na fila são descartados.
- **Testes:** `test/unit/observability/otlp-logs.spec.ts` (corpo, atributo, trace, falha e configuração) e `test/integration/observability/logs.process.spec.ts` (build real num processo filho, receptor OTLP local em `127.0.0.1`, PostgreSQL real, varredura de segredos no que foi enviado e as três falhas do destino).

## Métricas da aplicação (DEV-063)

Com `METRIC_EXPORTER=otlp`, a API e o worker enviam métricas por OTLP ao Collector do próprio ambiente a cada 15 s (`@opentelemetry/sdk-metrics` 3.1.1 e `@opentelemetry/exporter-metrics-otlp-http` 0.301.2, carregados pelo preload). Padrão desligado. Sem rota `/metrics`.

| Métrica (OpenTelemetry) | Tipo | Atributos |
|---|---|---|
| `finbank.http.server.request.duration` (s) | histograma | método, rota declarada (ou `unmatched`), classe de status (`2xx` a `5xx`) |
| `finbank.persistence.failures` | contador | classe da falha (`TEMPORARY_UNAVAILABLE` na API; classes da DEV-058 no worker) |
| `finbank.pix.payments` | contador | resultado, motivo (`NONE` quando concluído), modalidade |
| `finbank.educational_credits` | contador | resultado |
| `finbank.integrity.refusals` | contador | tipo de operação (`PIX_PAYMENT`, `EDUCATIONAL_CREDIT`, `PIX_AUTOMATIC`) |
| `finbank.workspace.preparations` | contador | resultado (`FAILED` para falha técnica; o reinício de turma, DEV-075, com `RESET` e `RESET_*`) |
| `finbank.pix_automatic.executions` | contador | resultado, motivo |
| `finbank.outbox.deliveries` | contador | resultado |
| `finbank.retries` | contador | tipo (`OCCURRENCE`, `OUTBOX`) |
| `finbank.worker.cycles` | contador | resultado |
| `finbank.worker.last_cycle_age` (s) | gauge | — |
| `finbank.backlog` | gauge | fila (`OCCURRENCE_DUE`, `OCCURRENCE_SUSPENDED`, `OUTBOX_PENDING`, `OUTBOX_RETRY`), somada em todas as turmas |
| `finbank.process.memory` (bytes) | gauge | — (memória residente do processo; DEV-064) |
| `finbank.process.cpu.time` (s) | contador | — (CPU do processo, usuário e sistema; DEV-064) |

- **Cardinalidade:** cada instrumento aceita só os atributos da sua lista (`src/observability/metrics.ts`), de conjuntos fechados; o preload transforma a lista em views do SDK, que descartam qualquer outro atributo. Valor fora do formato restrito vira `OTHER`. Nunca turma, cliente, pagamento, trace, chave PIX, e-mail ou valor. As instrumentações automáticas de HTTP e `pg` não medem (medidor no-op e views de descarte).
- **Onde se mede:** nos adaptadores, junto do resultado já anotado nos traces, depois da transação; no log de acesso HTTP; no laço do worker. Repetição idempotente não conta de novo. Domínio, aplicação e PaymentExecution não medem (teste de arquitetura).
- **Processo e sinal de vida (DEV-064):** memória e CPU são registradas pelo preload logo na partida e enviadas a cada 15 s, mesmo sem operações; o dashboard da stack usa a chegada delas para mostrar "sem dados" quando o serviço para.
- **Contadores em zero na partida (DEV-086):** cada processo inicia em 0 as combinações de resultado e motivo que pode contar (`ZERO_START` em `src/observability/metrics.ts`), para a primeira operação já aparecer como aumento no Prometheus. Resultados raros de pedido inválido nascem só quando ocorrem.
- **Filas:** o worker lê os totais a cada ciclo agendado, só com as métricas ligadas (consulta agregada, só leitura).
- **Falha:** envio periódico e assíncrono, 2 s por envio; Collector fora do ar, lento ou com erro não muda respostas, saldos, lançamentos, auditoria nem logs. Métrica não substitui ledger, auditoria nem reconciliação.
- **Testes:** `test/unit/observability/metrics.spec.ts` (lista, descarte, configuração), `test/integration/observability/metrics.process.spec.ts` (build real, receptor local, PostgreSQL real: contadores contra operações reais, varredura de identificadores, três falhas do destino) e o teste de métricas em `test/integration/pix-automatic/worker.process.spec.ts`.

## Persistência

- `src/persistence/prisma.service.ts`: adaptador dono do ciclo de vida. Cria o cliente com `@prisma/adapter-pg` (timeout de conexão de 5 s). Na inicialização executa `SELECT 1` (o `$connect` do driver adapter é preguiçoso) e falha imediatamente se o banco estiver indisponível; no encerramento desconecta.
- `src/persistence/database-errors.ts`: toda falha de conexão vira `DatabaseUnavailableError`, com mensagem genérica e somente um código técnico em allowlist (por exemplo `DatabaseNotReachable` ou o código PostgreSQL `28P01`). URL, host, porta, usuário, senha e a causa original não são expostos.
- Banco indisponível na subida: a aplicação registra a mensagem sanitizada e encerra com código 1.
- O `schema.prisma` declara somente os modelos do núcleo de execução financeira (`Workspace`, `Account`, `PaymentOperation`, `LedgerEntry` e os enums `AccountKind` e `OperationType`) e de identidade (`UserIdentity`, `WorkspaceMembership` e os enums de papel e estado). Restrições que o Prisma não expressa ficam na migração SQL (veja a seção Execução financeira).

## Migrações

- Migrações ficam em `prisma/migrations/` e são aplicadas com `npm run prisma:migrate:deploy`.
- A migração `00000000000000_baseline` é técnica: valida o mecanismo e não cria tabelas.
- A migração `20261119000000_payment_execution_core` é aditiva: cria as tabelas do núcleo financeiro e, em SQL manual, os `CHECK`s, o índice parcial e os triggers de imutabilidade e equilíbrio.
- A migração `20261121000000_runtime_role_privileges` cria, se não existir, o papel de grupo `finbank_runtime` (o migrador precisa poder criar papéis: superusuário ou `CREATEROLE`; vale no Compose e nos testes) e concede somente os privilégios da execução (veja Papéis no banco). Toda migração futura que criar tabela deve conceder explicitamente o que a execução precisa: o teste da matriz de privilégios acusa divergência.
- A migração `20261120000000_payment_reversal_reconciliation` é aditiva: acrescenta o tipo da operação (as existentes ficam `TRANSFER`) e o vínculo do estorno e, em SQL manual, o `CHECK` de coerência do vínculo, o trigger que confere o estorno contra a operação de origem e o trigger que impede alterar a identidade da conta.
- A migração `20261123000000_identity_membership` é aditiva: cria identidades e vínculos, sem dados iniciais, e concede só leitura à execução.
- A migração `20261124000000_identity_profile` acrescenta perfil, e-mail e alias. Se houver identidade ou vínculo cadastrado, ela para sem alterar nada (perfil e e-mail não podem ser deduzidos). Nesse caso o Prisma registra a migração como falha: trate os dados e use `prisma migrate resolve --rolled-back 20261124000000_identity_profile` antes de aplicar de novo.
- A migração `20261125000000_password_session` é aditiva: cria credenciais e sessões, sem dados iniciais, com as concessões da execução.
- A migração `20261126000000_authentication_control` é aditiva: cria o contador de tentativas.
- A migração `20261202000000_workspace_modality_enrollment` é aditiva: acrescenta a modalidade (existentes ficam `ISOLATED`) e cria as revisões do código de inscrição, sem códigos.
- A migração `20261201000000_simulation_clock` é aditiva: cria as revisões do relógio simulado, só de inserção; nenhum workspace ganha revisão gravada.
- A migração `20261129000000_educational_config` é aditiva: cria as revisões da configuração educacional, só de inserção.
- A migração `20261128000000_temporary_credential` é aditiva: cria a credencial temporária, a invalidação da senha e o escopo da sessão; senhas e sessões existentes continuam valendo.
- A migração `20261127000000_administration` é aditiva: cria a auditoria, restringe a mudança de estado de facilitador e concede o estado da identidade à execução.
- A suíte de integração aplica as migrações no `global-setup.ts` e verifica em banco descartável: as migrações registradas em ordem, repetir é idempotente, as restrições manuais existem no catálogo do PostgreSQL, `migrate status` informa banco atualizado e `migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` não encontra divergência.
- Não executar reset nem migração destrutiva em banco persistente sem autorização explícita.

## Testes

- `test/unit/`: configuração, sanitização de erros, mapeamento do `HealthService` (readiness e transições de log), matriz dos modos educacionais (`education/`), domínio e lógica de decisão do PaymentExecution (`payment-execution/`), cálculo da reconciliação (`reconciliation/`) e regras de arquitetura (`architecture.spec.ts`), sem banco.
- `test/integration/`: o `global-setup.ts` sobe um container `postgres:18.6-alpine` efêmero (porta aleatória, sem volume) via Testcontainers e o remove ao final. Cobre conexão real, abertura/encerramento de sessões (`pg_stat_activity`), indisponibilidade, credencial incorreta, timeout, migrações e bootstrap HTTP. Nunca substituir PostgreSQL por SQLite.
- `test/integration/health.api.spec.ts`: contrato HTTP de health com PactumJS (3.9.1), contra um container PostgreSQL próprio. Cobre:
  - banco disponível;
  - banco recusando conexões (`ALLOW_CONNECTIONS false` e conexões encerradas);
  - recuperação;
  - banco sem resposta (`docker pause`, caminho do timeout);
  - banco parado.

  Em todos os cenários verifica que o payload não traz dados sensíveis e que o liveness continua 200.
- `test/integration/payment-execution/`: atomicidade (com falha real injetada no PostgreSQL), idempotência sequencial e paralela, concorrência (débitos disputando saldo e transferências cruzadas), isolamento entre dois workspaces, imutabilidade e equilíbrio do ledger, estorno (sequencial, paralelo e concorrente com transferências) e restrições do estorno e da conta por SQL direto. `test/integration/reconciliation.spec.ts` cobre a reconciliação, inclusive operações desequilibradas gravadas com as restrições desligadas só no teste, e `test/integration/migration-upgrade.spec.ts` aplica a migração do estorno sobre um banco separado que já tem dados no formato anterior. Cada teste cria seu próprio workspace, porque operações e lançamentos não podem ser apagados. `test/integration/reconciliation/` cobre o bloqueio por divergência (DEV-044): alcance de cada divergência, recusa em cada movimentação, idempotência e concorrência dos bloqueios, liberação, imutabilidade e privilégios (serviços), as rotas do facilitador (PactumJS) e a linha de comando (processo real). As divergências são criadas pelo dono do banco, só no teste, dentro de uma transação.

## Integração contínua (DEV-074)

`.github/workflows/verify.yml` roda a cada push para `main` e em pull request, em três jobs: `verify`, `test:integration` e `test:contract`. A integração e o contrato sobem PostgreSQL real descartável (Testcontainers) no Docker do runner. Sem segredos, só com permissão de leitura, com as actions fixadas por SHA de commit e sem depender de outros repositórios. Não publica nem implanta nada. Como o `verify` começa pela auditoria, um aviso publicado depois pode deixar a verificação vermelha sem mudança de código.

## Contrato com a interface web (Pact, DEV-021)

`test/contract/` verifica `pacts/finbank-v2-web-finbank-v2-api.json` (cópia versionada do `finbank-v2-web`) contra a aplicação real, com PostgreSQL real e sessões reais. O filtro de requisição troca o cookie e o token de exemplo pelos do contexto preparado. Remover ou renomear campo, ou trocar código de erro que a interface lê, faz a verificação falhar. Desde a DEV-033 o pacto cobre também a abertura de conta e a consulta da solicitação (estados preparam turmas novas com o alias da abertura, porque solicitações, clientes e contas não são apagáveis) e a conta própria com o extrato (conta aberta pelo PaymentExecution e créditos educacionais reais). Desde a DEV-034, também a turma e as solicitações pelo facilitador: cada escrita com revisão usa uma turma própria com identificador fixo, criada pelo estado na revisão 0 (as revisões não são apagáveis), e as decisões usam solicitações com identificador fixo. Desde a DEV-036, também a preparação de turma: o relatório usa `fromProviderState`, porque o identificador nasce no estado do provedor, que faz uma preparação real por HTTP. Desde a DEV-035, também a conta do cliente pelo facilitador: cada estado define a situação da conta do contrato, o histórico é gravado uma vez por execução, a turma arquivada tem conta aberta antes de arquivar e a chave de crédito em conflito vem de um crédito real por HTTP. Mudou o pacto: copie o arquivo da web e rode `npm run test:contract`. O binário nativo vem de dependência opcional, sem install script, e a telemetria do pacote fica desligada; sem suporte à plataforma, só este comando não roda.

## Health checks (DEV-005)

| Rota | Banco disponível | Banco indisponível |
|---|---|---|
| `GET /health/live` | `200 {"status":"ok"}` | `200 {"status":"ok"}` (processo vivo; não consulta dependências) |
| `GET /health/ready` | `200 {"status":"ok","checks":{"database":"up"}}` | `503 {"status":"unavailable","checks":{"database":"down"}}` |

- Ambas respondem com `Cache-Control: no-store`. A rota antiga `GET /health` foi substituída e responde 404.
- **Readiness:** executa `SELECT 1` a cada chamada (`PrismaService.ping`), com limite técnico de 2 s (`READINESS_TIMEOUT_MS`). Esse limite não é um SLO. Estourar o limite conta como `down`. Quando o banco volta, a readiness se recupera sozinha, sem reiniciar a aplicação.
- **Payload:** nunca inclui mensagem de erro, código, host, porta, usuário, URL ou nome do banco.
- **Log:** o motivo sanitizado (por exemplo `DatabaseNotReachable` ou `PingTimeout`) vai só para o log (`health.database`), e apenas na mudança de estado (`DOWN` em `warn`, `UP` em `info`).
- **Banco indisponível na subida:** continua sendo fail-fast, com código de saída 1 (DEV-003).
- **Healthcheck de container:** `dist/healthcheck.js` chama `http://127.0.0.1:$PORT/health/ready` e sai com 0 só em HTTP 200. Usa o mesmo parser de `PORT` da aplicação e tem timeout de 2,5 s. O Compose do `finbank-v2-infra` usa esse script.

## Identidade e vínculos (DEV-014 e DEV-015)

`src/identity/` responde se uma identidade acessa um workspace e com qual papel (`CUSTOMER` ou `FACILITATOR`), por meio de `WorkspaceAccessService.resolve(identityId, workspaceId)`:

- **Perfis:** `CUSTOMER` pertence a exatamente um workspace e só acessa o próprio; `FACILITATOR` é global e só acessa onde tem vínculo administrativo `ACTIVE`.
- **Nega por padrão:** a identidade precisa estar `ACTIVE`. Qualquer outro caso produz o mesmo `ACCESS_DENIED`, sem revelar o que existe.
- **Erros:** `INVALID_INPUT` (identificador que não é UUID em minúsculas; o banco não é consultado) e `ACCESS_CHECK_FAILED` (falha do banco, sem a causa original; nunca concede acesso).
- **Sem cache:** revogar um vínculo ou desativar uma identidade vale na consulta seguinte.
- **Não é autenticação:** quem chamar precisa fornecer uma identidade já autenticada.
- **E-mail (`domain/email.ts`):** sem espaços externos, em minúsculas, ASCII, até 254 caracteres; pontos e sufixos com `+` preservados. Único por workspace entre clientes e único entre facilitadores. O banco recusa a forma não normalizada.
- **Alias (`domain/workspace-alias.ts`):** opcional e único, 3 a 40 caracteres `a-z`, `0-9` ou hífen (sem hífen nas pontas). Localiza o workspace, não é credencial, e pode passar a outro workspace numa transação (liberar e depois atribuir).
- **Banco:** vínculo só para facilitador, um por par (workspace, identidade); identificador, perfil e workspace da identidade e identificador do workspace são imutáveis (`23001`); perfil, papel e estados sem valor padrão; a execução só lê, exceto o estado de clientes (DEV-019).

## Autenticação por HTTP (DEV-017)

Contrato completo: `GET /api/v1/openapi.json` (OpenAPI 3.1).

| Rota (`/api/v1/auth`) | Uso |
|---|---|
| `GET /csrf` | Token do contexto; sem sessão, cria o contexto pré-autenticado |
| `POST /customer/login` | `alias`, `email`, `password` |
| `POST /facilitator/login` | `email`, `password` |
| `GET /me` | Identidade, perfil, workspace e prazos |
| `POST /logout`, `POST /logout-all` | 204; removem os cookies |
| `POST /password/change` | `currentPassword`, `newPassword`; abre nova sessão |
| `POST /password/recovery` | `newPassword`; só na sessão restrita, abre sessão normal |

Uso com qualquer cliente que guarde cookies:

```sh
BASE=http://127.0.0.1:13000/api/v1/auth
curl -c jar -b jar $BASE/csrf                       # {"csrfToken":"..."}
curl -c jar -b jar -H 'X-CSRF-Token: <token>' -H 'Content-Type: application/json' \
  -d '{"email":"pessoa@example.test","password":"..."}' $BASE/facilitator/login
curl -b jar $BASE/me                                # use o novo csrfToken do login nos próximos POST
```

- **Cookies:** `__Host-finbank_session` e `__Host-finbank_preauth` (`HttpOnly`, `SameSite=Strict`, `Secure`, `Path=/`, sem `Domain`). O segredo nunca vai no corpo. O modo é `COOKIE_TRANSPORT`: `secure` (padrão, exige HTTPS) ou `local-http` (sem `Secure` e sem prefixo; as rotas de autenticação só atendem `Host` de loopback).
- **CSRF:** todo `POST` exige `X-CSRF-Token` do contexto atual, inclusive o login. O token deriva do segredo do contexto e muda após login e troca de senha (ambos devolvem o novo). `Sec-Fetch-Site: cross-site` é recusado. Não há CORS.
- **Contexto:** uma identidade por contexto; novo login bem-sucedido encerra a sessão anterior do mesmo contexto. Contextos diferentes convivem. O contexto pré-autenticado não tem estado no servidor: depois do login, deixa de valer no contexto autenticado.
- **Limite de tentativas:** por login (perfil, alias e e-mail), exista ou não, e por identidade na troca de senha. A 5ª falha em 15 min restringe por 30 s; cada falha seguinte dobra, até 15 min. Durante a restrição a resposta é 429 com `Retry-After`, mesmo com senha correta. Sucesso zera. Não há bloqueio permanente nem limite por IP. Logins corretos paralelos são aceitos (até 50 em espera por login).
- **Erros:** Problem Details (RFC 9457) com `code` estável e `correlationId`; `X-Correlation-ID` válido (8 a 64 caracteres `A-Z a-z 0-9 . _ -`) é devolvido. Nunca repetem valores recebidos.
- **Entrada:** JSON UTF-8 sem compressão, até 10 KiB, com exatamente os campos do contrato.

Um ambiente novo não tem quem possa entrar: crie o acesso pela linha de comando do operador (veja Administração).

## Autorização por operação (DEV-018)

`src/access/` tem a guarda de todas as rotas. Cada rota declara a política com um decorador de `src/http/access-policy.ts`; **rota sem política é negada (403)** e acusada por teste.

| Rota (`/api/v1/facilitator`) | Uso |
|---|---|
| `GET /workspaces?limit=20&offset=0` | Workspaces com vínculo ativo do facilitador: `{ items, nextOffset }`; `limit` de 1 a 100 |
| `GET /workspaces/{workspaceId}` | Um workspace com vínculo ativo |

- **Ordem:** política, transporte e cookies, sessão (401), perfil (403), CSRF em métodos que alteram estado (403), workspace (404).
- **404:** workspace inexistente, sem vínculo, com vínculo revogado ou identificador malformado recebem a mesma resposta. Falha do banco é 503 e nunca concede acesso.
- **Sem cache:** vínculo, identidade e sessão são conferidos a cada requisição. O workspace vem só do caminho; cabeçalho, query e corpo não influenciam.
- **Rota nova com workspace:** use `{workspaceId}`, `@FacilitatorWorkspaceAccess()` e `@CurrentWorkspace()` (nunca `@Param`), e inclua-a na matriz de `test/integration/access/`. A guarda não cobre revogação concorrente: escritas devem reconferir o acesso na própria transação.
- **Rota de cliente (DEV-032):** `@CustomerAccess()`, sem workspace no caminho. A guarda resolve o workspace pela sessão (o da identidade, imutável) e reconfere a identidade a cada requisição; `@CurrentWorkspace()` entrega esse acesso. Facilitador nessas rotas recebe 403.

## Administração (DEV-019)

**Operador, por linha de comando** (`src/admin.ts`; no Compose, `scripts/admin.sh` do `finbank-v2-infra`). Não há endpoint nem identidade criada na subida.

```sh
npm run build
DATABASE_URL=<url do dono> npm run admin -- bootstrap --alias minha-turma --email facilitador@example.test
```

Comandos: `bootstrap`, `workspace create --alias <alias> --modality SHARED|ISOLATED`, `facilitator create|disable|enable|reset`, `membership grant|revoke`, `customer create` e, desde a DEV-044, `reconcile`, `integrity list` e `integrity release` (ver [Bloqueio por divergência](#bloqueio-por-divergência-dev-044)). Sem argumentos, mostra o uso.

- **Modalidade (DEV-026):** `bootstrap` cria o workspace `ISOLATED` (estudo individual); `workspace create` exige `--modality`. `SHARED` (turma) exige código de inscrição no onboarding. A modalidade é fixa na criação, também no banco (trigger), e é distinta de `FINBANK_ENVIRONMENT`.

- Conecta como dono do esquema, porque a execução não cria identidades, credenciais, vínculos nem workspaces.
- A senha vem do terminal, sem eco e com confirmação, ou de uma linha da entrada padrão; nunca de argumento ou variável. Saída e erros não trazem senha, e-mail nem SQL.
- `bootstrap` é idempotente, não altera senha existente e não reverte desativação nem revogação. Saída: 0 sucesso ou sem mudança; 1 falha; 2 uso; 3 conflito.

**Facilitador, por HTTP** (`/api/v1/facilitator/workspaces/{workspaceId}`):

| Rota | Uso |
|---|---|
| `GET /customers` | `customerId`, `email` e `status`, paginados |
| `POST /customers/{customerId}/disable` | Desativa e encerra as sessões |
| `POST /customers/{customerId}/enable` | Reativa, sem restaurar sessões |
| `POST /enrollment-code` | Gera ou rotaciona o código de inscrição e o devolve só nesta resposta; o anterior deixa de valer |
| `DELETE /enrollment-code` | Revoga o código vigente; sem vigente, nada muda |

- Repetir devolve o mesmo estado. Cliente de outro workspace, inexistente ou malformado é o mesmo 404. O vínculo é reconferido na transação, com trava consultiva por facilitador.
- **Só o operador muda o estado de um facilitador**, também no banco (trigger).
- **Auditoria (`audit_record`):** ator, perfil, workspace, operação, recurso, resultado, instante real e correlação, na mesma transação da mudança; sem ela, a mudança não acontece. Só inserção, inclusive para o dono. Sem senha, e-mail ou segredo. Recusas não são registradas. Quem é dono do banco pode desligar triggers: a auditoria não protege contra o operador.

**Código de inscrição (DEV-026):** controla a participação no onboarding; não é alias, senha nem credencial de acesso.

- Formato `XXXX-XXXX-XXXX` (Crockford, sem I, L, O e U; 60 bits de `node:crypto`). Grava-se só o SHA-256 do código normalizado, em revisões só de inserção (`workspace_enrollment_code`; sem hash = revogado), com auditoria `ENROLLMENT_CODE_ISSUE`/`ENROLLMENT_CODE_REVOKE` na mesma transação, sem o código. Não expira: vale até ser rotacionado ou revogado.
- `GET /facilitator/workspaces` e `/{workspaceId}` trazem `modality`, `status` e `enrollment` (`active`, `revision`, `required`), nunca o código nem o hash. Workspace arquivado: 409 `WORKSPACE_ARCHIVED` na geração e na revogação.
- `EnrollmentService.check(workspaceId, código)` devolve `ACCEPTED`, `REQUIRED` ou `INVALID`: aceita minúsculas e ausência de hífens e compara em tempo constante; `SHARED` sem código vigente fica fechado; `ISOLATED` sem código vigente aceita sem código. O limite de tentativas fica com quem chamar (onboarding).

## Recuperação de acesso (DEV-020)

| Quem recupera | Como se emite |
|---|---|
| Cliente | Facilitador vinculado: `POST /api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/password-reset` |
| Facilitador | Operador: `facilitator reset --email` na linha de comando |

1. **Emitir** invalida na hora a senha e as sessões da pessoa, revoga a credencial anterior e mostra a nova **uma única vez** (100 bits, guardada só como Argon2id). Repetir emite outra.
2. A pessoa entra pelo **mesmo login**, com a credencial no campo `password`. O uso é único; expirada, usada ou revogada é recusada como qualquer credencial inválida. Desativada, a pessoa não entra; a credencial não é revogada.
3. A **sessão restrita** (`passwordChangeRequired: true`) só permite `csrf`, `me`, `logout`, `logout-all`, novo login e `password/recovery`. O resto, inclusive rota futura, recebe 403 `PASSWORD_CHANGE_REQUIRED`.
4. `POST /api/v1/auth/password/recovery` define a senha (diferente da credencial), encerra as sessões e abre uma normal. Abandonada a sessão restrita, é preciso nova emissão.

- 409 `IDENTITY_STATE_CONFLICT`: identidade desativada ou sem senha cadastrada.
- Emissão, uso, conclusão e toda troca de senha são auditados na mesma transação; se a auditoria falha, a operação não acontece.
- No banco, a execução só emite para clientes e não muda prazo, hash ou dono; credencial terminada não volta e o escopo da sessão é imutável.
- Quem emite vê a credencial: entregue-a só à pessoa.

## Senha e sessões (DEV-016)

`src/authentication/` oferece `AuthenticationService`: `loginCustomer` (alias, e-mail e senha), `loginFacilitator` (e-mail e senha), `validate`, `logout`, `logoutAll` e `changePassword`. Login e troca de senha só são expostos por `LimitedAuthenticationService`, que aplica o limite de tentativas.

- **Senha:** 12 a 128 caracteres (pontos de código), sem composição obrigatória; não é aparada, normalizada nem truncada. Persistida só como Argon2id do `node:crypto` (19 MiB, 2 passagens, paralelismo 1), em formato PHC com sal próprio.
- **Recusa de login:** sempre `INVALID_CREDENTIALS`, sem sessão. Sem credencial correspondente, executa a mesma verificação contra um hash fictício; isso reduz a diferença de tempo, sem prometer tempo idêntico.
- **Sessão:** segredo aleatório de 256 bits entregue uma vez; o banco guarda só o SHA-256. Cada `validate` renova a inatividade até o prazo absoluto. O relógio é sempre o do banco. O workspace do cliente vem da identidade: trocar o alias não move a sessão.
- **Estados terminais:** um trigger impede reativar sessão encerrada, renovar sessão expirada ou mudar seus dados de origem (`23001`).
- **Concorrência:** login, troca de senha, encerramento geral e desativação da identidade são serializados pela linha da credencial. Desativar encerra as sessões por trigger; reativar não as restaura.
- **Troca de senha:** exige sessão válida e senha atual; troca, encerra todas as sessões e abre uma nova na mesma transação.
- **Erros:** `INVALID_CREDENTIALS`, `SESSION_INVALID`, `SESSION_EXPIRED`, `PASSWORD_POLICY` e `AUTHENTICATION_FAILED`, sem valores recebidos nem causa original. O módulo não escreve logs.
- **Privilégios:** a execução lê e atualiza o hash da credencial, mas não cria credencial; na sessão, insere, lê e altera só atividade, prazo de inatividade e encerramento. Sessões antigas não são apagadas.

## Modos educacionais (DEV-006, DEV-022)

`src/education/` é domínio puro: não importa NestJS, HTTP nem Prisma, e não depende dos demais módulos. A persistência, o serviço e as rotas (DEV-023) ficam em `adapters/`, `application/` e `http/`. Os identificadores de defeito são opacos (`d-` + 16 hexadecimais) e não descrevem o defeito. Presets de laboratório são indexados pelo SHA-256 de um código de laboratório: o código nunca fica no repositório, e o hash não é autorização.

- **Padrão sem defeitos:** workspace sem configuração resolve `STUDENT` com preset `NONE`, revisão 0. `ALL` e `LAB` só valem escritos na alteração; `STUDENT` sem preset é rejeitado; `CONTROLLED` começa vazio.
- **Quem lê e altera:** o ator é o acesso confirmado pela autorização (`WorkspaceAccess`). Só `FACILITATOR` do próprio workspace lê ou altera, conferido antes de interpretar o conteúdo; `CUSTOMER` é recusado.
- **Catálogo (`defect-catalog.ts`):** versão `AAAA.MM.N`, lista pública de operações (`OPERATION_KEYS`, desde a DEV-051 com todas as operações de cliente, independentemente de haver defeito, desde a DEV-081 com a etapa de geração das competências do PIX Automático, `PIX_AUTOMATIC_OCCURRENCE_SYNC`, e desde a DEV-082 com a etapa de execução das competências reivindicadas pelo worker, `PIX_AUTOMATIC_OCCURRENCE_EXECUTE`) e, por defeito, operações afetadas e incompatibilidades simétricas. `validateCatalog` recusa o que estiver fora disso e presets com par incompatível. O catálogo vigente (`2026.12.1`, DEV-053) tem um defeito (operação `ACCOUNT_OPENING_REQUEST`, `affectsSecurity: false`, `ISOLATED` e `SHARED`) e um preset; nenhum vale sem escolha explícita na configuração da turma. Revisões gravadas com a versão anterior ficam `stale` até uma nova escolha.
- **Política (`educational-policy.ts`):** `affectsSecurity` nunca em `SHARED`; resultado na ordem do catálogo, imutável; combinação incompatível é rejeitada (sem precedência); cada alteração cria a revisão seguinte com a versão do catálogo; revisão criada com outra versão do catálogo não ativa nada (`stale`).
- **Por operação:** `isDefectActive(resolvida, operação, defeito, catálogo)` só é verdadeiro para defeito resolvido no workspace e declarado para a operação; operação desconhecida é erro.
- **Mensagens:** citam o campo e a regra, nunca o valor recebido, o código nem o hash.

**Configuração por workspace (DEV-023):** `GET` e `PATCH /api/v1/facilitator/workspaces/{workspaceId}/flags`, só para facilitador vinculado.

- Sem revisão gravada, vale a revisão 0 (`STUDENT`/`NONE`); consultar não grava. A resposta traz `revision`, `catalogVersion`, `stale`, `mode`, o tipo do preset, `enabledDefectIds`, `environment` e `availableDefectIds`.
- `PATCH` recebe `{ "baseRevision": n, "configuration": { ... } }`; `baseRevision` diferente da vigente é 409 `CONFIGURATION_CONFLICT`. Configuração recusada é 422 `EDUCATIONAL_CONFIG_INVALID`, sem detalhe; corpo fora do formato, 400.
- Cada alteração grava a revisão seguinte (tabela `educational_config_revision`, só inserção também para o dono) e a auditoria na mesma transação; o vínculo é reconferido nela. Grava-se o hash do código de laboratório, nunca o código, e a resposta mostra só `{ "kind": "LAB" }`.
- O ambiente vem de `FINBANK_ENVIRONMENT`.

**Consulta pelos casos de uso (DEV-051):** porta `DefectSwitch` (`application/defect-switch.ts`, token `DEFECT_SWITCH`), único ponto da educação que outros módulos podem importar. O `EducationModule` é global e exporta só essa porta. O worker, sem NestJS, compõe a mesma porta à mão em `src/worker.ts` (DEV-081), com o armazenamento da configuração, o catálogo e o próprio `FINBANK_ENVIRONMENT`. No ciclo do worker, a consulta da etapa de execução acontece uma vez por turma, só quando há reivindicações, e o resultado segue ao executor como um sinal (DEV-082).

- `isActive({ workspaceId }, operação, defeito)`: lê a revisão vigente do workspace a cada consulta (sem cache), resolve com o catálogo e o ambiente e aplica `isDefectActive`. O workspace vem do acesso confirmado ou da resolução que o próprio caso de uso já faz, nunca de um campo enviado pelo cliente.
- Operação fora de `OPERATION_KEYS` é erro de programação. Falha de leitura da configuração resulta em inativo, sem registro: a operação segue o comportamento padrão.
- Sem escolha explícita na configuração da turma, a resposta é inativo. A abertura de conta (DEV-053) consulta a porta com o workspace resolvido pelo alias; os testes públicos cobrem o comportamento padrão.
- Geração das competências do PIX Automático (DEV-081): os quatro casos de uso que a disparam (aprovação, mudança do relógio, varredura e ciclo do worker, uma vez por turma e por ciclo) consultam a porta antes da transação, pela função `occurrenceVariant` da aplicação do PIX Automático, e entregam o resultado ao adaptador (`syncOccurrencesWithin`). O módulo do relógio recebe só essa função, na composição.
- PaymentExecution (ledger e saldos) e reconciliação nunca dependem da educação (teste de arquitetura). A porta não registra logs nem spans.
- Fora dos testes, o catálogo é sempre o de `defect-catalog.ts`; os testes trocam o provider `EDUCATIONAL_CATALOG` por um catálogo fictício.

Os testes ficam em `test/unit/education/` e `test/integration/education/` (PostgreSQL real, duas turmas), com catálogo e operações fictícios (`fixture-catalog.ts`) que só existem nos testes e não correspondem a nenhum laboratório.

## Execução financeira (DEV-010)

`src/payment-execution/` é o único caminho que altera saldos. Não há controller nem rota.

- `domain/`: centavos como `bigint` (o tipo `number` é rejeitado), positivos e limitados ao maior `BIGINT` do PostgreSQL (limite técnico, não de negócio); comando de movimentação validado sem coerção; par de lançamentos (débito negativo, crédito positivo) com soma zero; impressão digital SHA-256 do conteúdo; erros tipados com mensagens fixas, sem valores, identificadores ou chaves.
- `application/`: `PaymentExecutionService.openAccount` (saldo zero) e `execute`; a porta `PaymentExecutionStore` é uma unidade de trabalho transacional e toda a decisão financeira fica no serviço.
- `adapters/`: transação interativa do Prisma em `READ COMMITTED`. Ordem: registra a operação com `ON CONFLICT (workspace_id, operation_key) DO NOTHING` (chamadas concorrentes com a mesma chave esperam a primeira terminar); se a chave existe, compara a impressão digital e devolve o resultado original (`replayed: true`) ou `IDEMPOTENCY_CONFLICT`; trava as duas contas com `FOR NO KEY UPDATE` em ordem de id; grava os lançamentos e os dois saldos. Sem retry automático.
- **Contas:** `STANDARD` nunca fica negativa (`INSUFFICIENT_FUNDS`); `CONTRA` é a contrapartida única do workspace e pode ficar negativa, para financiar contas pelo próprio `execute`.
- **Workspace:** chave de escopo de dados, não autorização. Chaves estrangeiras compostas `(workspace_id, account_id)` impedem misturar workspaces; conta inexistente ou de outro workspace devolve o mesmo `ACCOUNT_NOT_FOUND`.
- **No banco:** `UPDATE`, `DELETE` e `TRUNCATE` em `payment_operation` e `ledger_entry` são rejeitados (SQLSTATE `23001`); um trigger adiado para o commit exige dois lançamentos por operação, com débito e crédito iguais ao valor; `CHECK`s cobrem valor positivo, contas distintas e saldo não negativo de `STANDARD`.
- Uma operação rejeitada não é registrada: a mesma chave pode ser usada numa nova tentativa.
- Fora deste módulo: reconciliação (`src/reconciliation/`), rotas, autenticação e PIX.

## Estados, crédito educacional e modalidade (DEV-024)

- **Estados:** workspace `ACTIVE`/`ARCHIVED` e conta `ACTIVE`/`BLOCKED` (a contrapartida nunca fica bloqueada). Toda movimentação (transferência, estorno, crédito) confere os dois dentro da transação: conta comum bloqueada em qualquer lado dá `ACCOUNT_BLOCKED`; workspace arquivado, `WORKSPACE_ARCHIVED`. Repetir uma operação já executada devolve o resultado original mesmo depois da mudança de estado, porque não movimenta nada.
- **Concorrência:** a movimentação toma a trava consultiva compartilhada `finbank:workspace:<id>` (o arquivamento deve pedir a exclusiva) e lê o estado da conta sob a trava de linha que já usa; bloqueio e arquivamento concorrentes ficam antes ou depois, nunca no meio.
- **Crédito educacional:** `PaymentExecutionService.credit({ workspaceId, operationKey, accountId, amountCents })` debita a contrapartida do workspace e credita a conta comum, tipo `EDUCATIONAL_CREDIT`, com idempotência própria (impressão digital versão 3). Não é estornável. Aceita `ceilingCents` opcional: teto do total de créditos da conta, conferido sob a trava (fora da impressão digital); `creditWithin` roda a mesma lógica na transação de quem chama (DEV-031). Autorização fica com o caso de uso. Sem contrapartida: `CONTRA_ACCOUNT_MISSING`; conta não comum: `ACCOUNT_NOT_ELIGIBLE`.
- **Modalidade:** `modality` opcional na transferência (`PIX_KEY`, `PIX_COPY_PASTE`, `PIX_QR_STATIC`), gravada e comparada pela idempotência (versão 4; sem modalidade, a versão 1 de sempre).
- **No banco:** lançamento em conta bloqueada ou workspace arquivado é recusado também para o dono; modalidade só em transferência; crédito só da contrapartida para conta comum. A execução não altera estado de conta nem de workspace.
- **Migração `20261130000000_payment_states_credit`:** aditiva; registros existentes ficam `ACTIVE` e as operações, sem modalidade.

## Onboarding (DEV-027 a DEV-029)

`src/onboarding/`: solicitação de abertura de pessoas fictícias. Pela política do workspace, é aprovada na própria submissão (`AUTOMATIC`, padrão) ou fica `PENDING` para o facilitador decidir (`MANUAL`, DEV-029).

- **Rota:** `POST /api/v1/onboarding/requests`, sem sessão. Usa o contexto pré-autenticado do login: `GET /api/v1/auth/csrf` e o cabeçalho `x-csrf-token`. Não abre sessão; com sessão restrita, 403 `PASSWORD_CHANGE_REQUIRED`.
- **Corpo:** exatamente `alias`, `enrollmentCode` (opcional), `name`, `cpf`, `birthDate`, `email`, `phone` e `password`. Resposta 201 `{ "requestId", "status": "APPROVED" }` (o cliente entra em seguida pelo login de cliente, com alias, e-mail e a senha da solicitação) ou, em `MANUAL`, `{ "requestId", "status": "PENDING", "statusCredential", "statusCredentialExpiresAt" }`.
- **Validações (400 `VALIDATION_ERROR` com `errors[].field`, sem eco):** nome aparado, com espaços únicos, 2 a 120 caracteres; CPF com ou sem máscara, dígitos verificadores, sem sequência repetida; nascimento `YYYY-MM-DD` real, desde 1900-01-01 e não posterior à data simulada; e-mail pela normalização do login; telefone com `+55` opcional, DDD sem zero, 10 ou 11 dígitos (com 11, começa por 9); senha pela política de sempre.
- **Idade:** 18 anos completos na data simulada do workspace, inclusive no aniversário; quem nasceu em 29/02 completa em 01/03 nos anos não bissextos. Menos que isso: 422 `ONBOARDING_UNDERAGE`. A solicitação grava a data simulada e a revisão do relógio usadas.
- **Inscrição:** 422 `ENROLLMENT_CODE_REQUIRED` ou `ENROLLMENT_CODE_INVALID` conforme a modalidade e o código vigente. Códigos inválidos contam no limite de tentativas do login (mesmas variáveis `LOGIN_*`), por alias e e-mail: 429 `RATE_LIMIT_EXCEEDED` com `Retry-After`.
- **Unicidade:** CPF e e-mail únicos no workspace entre solicitações não rejeitadas (índices únicos parciais); o e-mail também não pode ser de um cliente do workspace. Repetido: 409 `ONBOARDING_DUPLICATE` com o campo. Alias inexistente: 404; workspace arquivado: 409 `WORKSPACE_ARCHIVED`.
- **Persistência:** tabela `onboarding_request`, com só o hash Argon2id da senha. A execução lê e insere. Nome, CPF, e-mail, telefone e senha nunca aparecem em erros.
- **Aprovação (DEV-028):** numa única transação, sob a trava do workspace: identidade `CUSTOMER` ativa, credencial com o hash da solicitação, conta comum `ACTIVE` com saldo zero (aberta por `openCustomerAccount`, no adaptador do PaymentExecution, na mesma transação), vínculo em `customer_account`, solicitação `APPROVED` com `identity_id` e `decided_at`, e auditoria `ONBOARDING_APPROVE` com ator `SYSTEM`. Qualquer falha desfaz tudo; nenhuma operação ou lançamento é criado.
- **Identidades pela execução (DEV-028):** a API só insere identidade de cliente ativo com workspace e só senha de cliente; triggers no banco recusam o resto (`42501`). Facilitador, vínculo administrativo e workspace continuam só do operador. `customer_account` é única por cliente e por conta, exige o mesmo workspace e conta comum, e nunca muda.
- **Política de aprovação (DEV-029):** `GET` e `PATCH /api/v1/facilitator/workspaces/{workspaceId}/onboarding-policy`, com `{ "baseRevision", "mode": "AUTOMATIC" | "MANUAL" }`; revisões só de inserção (`onboarding_policy_revision`), revisão 0 = `AUTOMATIC`; base desatualizada 409 `ONBOARDING_POLICY_CONFLICT`; o mesmo modo não grava; auditoria `ONBOARDING_POLICY_CHANGE`. A submissão lê a política na própria transação e grava a revisão usada.
- **Credencial de consulta (DEV-029):** 20 símbolos Crockford (100 bits), mostrada só na resposta da submissão `PENDING`; grava-se o SHA-256 e o prazo de 24 h pelo relógio do banco. `POST /api/v1/onboarding/requests/status` com `{ "requestId", "credential" }` (CSRF do contexto pré-autenticado) devolve só `{ "requestId", "status" }`; credencial errada, vencida ou solicitação inexistente dão o mesmo 404; falhas contam no limite de tentativas do login, por solicitação (429). Não abre sessão.
- **Decisão do facilitador (DEV-029):** `GET .../onboarding-requests?status=&limit=&offset=` (identificador, estado, nome, e-mail, data simulada e instantes; nunca CPF, telefone, hash ou credencial); `POST .../onboarding-requests/{requestId}/approve` cria cliente, senha, conta e vínculo pelo mesmo caminho da aprovação automática; `.../reject` libera CPF e e-mail. Repetir a decisão devolve o estado; a oposta é 409 `ONBOARDING_ALREADY_DECIDED`; e-mail tomado por cliente da linha de comando é 409 `ONBOARDING_DUPLICATE` e a solicitação continua `PENDING`. Auditoria `ONBOARDING_APPROVE`/`ONBOARDING_REJECT` com o facilitador. No banco, a solicitação só passa de `PENDING` a `APPROVED` ou `REJECTED`, uma vez, sem mudar os dados, e não é apagada.
- **Migrações `20261203000000_onboarding_request`, `20261204000000_onboarding_approval` e `20261205000000_onboarding_policy_decision`:** aditivas; solicitações `PENDING` anteriores, sem credencial, aparecem na lista do facilitador.

## Bloqueio de conta (DEV-030)

`src/bank-account/`: estado bancário da conta do cliente (`ACTIVE`/`BLOCKED`), independente do estado da identidade.

- **Rotas (facilitador vinculado):** `GET /api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account` (estado e histórico, do mais recente ao mais antigo); `POST .../account/block` e `.../account/unblock` com `{ "justification" }` (10 a 200 caracteres, sem caracteres de controle).
- **Uma transação:** vínculo e workspace reconferidos (arquivado: 409 `WORKSPACE_ARCHIVED`); a conta é a do vínculo cliente–conta do workspace; `changeAccountStatus`, no adaptador do PaymentExecution, trava a linha da conta como as movimentações e muda só o `status`; histórico em `account_status_change` (só inserção, também para o dono); auditoria `ACCOUNT_BLOCK`/`ACCOUNT_UNBLOCK`, sem a justificativa. O saldo nunca é tocado.
- **Idempotência pelo estado:** o mesmo estado devolve o atual sem histórico nem auditoria.
- **Efeito:** conta bloqueada não envia nem recebe transferências nem créditos (`ACCOUNT_BLOCKED`, desde a DEV-024); o login do cliente continua. Bloqueio e movimentação concorrentes ficam serializados pela trava da linha.
- Cliente alheio, inexistente, malformado ou sem conta: 404. A contrapartida nunca é bloqueada (`CHECK` da DEV-024).
- **Migração `20261206000000_account_status_change`:** aditiva.

## Crédito educacional por HTTP (DEV-031)

- **Rota:** `POST /api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account/educational-credits`, com cabeçalho `Idempotency-Key` (8 a 128 caracteres `A-Z a-z 0-9 - _`) e `{ "amount": "150.00", "justification": "..." }`. Resposta 201 (novo) ou 200 (repetição) com `creditId`, `operationId`, `customerId`, `accountId`, `amount` e `replayed`.
- **Valor:** reais com exatamente duas casas, convertidos a centavos sem arredondar; formato inválido 400. **Limites (L6):** `EDUCATIONAL_CREDIT_MAX_PER_OPERATION` (padrão R$ 1.000,00) e `EDUCATIONAL_CREDIT_MAX_PER_ACCOUNT` (padrão R$ 10.000,00 acumulados por conta), 422 `CREDIT_LIMIT_EXCEEDED`. O acumulado é conferido no PaymentExecution, sob a trava da conta: créditos simultâneos não passam do teto.
- **Uma transação:** vínculo e workspace reconferidos; conta pelo vínculo cliente–conta; contrapartida criada se faltar (`ensureContraAccount`); crédito por `creditWithin`, a mesma lógica do `PaymentExecutionService.credit` na transação de quem chama; registro em `educational_credit` (só inserção, sempre igual à operação do núcleo, por trigger); auditoria `EDUCATIONAL_CREDIT`, sem justificativa.
- **Idempotência:** chave do núcleo = SHA-256 de `educational-credit|ator|chave`. A mesma chave e o mesmo conteúdo (cliente, valor e justificativa) devolvem o crédito original, mesmo depois de bloqueio ou de um limite menor; conteúdo diferente 409 `IDEMPOTENCY_CONFLICT`. A mesma chave de outro facilitador é outra intenção.
- Conta bloqueada 409 `ACCOUNT_BLOCKED`; bloqueio de integridade na conta ou na turma 409 `INTEGRITY_HOLD` (DEV-044); cliente alheio, inexistente, malformado ou sem conta 404; arquivado 409. Crédito não é estornável no MVP.
- **Migração `20261207000000_educational_credit`:** aditiva.

## Saldo e extrato (DEV-032)

Somente leitura: o saldo é o materializado e o extrato são os lançamentos do ledger da conta, lidos por funções de leitura do adaptador do PaymentExecution (`prisma-account-ledger.reader.ts`), sem escrita.

| Rota | Quem | Resposta |
|---|---|---|
| `GET /api/v1/accounts/me` | Cliente (a própria conta) | `{ accountId, status, integrityHold, balance, currency: "BRL" }` |
| `GET /api/v1/accounts/me/statement?limit=20&cursor=` | Cliente | `{ accountId, items, nextCursor }` |
| `GET /api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account` | Facilitador vinculado | Estado, `integrityHold`, histórico e `balance` |
| `GET .../customers/{customerId}/account/statement?limit=20&cursor=` | Facilitador vinculado | O mesmo extrato do cliente |

- **Item:** `entryId`, `operationId`, `type` (`EDUCATIONAL_CREDIT`, `TRANSFER`, `REVERSAL`), `modality` (ou `null`), `direction` (`CREDIT`/`DEBIT`), `amount` (texto decimal, sempre positivo), `status: "COMPLETED"`, `reversesOperationId` (ou `null`) e `occurredAt` (instante real do lançamento). A contrapartida e as contas de terceiros nunca aparecem.
- **Paginação por cursor:** do mais recente ao mais antigo, com desempate pelo identificador do lançamento; `limit` de 1 a 100 (padrão 20); `cursor` é opaco (o `nextCursor` da página anterior, `null` na última). A consulta é sempre restrita à conta da sessão ou do vínculo: um cursor de outra conta só posiciona. Lançamentos novos durante a navegação não repetem nem pulam itens já listados. Parâmetro desconhecido, repetido ou fora do formato: 400.
- Conta bloqueada e workspace arquivado continuam legíveis; cliente sem conta 404; sessão restrita 403 `PASSWORD_CHANGE_REQUIRED`. Leituras não geram auditoria.
- **Período (DEV-041):** `from` e `to` (`AAAA-MM-DD`), opcionais e inclusivos, nas duas rotas de extrato e no histórico PIX.
  - **Base:** o **instante real** do lançamento ou da intenção, no fuso `America/Sao_Paulo`, convertido no PostgreSQL. A data simulada da turma não entra, porque os registros não a guardam.
  - **Recusas (400):** data inválida, início depois do fim e intervalo acima de 366 dias.
  - **Combinação:** o período se combina com o cursor.
- **Migração `20261208000000_ledger_entry_statement_index`:** aditiva (índice do extrato).

## Chaves PIX (DEV-038)

Cadastro, consulta e exclusão das chaves do próprio cliente, e consulta das chaves ativas pelo facilitador. Tudo simulado: sem diretório externo, sem confirmação por SMS ou e-mail. Não movimenta saldo nem resolve chave para pagamento.

| Rota | Quem | Resposta |
|---|---|---|
| `POST /api/v1/pix/keys` com `Idempotency-Key` e `{ "type": "CPF" \| "EMAIL" \| "PHONE" \| "RANDOM" }` | Cliente | 201 (nova) ou 200 (repetição) com a chave |
| `GET /api/v1/pix/keys` | Cliente | `{ items }`: as chaves ativas, em ordem de criação |
| `GET /api/v1/pix/keys/{keyId}` | Cliente | A chave própria, em qualquer estado |
| `DELETE /api/v1/pix/keys/{keyId}` | Cliente | 200 com a chave excluída |
| `GET /api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/pix-keys` | Facilitador vinculado | `{ customerId, items }`: as chaves ativas, somente leitura |

- **Chave:** `{ id, type, value, status, createdAt, deletedAt }`.
- **Valor pelo cadastro, nunca pelo cliente:** o corpo tem só o tipo, e um campo `value` é recusado com 400.
  - **CPF:** 11 dígitos, da solicitação de abertura aprovada e vinculada ao cliente.
  - **Telefone:** só celular (DDD + 9 + oito dígitos), em E.164 (`+55…`), da mesma solicitação.
  - **E-mail:** o e-mail normalizado da identidade.
  - **Aleatória:** UUID v4 gerado no servidor.
  - **Sem o dado:** cliente sem solicitação aprovada (criado pela linha de comando ou pelo seed) ou telefone fixo recebe 422 `PIX_KEY_DATA_UNAVAILABLE`.
- **Unicidade:** uma chave ativa identifica uma só conta no workspace (índice único parcial `pix_key_active_value_key`). Outra ativa com o mesmo valor: 409 `PIX_KEY_ALREADY_REGISTERED`. A mesma chave em outro workspace é aceita.
- **Limite:** cinco chaves ativas por cliente, somando os tipos; a sexta recebe 422 `PIX_KEY_LIMIT_EXCEEDED`, e a exclusão libera a posição.
  - **Aplicação:** confere o limite sob uma trava consultiva por cliente.
  - **Banco:** o trigger `pix_key_active_limit` toma a mesma trava e recusa a sexta (SQLSTATE `PK001`), mesmo sem a aplicação.
- **Ciclo de vida:** `REQUESTED` existe no contrato, mas não é gravado, porque a ativação é síncrona (CHECK).
  - **Transição única:** só `ACTIVE → DELETED`, com `deleted_at`. Nenhuma outra coluna muda, e não há remoção nem truncamento (triggers e privilégios por coluna).
  - **Novo cadastro:** cadastrar de novo uma chave excluída cria outro registro, e o anterior fica intacto.
  - **Sem edição:** não há edição de chave.
- **Idempotência:**
  - **Cadastro:** chave única por workspace, cliente e `Idempotency-Key`. Mesmo corpo devolve a chave original (200), mesmo depois de excluída ou com a conta bloqueada; outro corpo dá 409 `IDEMPOTENCY_CONFLICT`.
  - **Exclusão:** idempotente pelo estado; repetir devolve a chave excluída, sem nova auditoria.
- **Conta bloqueada:** consulta e exclui, mas não cadastra (409 `ACCOUNT_BLOCKED`). Workspace arquivado: cadastro e exclusão 409 `WORKSPACE_ARCHIVED`.
- **Respostas 404:** chave de outro cliente, inexistente ou malformada, e cliente fora do workspace na rota do facilitador.
- **Parâmetros de consulta:** recusados com 400.
- **Auditoria e sigilo:** `PIX_KEY_CREATE` e `PIX_KEY_DELETE`, com o recurso `PIX_KEY`, só com identificadores. Valores de CPF, telefone, e-mail ou chave nunca vão para auditoria, logs ou erros; só a própria chave na resposta os mostra.
- **Migração `20261210000000_pix_key`:** aditiva (tabela `pix_key` e índice único de `customer_account` como alvo da chave estrangeira composta).

## PIX por chave (DEV-040)

Transferência simulada entre contas da mesma turma, pelo próprio cliente. Tudo interno: nenhum participante, diretório ou liquidação externa.

| Rota | Resposta |
|---|---|
| `POST /api/v1/pix/payments/preview` com `{ keyType, key, amount }` | 200 `{ keyType, keyRef, amount, currency, recipient: { name, document } }`, sem gravar nada |
| `POST /api/v1/pix/payments` com `Idempotency-Key` e `{ keyType, key, amount, keyRef }` (ou o formato por BR Code, DEV-049) | 201 (nova) ou 200 (repetição) com a intenção `{ paymentId, status, rejectionReason, modality, keyType, amount, currency, recipient, createdAt }` |
| `GET /api/v1/pix/payments/{paymentId}` | A intenção do próprio pagador |

- **Chave digitada:**
  - **CPF:** com ou sem máscara.
  - **Celular:** com ou sem `+55`, espaços, parênteses ou hífen.
  - **E-mail:** normalizado.
  - **Aleatória:** em qualquer caixa.

  Sempre comparada pela forma canônica do cadastro (DEV-038).
- **Valor:** texto com exatamente duas casas, maior que zero, sem vírgula, notação científica nem número JSON.
- **Prévia:**
  - **Resolução:** só a chave ativa da turma da sessão.
  - **Mesmo 404 (`PIX_KEY_NOT_FOUND`):** chave inexistente, excluída, de outra turma ou de destinatário indisponível. Assim a prévia não revela o estado de contas alheias.
  - **Outras recusas:** própria chave dá 422 `PIX_SELF_TRANSFER_NOT_ALLOWED`; conta do pagador bloqueada dá 409 `ACCOUNT_BLOCKED`.
  - **Destinatário:** nome e CPF mascarado (`***.982.247-**`) do cadastro aprovado; sem cadastro, o e-mail mascarado (`an***@example.test`) e `document: null`.
- **Confirmação numa transação só:**
  - **Revalidações:** pagador e turma conferidos de novo, sob uma trava consultiva por pagador.
  - **Repetição:** devolvida antes das regras.
  - **Chave:** travada com `FOR SHARE`, o ponto de decisão diante de uma exclusão concorrente. A exclusão trava a mesma linha (`FOR NO KEY UPDATE`) antes de gravar: espera a confirmação terminar e registra o instante de depois da espera, sempre posterior ao da intenção que esperou.
  - **Execução:** pelo PaymentExecution (`transferWithin`, `TRANSFER` com modalidade `PIX_KEY`), até um `SAVEPOINT`.
  - **Recusa do núcleo:** desfaz a operação que ele registrou (`ROLLBACK TO SAVEPOINT`).
  - **Gravação:** a intenção (tabela `pix_payment`, só inserção) e a auditoria `PIX_PAYMENT_CONFIRM`.
- **Resultado financeiro, não erro:**
  - **`COMPLETED`:** aponta para a operação do núcleo; um trigger confere tipo, modalidade, contas e valor.
  - **`REJECTED`:** guarda o motivo, sem lançamento:
    - `RECIPIENT_CHANGED`: a chave não aponta mais para o `keyRef` da prévia (excluída ou cadastrada de novo);
    - `SELF_TRANSFER`;
    - `RECIPIENT_UNAVAILABLE`: destino bloqueado ou desativado;
    - `PAYER_ACCOUNT_BLOCKED`;
    - `INSUFFICIENT_FUNDS`;
    - `INTEGRITY_HOLD`: bloqueio de integridade na conta do pagador, na do destino ou na turma (DEV-044), sem revelar a divergência.
  - **Problem Details:** só para o que não grava intenção: formato, conflito de idempotência, turma arquivada, pagador sem conta e sessão.
- **Idempotência:**
  - **Escopo:** workspace, pagador e `Idempotency-Key`.
  - **Mesmo conteúdo:** devolve o gravado, inclusive `REJECTED`, mesmo que o saldo mude depois.
  - **Outro conteúdo:** 409.
  - **Chave do núcleo:** SHA-256 de `pix-payment|pagador|chave`.
  - **Falha técnica:** não grava nada; repetir com a mesma chave executa uma vez.
- **Extrato:** pagador e recebedor veem `TRANSFER` com a modalidade da intenção (`PIX_KEY`, ou a do BR Code na DEV-049) pelas rotas da DEV-032; recusas não entram no extrato.
- **Histórico (DEV-041):** `GET /api/v1/pix/payments?limit=20&cursor=&status=&from=&to=` devolve `{ items, nextCursor }` com as intenções do próprio pagador, concluídas e recusadas.
  - **Ordem e itens:** da mais recente para a mais antiga, com desempate pelo id; cada item no formato da consulta por id.
  - **Paginação:** `limit` de 1 a 100 (padrão 20); cursor opaco, que só posiciona dentro do conjunto do pagador e do filtro.
  - **Status:** `COMPLETED` ou `REJECTED`.
  - **Pagamentos recebidos:** aparecem no extrato, não no histórico.
- **Sigilo:** nada de chave, CPF, e-mail ou nome na auditoria, nos logs ou nos erros.
- **Migração `20261211000000_pix_payment`:** aditiva (tabela `pix_payment` e índice único `(workspace_id, id)` em `pix_key`).

## BR Code estático (DEV-048)

`src/br-code/`: geração e interpretação do PIX Copia e Cola (o QR Code é a mesma informação em imagem, feita na interface). Tudo interno: o código só resolve dentro da própria turma, e nenhuma URL ou serviço externo é consultado. Nada é gravado nem movimentado.

| Rota | Resposta |
|---|---|
| `POST /api/v1/pix/br-codes/generate` com `{ keyId, amount? }` | 200 `{ payload, keyType, key, amount, merchantName, merchantCity }` |
| `POST /api/v1/pix/br-codes/interpret` com `{ payload }` | 200 `{ modality: 'STATIC', keyType, keyRef, amount, currency, recipient: { name, document } }` |

- **Referência:** subconjunto estático do BR Code conferido no Manual de Padrões para Iniciação do Pix (BCB), versão 2.10.0, seções 2.5 e 2.6. O CRC confere com os três exemplos publicados (`1D3D`, `64E4` e `F2DA`), usados nos testes.
- **Geração:**
  - **Chave:** só uma chave própria e ativa; o valor da chave, o nome e os campos técnicos vêm do servidor.
  - **Estrutura fixa:** `00`, `26` (`00` = `br.gov.bcb.pix`, `01` = chave canônica), `52` = `0000`, `53` = `986`, `54` opcional, `58` = `BR`, `59`, `60` = `SAO PAULO`, `62` (`05` = `***`) e `63` (CRC). Não emite `01`: o código é reutilizável.
  - **Nome (`59`):** nome do cadastro aprovado, sem acentos, em maiúsculas, só ASCII imprimível e cortado em 25 caracteres. Sem cadastro, o e-mail mascarado da prévia do PIX por chave. É só apresentação.
  - **Determinística:** a mesma chave e o mesmo valor geram o mesmo código.
  - **Valor:** opcional, com duas casas, maior que zero e até `9999999999.99` (limite da tag `54`).
  - **Recusas:** chave alheia, excluída ou inexistente dá 404 `PIX_KEY_NOT_FOUND`; conta bloqueada dá 409 `ACCOUNT_BLOCKED`; turma arquivada dá 409 `WORKSPACE_ARCHIVED`; chave com mais de 77 caracteres (não cabe no template `26`) dá 422 `BRCODE_KEY_NOT_REPRESENTABLE`, nunca truncada.
- **Interpretação:**
  - **Ordem:** primeiro a validação estrutural (ASCII imprimível, até 512 caracteres, TLV, `00` primeiro, `63` último, CRC), depois os campos, depois a resolução.
  - **Tolerância na entrada:** espaços e quebras de linha só nas pontas são ignorados.
  - **422 `BRCODE_INVALID`:**
    - tamanho que não fecha, tag repetida ou ausente, CRC errado ou campo fora do formato;
    - valor que não segue `\d{1,10}\.\d{2}` ou que não é positivo;
    - txid fora de `***` ou `[A-Za-z0-9]{1,25}`;
    - chave que não é chave;
    - tag reservada.
  - **422 `BRCODE_UNSUPPORTED`:** código dinâmico (`26.25`), composto ou de recorrência (`80`–`99` com GUI Pix), uso único (`01` = `12`), saque (`26.03`), gorjeta (`55`–`57`), outra moeda, outro país, sem template Pix.
  - **Campos ignorados:** `26.02` (texto livre, não exibido), templates de outros arranjos, `61` e `64` são validados como TLV e não usados.
  - **Destinatário:** a chave é resolvida de novo na turma da sessão, pela mesma regra da prévia do PIX por chave. O nome e o CPF mascarado vêm do cadastro, nunca do código; uma chave excluída e cadastrada de novo resolve para o titular atual.
  - **Mesmas recusas da prévia:** 404 `PIX_KEY_NOT_FOUND` (também para formatos do padrão que não existem aqui, como CNPJ); 422 `PIX_SELF_TRANSFER_NOT_ALLOWED`; 409 `ACCOUNT_BLOCKED`. Turma arquivada dá 409 `WORKSPACE_ARCHIVED`.
  - **`keyRef`:** referência da chave resolvida, para a confirmação.
  - **Valor sugerido:** a resposta não traz a chave.
- **Sem limite de tentativas:** a interpretação só lê, como a prévia; valem o limite de corpo (10 KiB, 413) e o de 512 caracteres.
- **Observabilidade:** spans `brcode.generate` e `brcode.interpret`; a linha de acesso traz `result` (`GENERATED`, `RESOLVED` ou `REJECTED`) e `code`. Nada de payload, chave, nome ou valor em logs, spans ou erros.

## PIX por BR Code (DEV-049)

O pagamento de um Copia e Cola ou de um QR Code estático usa a mesma rota, a mesma transação e as mesmas regras do PIX por chave. A interpretação da DEV-048 faz o papel da prévia; não há rota nova.

- **Corpo da confirmação:** `POST /api/v1/pix/payments` com `Idempotency-Key` e `{ modality, payload, amount, keyRef }`, campos exatos.
  - **`modality`:** `PIX_COPY_PASTE` ou `PIX_QR_STATIC`, declarada pela interface conforme a origem; outro valor, ou a falta dele com `payload`, dá 400 `VALIDATION_ERROR`.
  - **`amount`:** sempre o valor do pagador, com duas casas e maior que zero, mesmo quando o código traz valor sugerido (que pode ser mantido ou alterado). Sem valor válido, nada é executado.
  - **`keyRef`:** a referência devolvida pela interpretação.
  - **Formato por chave:** continua igual; misturar campos dos dois formatos dá 400.
- **Nova interpretação:** o servidor decodifica o payload de novo (código inválido dá 422 `BRCODE_INVALID`; não suportado, 422 `BRCODE_UNSUPPORTED`; formato de chave que não existe aqui, 404 `PIX_KEY_NOT_FOUND`) e segue com a chave do código, o valor do pagador e a modalidade declarada.
- **Mesma transação do PIX por chave:** chave resolvida de novo na turma da sessão e conferida contra o `keyRef` (`RECIPIENT_CHANGED` se mudou), mesmas recusas persistidas (`INSUFFICIENT_FUNDS`, `PAYER_ACCOUNT_BLOCKED`, `SELF_TRANSFER`, `RECIPIENT_UNAVAILABLE`, `INTEGRITY_HOLD`) e execução pelo PaymentExecution (`TRANSFER` na modalidade do código).
- **Reutilização e idempotência:** o código estático é reutilizável; cada `Idempotency-Key` é uma intenção. A impressão digital leva modalidade, tipo e valor canônico da chave, valor e `keyRef`, mas não o payload: o mesmo pedido com outro nome no código é o mesmo conteúdo. A chave do núcleo continua `pix-payment|pagador|chave`. Para pedidos por chave, a impressão digital é a mesma de antes.
- **Modalidade da intenção:** coluna `modality` em `pix_payment`, devolvida na consulta e no histórico. O trigger da intenção concluída confere também a modalidade da operação.
- **Migração `20261214000000_pix_payment_modality`:** aditiva. As intenções já gravadas recebem `PIX_KEY` pelo valor padrão da coluna, que é retirado em seguida: toda inserção nova declara a modalidade.
- **Sigilo:** nada de payload, chave, nome ou valor em logs, spans ou erros.

## Autorização de PIX Automático (DEV-054)

`src/pix-automatic/`: autorização de recorrência mensal entre dois clientes do mesmo workspace. Não movimenta saldo: as ocorrências estão na seção seguinte; worker e execução vêm depois.

| Rota (só cliente; workspace e parte vêm da sessão) | Resultado |
|---|---|
| `POST /api/v1/pix/automatic/authorizations` com `Idempotency-Key` e `{ payerKeyType, payerKey, description, defaultAmount, suggestedLimit, dueDay, startDate, endDate? }` | 201 com a autorização `PENDING`; 200 na repetição da mesma chave e conteúdo; outro conteúdo, 409 `IDEMPOTENCY_CONFLICT` |
| `GET /api/v1/pix/automatic/authorizations?role=&status=&limit=&cursor=` | `{ items, nextCursor }` com as autorizações em que o cliente é recebedor (`RECEIVER`) ou pagador (`PAYER`) |
| `GET /api/v1/pix/automatic/authorizations/{authorizationId}` | A autorização, se o cliente é parte; senão 404 |
| `POST …/{authorizationId}/approve` com `{ approvedLimit }` | Pagador: `PENDING → ACTIVE` com o limite que ele define |
| `POST …/{authorizationId}/reject` | Pagador: `PENDING → REJECTED` |
| `POST …/{authorizationId}/cancel` | Recebedor: `PENDING` ou `ACTIVE → CANCELLED`; pagador: `ACTIVE → CANCELLED` |

- **Pagador pela chave (D40):** chave ativa do workspace, nos formatos do PIX por chave. Inexistente, de outra turma, excluída ou de pagador indisponível (conta bloqueada, identidade desativada): o mesmo 404 `PIX_KEY_NOT_FOUND`. Chave do próprio recebedor: 422 `PIX_AUTOMATIC_SELF_AUTHORIZATION`. Conta do recebedor bloqueada: 409 `ACCOUNT_BLOCKED`. Cada parte vê a outra mascarada (nome e CPF mascarado, ou e-mail mascarado).
- **Termos:** periodicidade sempre mensal (sem campo); valores em texto com duas casas, maiores que zero; dia de vencimento de 1 a 31; descrição de 1 a 140 caracteres sem caracteres de controle. Contra a data simulada vigente, lida na transação: valor padrão acima do limite sugerido, data inicial anterior à vigente ou data final anterior à inicial dão 422 `PIX_AUTOMATIC_TERMS_INVALID` com os campos. Várias autorizações entre as mesmas partes são permitidas (D43).
- **Limite (D41):** o pagador aprova com um limite entre o valor padrão e o limite sugerido (fora disso, 422 `PIX_AUTOMATIC_LIMIT_OUT_OF_RANGE`, continua `PENDING`). Depois da aprovação, nenhum campo muda; não há rota para alterar termos. Pagador com conta bloqueada não aprova (409 `ACCOUNT_BLOCKED`), mas rejeita e cancela.
- **Transições:** só as da tabela; qualquer outra, inclusive sobre estados terminais, dá 409 `INVALID_STATE_TRANSITION`. O recebedor que tenta aprovar ou rejeitar recebe 403 `ACCESS_DENIED`. Repetir a mesma decisão já aplicada pela mesma parte (na aprovação, com o mesmo limite) devolve 200 com o estado atual, sem nova transição nem auditoria.
- **Expiração pela data simulada (D37, D42):** quando o facilitador muda o relógio, a mesma transação expira (`EXPIRED`, por `SYSTEM`) as `PENDING` cuja data inicial ficou para trás e as `ACTIVE` cuja data final ficou para trás; na própria data ainda valem. Sem data final, só o cancelamento encerra. Retroceder o relógio não reativa nada. Cada expiração é auditada com o ator do sistema e o `correlationId` da mudança do relógio.
- **Concorrência:** a mudança do relógio pega a trava exclusiva `finbank:clock:<id>` (`src/persistence/clock-locks.ts`); solicitação e decisões pegam a mesma trava compartilhada antes de travar a linha da autorização e só então leem a data. Assim, ou a operação vê a data nova, ou termina antes da expiração, e não há espera circular. Decisões simultâneas sobre a mesma autorização terminam num único estado.
- **Banco (`20261215000000_pix_automatic_authorization`):** tabela `pix_automatic_authorization` com restrições de forma, unicidade da idempotência por recebedor, gatilho de criação (nasce `PENDING`, chave do pagador), gatilho de ciclo de vida (só as transições permitidas, termos imutáveis, limite só na aprovação, instante da mudança gravado pelo banco, sem remoção também para o dono). A execução lê, insere e atualiza só `status`, `approved_limit_cents` e `status_changed_by`.
- **Auditoria e sigilo:** `PIX_AUTOMATIC_AUTHORIZATION_REQUEST`, `_APPROVE`, `_REJECT`, `_CANCEL` e `_EXPIRE`, só com identificadores. Nada de chave, CPF, e-mail, nome, descrição ou valores em logs, spans, erros ou auditoria.

## Ocorrências de PIX Automático (DEV-055)

Uma ocorrência por competência mensal (`YYYY-MM`) de cada autorização `ACTIVE`. A geração e o ajuste não movimentam saldo; o processamento é do worker (DEV-056), que desde a DEV-057 paga cada ocorrência `DUE` pelo PaymentExecution (seção seguinte).

| Rota | Resultado |
|---|---|
| `GET /api/v1/pix/automatic/authorizations/{authorizationId}/occurrences?status=&limit=&cursor=` | Recebedor e pagador: `{ items, nextCursor }`, do vencimento mais recente para o mais antigo; quem não é parte, 404 |
| `PATCH /api/v1/pix/automatic/occurrences/{occurrenceId}/amount` com `{ amount }` | Recebedor: novo valor enquanto `SCHEDULED` ou `DUE`, até o limite aprovado (acima, 422 `PIX_AUTOMATIC_AMOUNT_ABOVE_LIMIT`); o mesmo valor devolve 200 sem gravar; pagador 403; cancelada, paga ou rejeitada, 409 `INVALID_STATE_TRANSITION` |
| `GET /api/v1/facilitator/workspaces/{workspaceId}/pix/automatic/occurrences?status=&limit=&cursor=` | Facilitador vinculado: ocorrências do workspace com competência, vencimento, valor, estado, série técnica (`recovery`) e `authorization` (descrição e e-mails do pagador e do recebedor, DEV-061; sem nome, CPF nem chave) |
| `POST /api/v1/facilitator/workspaces/{workspaceId}/scheduler/rescan` | Facilitador vinculado: gera e atualiza a elegibilidade agora pela data vigente e, desde a DEV-056, pede ao worker um ciclo imediato da turma com a mesma correlação; `{ generated, due, scheduled }`; workspace arquivado, 409 |

- **Vencimento:** o dia de vencimento da autorização; no mês sem esse dia, o último dia do mês (dia 31 → 28 ou 29 de fevereiro, 30 de abril). O dia guardado na autorização não muda.
- **Geração (D44, D45):** na aprovação, a cada mudança do relógio e na varredura, todas as competências com vencimento até a data simulada e mais a primeira futura. A primeira competência é a do primeiro vencimento igual ou posterior à data inicial; nenhuma vence depois da data final. Num salto de vários meses, uma por competência, sem consolidar. A restrição única `(workspace_id, authorization_id, competence)` impede duplicata, também sob concorrência, e não há substituta na competência de uma cancelada (D39).
- **Elegibilidade (D38):** `SCHEDULED` vira `DUE` na data do vencimento; um retrocesso do relógio para antes do vencimento leva `DUE` de volta a `SCHEDULED`. Nada é removido e um novo avanço não duplica.
- **Validade (D46):** cancelar a autorização cancela, na mesma transação, as ocorrências `SCHEDULED` e `DUE`, com a parte que cancelou. A expiração pela data final não cancela: as ocorrências com vencimento até a data final continuam `SCHEDULED`/`DUE` e ajustáveis. Na mudança do relógio, as competências são geradas antes da expiração. Não há cancelamento avulso de ocorrência (D47).
- **Concorrência:** todas as operações seguem a ordem workspace → trava do relógio → linhas. A varredura trava as autorizações `ACTIVE` em modo compartilhado; o cancelamento, em modo exclusivo; o ajuste trava a linha da ocorrência.
- **Volume:** a geração é feita numa única inserção por transação. Um salto de 2027 a 2099 com 20 autorizações (17.520 ocorrências) cabe na transação do relógio, medido nos testes de integração.
- **Banco (`20261216000000_pix_automatic_occurrence`):** tabela `pix_automatic_occurrence` com forma (valor positivo, competência igual ao mês do vencimento), gatilho de criação (só para autorização `ACTIVE`, valor até o limite) e de ciclo de vida (`SCHEDULED ↔ DUE`, `SCHEDULED | DUE → CANCELLED`; valor só antes do processamento e até o limite; competência e vencimento imutáveis; instantes pelo banco; sem remoção, também para o dono). O estado `PROCESSING` existe no enum e continua recusado pelo gatilho (D51 dispensa o estado intermediário); `COMPLETED` e `REJECTED` vêm da DEV-057.
- **Auditoria e sigilo:** `PIX_AUTOMATIC_OCCURRENCE_GENERATE` (uma por autorização por geração, pelo sistema, com o `correlationId` da aprovação, da mudança do relógio ou da varredura), `PIX_AUTOMATIC_OCCURRENCE_ADJUST` e `PIX_AUTOMATIC_SCHEDULER_RESCAN`, só com identificadores. A mudança de elegibilidade não tem auditoria própria: a mudança do relógio já é auditada, e a linha guarda estado e instante.

## Worker do PIX Automático (DEV-056)

Processo próprio, sem HTTP: `src/worker.ts`, iniciado com o preload `src/telemetry-worker.ts` (`npm run start:worker`; no Compose, serviço `worker`). Composição manual dos mesmos adaptadores e casos de uso da API, sem NestJS; conecta pelo usuário de execução.

- **Ciclo (AC-02):** a cada `WORKER_CYCLE_SECONDS`, para cada workspace `ACTIVE`, não pausado e com autorização `ACTIVE` ou ocorrência aberta: gera as competências e atualiza a elegibilidade com a mesma função da varredura e do relógio (`syncOccurrencesWithin`, mesma ordem de travas) e reivindica as ocorrências `DUE`. Workspace arquivado não é processado. A falha de um workspace não impede os demais e é registrada em `worker.cycle_failed`.
- **Reivindicação (D48):** uma linha por ocorrência em `pix_automatic_claim`, com identidade opaca do processo (`w-` + 16 hex), fencing token (1 na primeira e +1 a cada nova), revisão do relógio vigente e lease pelo tempo real do banco (`clock_timestamp()`), nunca pela data simulada. As ocorrências livres (sem reivindicação, liberada ou com lease vencido) são travadas com `FOR UPDATE … SKIP LOCKED` e a linha só é reaproveitada se continuar livre (`ON CONFLICT … DO UPDATE … WHERE`): dois workers, ou dois ciclos, nunca pegam a mesma. Liberação e renovação exigem o token vigente; com o antigo, nada muda. A reivindicação não é compromisso financeiro (§20).
- **Executor:** desde a DEV-057, cada reivindicação é entregue à transação de compromisso (seção seguinte), que paga, rejeita ou espera e libera a reivindicação na mesma transação. Uma falha técnica numa ocorrência desfaz a transação, conta como falha no ciclo e não impede as demais; a ocorrência continua `DUE` e o lease vencido permite nova tentativa.
- **Pausa por workspace (D49):** pega a trava exclusiva da pausa da turma, que as reivindicações pegam em modo compartilhado. Depois da resposta, nenhuma reivindicação nova acontece; a que já foi feita termina. Revisões só de inserção em `pix_automatic_processing_revision`.
- **Ciclo imediato (D50):** a varredura grava um pedido em `pix_automatic_cycle_request` na mesma transação. O worker consulta os pedidos a cada `WORKER_WAKE_POLL_MS`, consome cada um uma vez (`SKIP LOCKED`) e processa a turma com a correlação da varredura. Com a turma pausada, o pedido é consumido e nada é reivindicado.
- **Encerramento:** SIGTERM ou SIGINT impede novos workspaces e ciclos, conclui as reivindicações já feitas e fecha a conexão. Um pedido consumido e não processado por causa da parada é coberto pelo ciclo periódico seguinte.
- **Saúde:** o laço grava um batimento em `<tmpdir>/finbank-v2-worker.heartbeat`; `node dist/worker-healthcheck.js` sai com 0 só com batimento dos últimos 60 s (limite técnico, não é meta).
- **Observabilidade:** spans `pix.automatic.cycle` e `pix.automatic.claim` (traces próprios, com `finbank.workspace_id`, `finbank.count`, `finbank.result` e `finbank.correlation_id`, que liga o ciclo à varredura) `pix.automatic.scheduler.pause` e, desde a DEV-057, `pix.automatic.execute`. Logs `worker.started`, `worker.cycle`, `worker.execution` (contagem por resultado), `worker.cycle_failed` e `worker.stopped`, com `service: finbank-v2-worker`, pela mesma lista de permissão. Falha do exportador não altera o processamento.

| Rota | Resultado |
|---|---|
| `GET /api/v1/facilitator/workspaces/{workspaceId}/scheduler` | Facilitador vinculado: `{ paused, changedAt, lastCycleAt, activeClaims }`, sem dados pessoais; legível também com o workspace arquivado |
| `POST /api/v1/facilitator/workspaces/{workspaceId}/scheduler/pause` | Pausa a turma; repetida, devolve o estado sem gravar; arquivado, 409 `WORKSPACE_ARCHIVED` |
| `POST /api/v1/facilitator/workspaces/{workspaceId}/scheduler/resume` | Retoma no ciclo seguinte; repetida, devolve o estado sem gravar; arquivado, 409 |

## Execução recorrente do PIX Automático (DEV-057)

O worker paga cada ocorrência `DUE` reivindicada numa única transação de compromisso (D51), pelo PaymentExecution (`transferWithin`), o único que altera saldo e ledger. Não há rota nova; o resultado aparece nas consultas de ocorrências e nos extratos.

- **Ordem de travas:** uso do workspace → trava compartilhada do relógio e data vigente → autorização `FOR SHARE` (o cancelamento pega `FOR UPDATE`, na mesma ordem) → ocorrência `FOR UPDATE` → reivindicação `FOR UPDATE` com o mesmo fencing token, sem liberação e com lease vigente → contas (pelo núcleo). Sem reivindicação vigente, nada é gravado (`STALE`).
- **Revalidação sob as travas:** ocorrência `DUE` pela data vigente (cancelada ou devolvida a `SCHEDULED` por retrocesso: nada é pago e a reivindicação é liberada); autorização `ACTIVE`, ou `EXPIRED` com vencimento até a data final (D46); valor positivo e até o limite aprovado; pagador e recebedor com identidade ativa (desativada: `REJECTED` com `PAYER_UNAVAILABLE` ou `RECEIVER_UNAVAILABLE`, D55). A chave do pagador não é reconferida (D54). Workspace arquivado: nada é pago.
- **Pagamento:** transferência do pagador para o recebedor pelo valor vigente na transação, sem modalidade (no extrato das duas contas, `TRANSFER` com `modality: null`; fora de `/pix/payments`, D53). Chave da operação derivada da ocorrência (SHA-256), então a repetição devolve a mesma operação. A ocorrência vira `COMPLETED` com `operationId` e a revisão do relógio do compromisso.
- **Recusas do núcleo:** saldo insuficiente (`INSUFFICIENT_FUNDS`) e conta bloqueada (`PAYER_ACCOUNT_BLOCKED` / `RECEIVER_ACCOUNT_BLOCKED`) são rejeições terminais: `REJECTED` com `rejectionReason`, sem operação nem lançamento, nunca tentadas de novo. Bloqueio de integridade (`INTEGRITY_HOLD`, D52) não é rejeição: a ocorrência continua `DUE`, a reivindicação é liberada e o ciclo seguinte tenta de novo; depois da liberação pelo operador, é paga. As escritas da recusa são desfeitas por savepoint antes de gravar o resultado. Qualquer outra recusa é falha técnica: a transação inteira é desfeita.
- **Concorrência (D51):** o primeiro a confirmar vence. Cancelamento confirmado antes: `CANCELLED` sem débito; pagamento confirmado antes: `COMPLETED` preservado e o cancelamento só alcança as demais. Ajuste confirmado antes é o valor pago; depois, 409. Retrocesso do relógio confirmado antes devolve a `SCHEDULED` sem pagar; depois, não altera nada. Pausa (D49): a tentativa em curso termina.
- **Banco (`20261218000000_pix_automatic_execution`):** colunas `operation_id`, `rejection_reason` (enum `pix_automatic_rejection`) e `result_clock_revision`; índice único `(workspace_id, operation_id)`, uma operação por ocorrência; chave estrangeira para `payment_operation`; forma: `COMPLETED` com operação e sem motivo, `REJECTED` com motivo e sem operação, ambos pelo `SYSTEM`, e nos demais estados as três colunas nulas. Gatilho: resultado só na transição `DUE → COMPLETED | REJECTED`; `COMPLETED` exige transferência do mesmo workspace, não estorno, do pagador para o recebedor da autorização e pelo valor da ocorrência; `COMPLETED`, `REJECTED` e `CANCELLED` imutáveis. O usuário de execução ganha `UPDATE` só nas três colunas.
- **Consultas e contrato:** `PixAutomaticOccurrence` ganha `operationId` e `rejectionReason` (OpenAPI), para as partes e o facilitador.
- **Auditoria e sigilo:** `PIX_AUTOMATIC_OCCURRENCE_COMPLETE` e `PIX_AUTOMATIC_OCCURRENCE_REJECT`, ator `SYSTEM`, com a correlação do ciclo. Span `pix.automatic.execute` com resultado, motivo, workspace, correlação e operação; nada de chave, CPF, e-mail, nome ou valor.

Cliente 403, facilitador sem vínculo 404, sem sessão 401; corpo diferente de vazio ou `{}`, ou parâmetros de consulta, 400. Não há rota para forçar processamento. Auditoria `PIX_AUTOMATIC_SCHEDULER_PAUSE` e `_RESUME` (recurso `WORKSPACE`), só quando o estado muda.

- **Banco (`20261217000000_pix_automatic_processing`):** `pix_automatic_claim` com gatilho de ciclo de vida (token 1 só para ocorrência `DUE`; nova reivindicação só com a anterior liberada ou o lease vencido e com token maior; mesmo token só libera uma vez ou renova o lease vigente; ocorrência e workspace imutáveis; sem remoção). Revisões da pausa e pedidos de ciclo são só de inserção (o pedido é marcado consumido uma vez); `pix_automatic_workspace_cycle` guarda o último ciclo por turma. Correlação no formato da auditoria. A execução só tem as colunas usadas; identificadores e instantes vêm do banco.

## Recuperação do PIX Automático (DEV-058)

Falha técnica na transação de compromisso (banco indisponível, contenção, tempo esgotado, estado incoerente) nunca é resultado financeiro: a transação é desfeita, a ocorrência continua `DUE`, nada é debitado e a falha é registrada numa transação própria, só pela reivindicação vigente.

- **Classes (neutras, pela marca técnica, sem mensagem):** transitórias `DATABASE_UNAVAILABLE`, `CONTENTION` (inclui a espera por trava esgotada, `lock_timeout` de 5 s na transação de compromisso) e `TIMEOUT`; permanentes `INCONSISTENT_STATE`, `CONSTRAINT_VIOLATION` e `UNKNOWN` (na dúvida, não repetir sozinho).
- **Série de tentativas:** transitória é tentada de novo depois de `WORKER_RETRY_FIRST_DELAY_SECONDS` e, depois, de `WORKER_RETRY_NEXT_DELAY_SECONDS`, pelo tempo real do banco; antes disso nenhum worker a reivindica, nem pela varredura. Na última tentativa (`WORKER_RETRY_ATTEMPTS`), com falha permanente ou com a janela vencida (`WORKER_RECOVERY_WINDOW_SECONDS`, contada da primeira falha, D57), a ocorrência fica **suspensa** até o facilitador (D56): continua `DUE`, não é reivindicada e nunca vira `REJECTED`. A janela também é conferida na seleção, inclusive depois de uma pausa (o tempo pausado conta). Ocorrência nunca tentada é sempre processada. Pagamento, rejeição, bloqueio de integridade e ocorrência que deixou de ser `DUE` encerram a série; rejeição e bloqueio não contam como tentativa.
- **Mesma identidade:** toda tentativa usa a mesma chave de operação derivada da ocorrência. Antes do núcleo, a transação confere que não existe operação com essa chave; se existir para uma ocorrência ainda `DUE`, é estado incoerente: suspensão permanente, sem chamar o núcleo.
- **Nova série:** `POST /api/v1/facilitator/workspaces/{workspaceId}/pix/automatic/occurrences/{occurrenceId}/retry`, corpo vazio ou `{}`, só o facilitador vinculado e só para ocorrência suspensa `SCHEDULED` ou `DUE`; zera a contagem, soma um à série e pede ciclo imediato. Não força pagamento: a tentativa seguinte passa por todas as regras. Respostas: 200 com a ocorrência (mesma visão da lista); cliente 403; sem vínculo ou ocorrência inexistente 404; não suspensa ou terminal 409 `INVALID_STATE_TRANSITION`; turma arquivada 409 `WORKSPACE_ARCHIVED`. Auditoria `PIX_AUTOMATIC_OCCURRENCE_RETRY` (ator `IDENTITY`); a suspensão gera `PIX_AUTOMATIC_OCCURRENCE_SUSPEND` (ator `SYSTEM`, correlação do ciclo). Span `pix.automatic.occurrence.retry`.
- **Regras sobre a suspensa (D60):** cancelamento encerra normalmente; ajuste de valor é aceito; retrocesso do relógio devolve a `SCHEDULED` sem tirar a suspensão, que só o facilitador levanta.
- **Consultas (D59):** a listagem do facilitador ganha `recovery` (série, tentativas, classe da última falha, instantes, próxima tentativa, suspensão e motivo `EXHAUSTED`/`PERMANENT`/`WINDOW`; `null` se nunca falhou). As partes não veem nada novo.
- **Banco (`20261219000000_pix_automatic_recovery`):** `pix_automatic_retry`, uma linha por ocorrência, com forma por CHECK e gatilho de ciclo de vida: começa na primeira falha de ocorrência `DUE`; falha soma um; encerramento zera; suspensão só pela janela sem outra mudança; série suspensa só muda por nova série; instantes pelo banco; próxima tentativa sempre no futuro; ocorrência e workspace imutáveis; sem remoção nem `TRUNCATE`. O usuário de execução tem `INSERT` e `UPDATE` só nas colunas usadas.

## Outbox e notificações do PIX Automático (DEV-059)

Fatos do PIX Automático viram eventos internos gravados na **mesma transação** do fato (`outbox_event`): se a transação for desfeita, o evento também é. O worker os entrega como notificações aos clientes; a notificação é consequência de um fato persistido, nunca fonte de verdade financeira, e a entrega não toca saldo, ledger nem estado de domínio.

- **Eventos (versão 1):** `pix.authorization.requested`, `.approved`, `.rejected`, `.cancelled` (com o autor), `.expired`; `pix.occurrence.upcoming`, `.completed`, `.rejected` (com o motivo). Envelope: tipo, versão, agregado, correlação da requisição ou do ciclo, instante pelo banco e dados só com identificadores, competência, vencimento e valor em centavos (texto). Sem nome, e-mail, CPF ou chave. Um fato por tipo e agregado (unicidade no banco); repetição idempotente da solicitação não grava outro.
- **Destinatários:** solicitação e aviso prévio ao pagador; aprovação, rejeição e expiração ao recebedor; cancelamento à outra parte; pagamento concluído e rejeitado às duas. Falha técnica, nova tentativa e suspensão não notificam clientes.
- **Aviso prévio:** uma vez por ocorrência ainda não terminal, quando a data simulada chega à véspera do vencimento ou depois (na aprovação, no relógio e na varredura). Salto do relógio avisa as que faltam; retrocesso não gera outro.
- **Entrega:** a cada volta do laço do worker, até `WORKER_OUTBOX_BATCH` eventos, **uma transação por evento** com `FOR UPDATE SKIP LOCKED` (dois workers não entregam o mesmo evento; worker interrompido desfaz só o evento em curso, que volta a ficar disponível, sem lease nem estado intermediário `PROCESSING`); dentro da transação, as notificações (`ON CONFLICT` por evento e destinatário) e o `PROCESSED` são confirmados juntos num savepoint. Se a própria transação falhar (tempo esgotado, até 15 s, ou conexão perdida), a falha é registrada numa transação à parte, para que um evento problemático chegue a um estado final sem travar os demais. Turma arquivada ou cliente desativado não impedem a entrega: a notificação é registro de um fato já confirmado. Falha transitória: `RETRY_WAIT` com espera `WORKER_OUTBOX_RETRY_SECONDS × 2^(n−1)`, até 3600 s; permanente ou última tentativa: `FAILED`, com a classe neutra. Log `worker.outbox` (resultado e contagem) e span `outbox.deliver`. Reprocessar `FAILED` e política de retenção não fazem parte desta versão.
- **Rotas do cliente (sessão de cliente; workspace e identidade pelo vínculo validado):** `GET /api/v1/notifications` (mais recentes primeiro; `unread=true`, `limit` 1 a 100, padrão 20, `cursor` opaco; valor formatado a partir de centavos), `GET /api/v1/notifications/unread-count`, `POST /api/v1/notifications/{notificationId}/read` (idempotente: repetir devolve o mesmo `readAt`) e `POST /api/v1/notifications/read-all` (`{ updated }`), POST com corpo vazio ou `{}`. Notificação de outro cliente ou de outra turma: 404; facilitador 403; sem sessão 401; entrada inválida 400. Span `notification.read`.
- **Banco (`20261220000000_outbox_notifications`):** `outbox_event` e `notification` com forma por CHECK e gatilhos: evento nasce `PENDING`, envelope imutável, estados finais imutáveis, nova tentativa só no futuro; notificação só para cliente do workspace, só `read_at` muda e uma vez; sem remoção nem `TRUNCATE`. O usuário de execução tem `INSERT` e `UPDATE` só nas colunas usadas.

## Relógio simulado (DEV-025)

`src/simulation-clock/`: data de negócio por workspace (`YYYY-MM-DD`), independente do tempo real e sem conversão de fuso.

- **Revisão 0:** sem revisão gravada, vale a data de criação do workspace no fuso `America/Sao_Paulo`, calculada pelo banco e nunca gravada.
- **Rotas:** `GET` e `PATCH /api/v1/facilitator/workspaces/{workspaceId}/clock`, só para facilitador vinculado. A resposta traz `workspaceId`, `date`, `revision` e `timeZone`.
- `PATCH` recebe `{ "baseRevision": n, "date": "YYYY-MM-DD" }`. Base diferente da vigente: 409 `CLOCK_CONFLICT`. Data inexistente, fora do formato ou fora de `2000-01-01`–`2099-12-31`: 422 `CLOCK_DATE_INVALID`, sem eco. Corpo fora do formato: 400. Workspace arquivado: 409 `WORKSPACE_ARCHIVED` (a consulta continua). Retroceder é aceito sem limite; avançar, no máximo 366 dias por mudança em relação à data vigente (DEV-061): acima disso, 422 `CLOCK_STEP_TOO_LARGE`, sem eco e sem gravar revisão nem auditoria (avanços maiores se fazem em passos, cada um auditado). A mesma data vigente não grava nada.
- Cada alteração grava a revisão seguinte (tabela `simulation_clock_revision`, só inserção também para o dono) e a auditoria `SIMULATION_CLOCK_CHANGE` na mesma transação; o vínculo é reconferido nela, e a trava compartilhada `finbank:workspace:<id>` (`src/persistence/workspace-locks.ts`, a mesma da execução financeira) serializa com o futuro arquivamento.
- **Leitura por outros módulos:** `SimulationClockService.today(workspaceId)` devolve `{ date, revision }`; quem usar a data registra a revisão. Desde a DEV-054, a alteração também pega a trava exclusiva do relógio e, na mesma transação, gera as competências e atualiza a elegibilidade das ocorrências de PIX Automático (DEV-055) e depois expira as autorizações vencidas pela nova data. Autenticação, sessões, credenciais temporárias, limite de tentativas e auditoria seguem o tempo real.

## Papéis no banco (DEV-012)

- **Dono do esquema:** aplica as migrações e é dono de todos os objetos. Só a migração e a linha de comando do operador o usam.
- **Usuário de execução:** a API conecta com ele (`DATABASE_URL`). É membro de `finbank_runtime`, não é dono de nenhum objeto e não é superusuário nem cria papéis ou bancos.
- **Privilégios de `finbank_runtime`:** `USAGE` no schema `public`; `SELECT` em `workspace`, `user_identity` e `workspace_membership`; `INSERT` de `status`, `profile`, `email` e `workspace_id` em `user_identity` e de `identity_id` e `hash` em `password_credential`, só para cliente ativo (triggers); `SELECT` e `INSERT` em `customer_account` e `onboarding_policy_revision`; em `onboarding_request`, `SELECT`, `INSERT` e `UPDATE` só de `status`, `identity_id` e `decided_at` (transição única por trigger); `SELECT` e `INSERT` (sem `id` nem `created_at`) em `educational_config_revision`, `simulation_clock_revision`, `workspace_enrollment_code` e `onboarding_request`; `UPDATE` de `status` em `user_identity` (só clientes, por trigger); `INSERT` em `audit_record`, sem leitura e sem escolher identificador ou instante; `SELECT` e `INSERT` em `account`, `payment_operation` e `ledger_entry`; `SELECT` e `UPDATE` de `hash`, `updated_at` e `invalidated_at` em `password_credential`; em `temporary_credential`, `SELECT`, `INSERT` (só para clientes, por trigger) e `UPDATE` de `consumed_at` e `revoked_at`; `SELECT`, `INSERT` e `UPDATE` de `last_activity_at`, `idle_expires_at` e `revoked_at` em `user_session`; `SELECT`, `INSERT`, `DELETE` e `UPDATE` (exceto a chave) em `authentication_control`, única tabela em que pode apagar; em contas, `UPDATE` somente das colunas `account.balance_cents` e `account.status` (este desde a DEV-030, usado só pelo adaptador do PaymentExecution; o que também habilita a trava de linha); `SELECT` e `INSERT` em `account_status_change` e `educational_credit`; nada em `_prisma_migrations`. Desligar triggers, DDL, `TRUNCATE`, alterar ou apagar operações e lançamentos, mudar `id`, `workspace_id`, `kind` de conta ou o estado do workspace, inserir workspace, criar identidades que não sejam cliente ativo, mudar outros dados delas, escrever vínculos e mudar `session_replication_role` são recusados com SQLSTATE `42501`.
- **Provisionamento:** `scripts/provision-runtime-role.mjs` (sem dependências) roda depois de `prisma migrate deploy`, conectado como dono: valida `RUNTIME_DB_USER` e `RUNTIME_DB_PASSWORD`, calcula o verificador SCRAM-SHA-256 (a senha em texto não vai ao banco) e cria ou atualiza o usuário de forma idempotente. Um papel que já existe só é reaproveitado se não tiver atributos administrativos, não pertencer a nenhum papel além de `finbank_runtime`, não for dono de objetos e não tiver privilégios diretos neste banco; caso contrário, o provisionamento falha sem alterá-lo. O próprio dono também é recusado. O estágio `migrate` da imagem executa os dois passos em sequência.
- **Testes:** o `global-setup.ts` provisiona o usuário de execução com o mesmo script e fornece duas URLs. Serviços e bootstrap rodam pelo usuário de execução; o dono só prepara e inspeciona dados. `test/integration/runtime-privileges.spec.ts` verifica atributos, a matriz exata no catálogo e as recusas; `runtime-role-provisioning.spec.ts` verifica idempotência, troca de senha e recusas.
- **Desenvolvimento local:** o `.env` aponta `DATABASE_URL` para o usuário de execução, e o `prisma.config.ts` lê esse arquivo. Para `npm run prisma:migrate:deploy` e para o provisionamento, informe a URL do dono na linha de comando (exemplos no `.env.example`); com a URL de execução, a migração falha por falta de privilégio (`42501`).
- Continua possível: o usuário de execução altera `balance_cents` por SQL (necessário ao PaymentExecution); a reconciliação detecta a divergência.

## Estorno e reconciliação (DEV-011)

- **Estorno:** `PaymentExecutionService.reverse({ workspaceId, operationKey, originalOperationId })` grava uma nova operação `REVERSAL` vinculada, com as contas invertidas e o mesmo valor; a operação original e seus lançamentos não mudam. Somente estorno total, no máximo um por operação, e estorno de estorno é proibido (`NOT_REVERSIBLE`). A chave tem idempotência própria (impressão digital versão 2, que nunca coincide com a de uma transferência). Operação inexistente ou de outro workspace devolve `OPERATION_NOT_FOUND`; conta `STANDARD` sem saldo para devolver, `INSUFFICIENT_FUNDS`; operação já estornada por outra chave, `ALREADY_REVERSED`.
- **Registro:** `ON CONFLICT DO NOTHING` sem alvo cobre a chave e o vínculo único; sem linha inserida, o adaptador procura pela chave (repetição ou conflito) e depois pela operação de origem (já estornada).
- **No banco:** `CHECK` liga o tipo ao vínculo; chave estrangeira composta `(workspace_id, reverses_operation_id)`; índice único do vínculo; trigger confere que o estorno espelha uma `TRANSFER` do mesmo workspace (`23514`); trigger rejeita alterar `id`, `workspace_id` ou `kind` de uma conta (`23001`).
- **Reconciliação:** `src/reconciliation/` (`ReconciliationService.reconcile(workspaceId)`) compara, por workspace, o saldo gravado com a soma do ledger, o equilíbrio de cada operação e o total do workspace, e devolve um relatório com as divergências (`BALANCE_MISMATCH`, `UNBALANCED_OPERATION`, `WORKSPACE_TOTAL_NONZERO`). Lê em uma transação `REPEATABLE READ` somente leitura, sem travar as execuções; não corrige nada e não depende do PaymentExecution. Workspace inexistente devolve `WORKSPACE_NOT_FOUND`.
- O saldo materializado ainda pode ser alterado por SQL com privilégio de escrita; a reconciliação detecta a divergência, mas não a impede. Desde a DEV-044, a divergência encontrada bloqueia as movimentações afetadas (abaixo).

## Bloqueio por divergência (DEV-044)

A reconciliação passa a bloquear o que encontra divergente. Nenhum saldo ou lançamento é corrigido: o reparo é futuro.

- **Disparo:** o facilitador vinculado, por HTTP, ou o operador, pela linha de comando. A rotina periódica não existe ainda.
- **Evidência (`reconciliation_run`):** cada execução grava quem disparou (operador, ou facilitador pela identidade), o propósito (`CHECK` ou `RELEASE`), as contagens e as divergências (JSON, centavos em texto). Só de inserção, também para o dono (trigger).
- **Alcance (D18), em `integrity_hold`:**
  - `BALANCE_MISMATCH` bloqueia aquela conta;
  - `UNBALANCED_OPERATION` bloqueia as contas da operação (débito, crédito e as dos lançamentos);
  - `WORKSPACE_TOTAL_NONZERO` congela as movimentações da turma inteira.
  - Como o ledger sempre soma zero, alterar o saldo de uma única conta também deixa o total diferente de zero: a turma congela junto com a conta. Só divergências que se compensam (ou do lado do ledger) ficam restritas às contas.
- **Um bloqueio ativo por escopo:** índices únicos parciais e `ON CONFLICT DO NOTHING`. Repetir a reconciliação, inclusive em paralelo, grava nova evidência e não duplica nem apaga o bloqueio.
- **Ordem entre leitura e gravação:** a reconciliação lê num snapshot `REPEATABLE READ` somente leitura e, em seguida, abre uma transação de escrita (`READ COMMITTED`) que grava evidência, bloqueios e auditoria. Para criar bloqueios, ela trava como as movimentações: congelamento, a trava consultiva exclusiva `finbank:workspace:<id>` (espera as movimentações em curso, que seguram a compartilhada); bloqueio de conta, a compartilhada e as linhas das contas com `FOR NO KEY UPDATE` em ordem de id. Depois do commit, nenhuma movimentação que não viu o bloqueio continua em curso. Uma movimentação no intervalo entre o snapshot e a gravação não desfaz a divergência, porque os caminhos normais não criam nem corrigem divergência.
- **PaymentExecution:** depois das travas do workspace e das contas, lê os bloqueios ativos e recusa com `INTEGRITY_HOLD` (`field`: `workspace`, `debit` ou `credit`) antes da conferência do bloqueio do facilitador, sem lançamento. Vale para transferência, estorno, crédito e PIX. A repetição de uma operação já executada continua devolvendo o resultado original, sem movimentar. A preparação de turma não é afetada, porque cria uma turma nova.
- **Casos de uso:** crédito por HTTP 409 `INTEGRITY_HOLD`; PIX `REJECTED` com `INTEGRITY_HOLD`. Saldo, extrato e histórico continuam legíveis; o saldo do cliente e a conta vista pelo facilitador trazem `integrityHold`, sem o detalhe da divergência.
- **Bloqueios independentes:** o bloqueio do facilitador (DEV-030, `account.status`) e o de integridade coexistem; desbloquear um não libera o outro.

**Facilitador, por HTTP** (`/api/v1/facilitator/workspaces/{workspaceId}`), sem vínculo ou de outra turma 404, cliente 403:

| Rota | Resposta |
|---|---|
| `POST /reconciliations` | 201 `{ run, createdHolds }`: a execução e os bloqueios criados agora |
| `GET /reconciliations?limit=20&cursor=` | `{ items, nextCursor }`, da mais recente para a mais antiga |
| `GET /reconciliations/{runId}` | A execução, com as divergências |
| `GET /integrity-holds?status=ACTIVE\|RELEASED&limit=20&cursor=` | Bloqueios ativos e encerrados |

- Valores em texto decimal com sinal (`recorded`, `ledger`, `difference`, `sum`, `total`); contas por `accountId` e `customerId` (null nas contas técnicas). Nenhum dado pessoal.
- **Nenhuma rota libera.** O usuário de execução não tem `UPDATE` em `integrity_hold`: a liberação só acontece pela linha de comando, que conecta como dono.

**Operador, pela linha de comando:**

```sh
DATABASE_URL=<url do dono> npm run admin -- reconcile --alias minha-turma
DATABASE_URL=<url do dono> npm run admin -- integrity list --alias minha-turma
DATABASE_URL=<url do dono> npm run admin -- integrity release --alias minha-turma --account <conta> --justification "Saldo conferido na investigação"
DATABASE_URL=<url do dono> npm run admin -- integrity release --alias minha-turma --workspace --justification "Saldo conferido na investigação"
```

- **Liberação (D17):** roda uma reconciliação nova (gravada como `RELEASE`) e, sob as mesmas travas, confere de novo o escopo. A conta só se libera sem divergência que a cite; a turma, só com a reconciliação inteira consistente. Divergente: saída 3, bloqueio mantido, evidência e auditoria registradas. Justificativa de 10 a 200 caracteres.
- **No banco:** um trigger aceita só a marcação de liberação, uma vez, apontando para uma execução `RELEASE` posterior ao bloqueio e consistente para o escopo; o bloqueio nunca é apagado.
- **Auditoria:** `RECONCILIATION_RUN`, `INTEGRITY_HOLD_CREATE` e `INTEGRITY_HOLD_RELEASE` (recusada com resultado `UNCHANGED`), só com identificadores.
- **Saída:** só identificadores, motivos e valores; 0 sucesso, 1 falha, 2 uso ou entrada inválida, 3 turma inexistente, sem bloqueio ativo no escopo ou escopo divergente.

## Convenção de módulos

- `src/main.ts`: somente bootstrap (configuração, criação da aplicação, shutdown hooks, listen).
- `src/app.module.ts`: raiz de composição (`AppModule.forRoot(config)`); importa módulos, sem regras.
- `src/<módulo>/`: módulo NestJS. Controllers traduzem HTTP e delegam a serviços de caso de uso.
- `src/persistence/`: adaptador de infraestrutura; sem regras de negócio. Portas de repositório serão criadas quando houver caso de uso concreto.
- Quando houver regra de domínio, ela fica em código sem dependência de NestJS, HTTP ou Prisma; portas e adaptadores são criados somente quando houver necessidade concreta (sem pastas ou interfaces vazias).
- PaymentExecution (`src/payment-execution/`) é o único módulo autorizado a alterar saldos; `test/unit/architecture.spec.ts` falha se outro arquivo de `src/` escrever em contas, operações ou ledger. A reconciliação (`src/reconciliation/`) lê ledger e saldos e grava só a evidência e os bloqueios de integridade (DEV-044).

## Imagem Docker (DEV-004)

`Dockerfile` multi-stage sobre `node:24.21.0-bookworm-slim`:

- `deps`: `npm ci` com dependências de desenvolvimento;
- `build`: `npm run build`;
- `migrate`: `prisma migrate deploy`, com o schema engine da plataforma baixado no build e `openssl`;
- `runtime`: `npm ci --omit=dev`, usuário `node`, `node --import ./dist/telemetry.js dist/main.js`, porta 3000. A mesma imagem roda o worker com `node --import ./dist/telemetry-worker.js dist/worker.js` (sem porta).

Nenhum segredo entra na imagem: `DATABASE_URL` é fornecida quando o container roda. O `.dockerignore` exclui `node_modules`, `dist`, `src/generated`, `test`, `.env` e Git. Orquestração em `../finbank-v2-infra`.

## Preparação de turma a partir de seed (DEV-036)

`GET /api/v1/facilitator/seed-catalog`, `POST /api/v1/facilitator/workspace-preparations` e `GET /api/v1/facilitator/workspace-preparations/{id}`, só para facilitador. O seed `turma-basica` v1 (`src/workspace-preparation/domain/seed.ts`) é declarativo e imutável: de 1 a 10 clientes fictícios (`customer:ana`…, `@example.test`), cada um com conta comum aberta com saldo zero e um crédito educacional inicial pelo PaymentExecution (R$ 0,00 a o limite por crédito). Tudo numa transação: turma e vínculo pela função `create_prepared_workspace` (`SECURITY DEFINER`, `search_path` fixo, só para facilitador ativo; a execução não tem `INSERT` em `workspace` nem em `workspace_membership`), clientes com credencial temporária (hash Argon2id calculado fora da transação), contas, créditos, auditoria e registro só de inserção (`workspace_preparation`, `workspace_preparation_item`). As credenciais aparecem só na resposta da preparação; o relatório nunca as repete. Para recomeçar uma turma existente, veja a seção seguinte.

## Reiniciar turma (DEV-075)

`POST /api/v1/facilitator/workspaces/{workspaceId}/reset`, só para facilitador com vínculo ativo na turma, com `Idempotency-Key` obrigatório e corpo `{ confirmAlias, customers, initialCredit }`. `confirmAlias` precisa ser igual ao código atual da turma (confirmação explícita; diferente: `422 CONFIRMATION_MISMATCH`, sem efeito); `customers` e `initialCredit` seguem os limites do seed `turma-basica`, como na preparação. Nada é apagado:

- **Turma nova:** recebe o código (`alias`), a modalidade e os vínculos ativos de facilitador da anterior (`previous_workspace_id` aponta para ela); a massa vem do seed vigente, com clientes novos, credenciais temporárias e créditos iniciais pelo PaymentExecution; modo educacional, política de aprovação e relógio começam no padrão, sem código de inscrição. Tem registro de preparação, então o relatório da DEV-036 serve para ela.
- **Turma anterior:** fica `ARCHIVED`, com o código guardado em `archived_alias` e o instante em `archived_at`, ledger, extratos, reconciliações e bloqueios intactos. O código de inscrição vigente é revogado; as sessões e as credenciais temporárias dos clientes dela, também. Facilitadores mantêm as sessões e o vínculo nas duas turmas. A anterior é só consulta: toda escrita por HTTP responde `409 WORKSPACE_ARCHIVED` (inclusive administração de clientes, modo educacional e reconciliação), o worker não a processa e marcar notificação como lida é recusado. Avisos de fatos já confirmados antes do arquivamento continuam sendo entregues, como registro histórico (DEV-059, G2).
- **Uma transação:** trava exclusiva da turma anterior (espera as escritas em curso e impede novas), arquivamento, turma nova e vínculos pela função `reset_workspace` (`SECURITY DEFINER`, `search_path` fixo, só para facilitador ativo vinculado; a execução não tem `UPDATE` em `workspace`, `INSERT` em `workspace_membership` nem escrita em `workspace_reset`, que é só de inserção e imutável), massa e auditoria (`WORKSPACE_RESET` nas duas turmas). Qualquer falha desfaz tudo.
- **Uma vez por turma:** dois reinícios simultâneos geram uma turma nova; o outro recebe `409 WORKSPACE_ARCHIVED`. A mesma chave com o mesmo conteúdo devolve o resultado gravado (`200`, sem credenciais, que aparecem só na resposta `201`); com outro conteúdo, `409 IDEMPOTENCY_CONFLICT`. A turma nova pode ser reiniciada de novo, formando uma cadeia.
- **Lista de turmas do facilitador:** traz `archivedAlias` e `previousWorkspaceId` para reconhecer a anterior, cujo `alias` passa a nulo.
- **Linha de comando do operador:** não há comando de reinício. Os comandos que recebem o código da turma passam a atingir a turma nova.
- **Observabilidade:** span `workspace.reset` e linha de acesso com o resultado; a métrica `finbank.workspace.preparations` conta o reinício com resultado próprio (`RESET`, `RESET_ARCHIVED`, `RESET_CONFIRMATION_MISMATCH`, `RESET_IDEMPOTENCY_CONFLICT`, `RESET_REPLAYED`, `RESET_DENIED`). Credenciais, e-mails, código da turma e chave de idempotência nunca vão para logs, spans ou erros.

## Simulação integral: sem rede externa (DEV-037)

Tudo é simulado dentro do FinBank V2: nenhum módulo chama Banco Central, SPI, DICT, bancos, gateways ou consultas cadastrais. Duas guardas protegem isso:

- **No código (`test/unit/simulation-guard.spec.ts`, roda no `verify`):** nenhum arquivo de `src/` importa `http`, `https`, `http2`, `net`, `tls`, `dgram` ou `dns` (com ou sem `node:`) nem cliente de rede (`axios`, `undici`, `got`, `node-fetch`, `ws`…), nem usa `fetch`, `WebSocket`, `XMLHttpRequest` ou `EventSource`. A única exceção é `src/healthcheck.ts`, que consulta a própria API em `127.0.0.1` (conferido). As dependências de produção ficam travadas numa lista revisada; a configuração lê exatamente as variáveis revisadas, e nenhum nome sugere integração externa. Uma dependência ou variável nova exige atualizar a lista na história que a traz.
- **Nos testes (`test/support/network-guard.ts`, carregado por `setupFiles` nas suítes de unidade, integração e contrato):** conexões de saída para destinos que não sejam loopback ou socket local recebem erro no socket na hora (`NetworkGuardError`), sem DNS nem tráfego. O PostgreSQL de teste (testcontainers em `localhost`), o Docker (socket local) e o Pact (loopback) continuam funcionando. O `globalSetup`, que sobe o container, fica fora da guarda.

O `npm audit` do `verify` consulta o registro do npm: é ferramenta de desenvolvimento, não comportamento da aplicação.
