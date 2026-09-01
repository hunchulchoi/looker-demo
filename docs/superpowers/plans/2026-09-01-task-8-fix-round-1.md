# Task 8 Review Fix Round 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the delivery documents executable and truthful, enforce the documented real-API timestamp/identifier contract, prevent supplier secrets from reaching operational persistence, and add complete PostgreSQL plus Grafana disaster-recovery handoff.

**Architecture:** Keep the existing compile-time `SourceAdapter` boundary; do not add a fake runtime real mode without a real vendor implementation. Add one shared strict ISO-offset validator at the domain boundary, one safe failure summarizer at the ingestion boundary, executable documentation smoke checks, and dedicated Grafana-volume backup/restore scripts exercised by Docker smoke.

**Tech Stack:** Node.js 22, TypeScript 5, Vitest, Bash, Docker Compose, PostgreSQL 16, Grafana OSS 12

**Spec:** `docs/superpowers/specs/2026-09-01-pos-scm-grafana-mvp-design.md`

## Global Constraints

- Use strict red-green TDD for every TypeScript or shell behavior change.
- Do not persist or log arbitrary upstream `Error.message` values.
- Runtime source timestamps require a full date-time and explicit `Z` or numeric offset.
- Operational procedures require Docker, Bash and curl only; host Node/npm are developer-only.
- Restore scripts require explicit confirmation and operate only on named application targets.
- No subagents.

---

### Task 1: Strict source contract

**Files:**
- Create: `src/domain/timestamp.ts`, `tests/domain/timestamp.test.ts`
- Modify: `src/ingestion/service.ts`, `src/mock/routes.ts`, `src/mock/store.ts`
- Test: `tests/ingestion/service.test.ts`, `tests/mock/routes.test.ts`

**Interfaces:**
- Produces: `isIsoDateTimeWithOffset(value: unknown): value is string`
- Consumes: source `createdAt`, `updatedAt`, query boundaries and cursor timestamps

- [ ] Write unit cases accepting `2026-09-01T00:00:00Z` and `+09:00`, rejecting date-only, local/ambiguous, impossible date and invalid offset values.
- [ ] Run `npm test -- tests/domain/timestamp.test.ts` and observe failure because the module does not exist.
- [ ] Implement the strict validator with a structural regex, calendar/range validation and `Date.parse` check.
- [ ] Run the focused unit test green.
- [ ] Add live-ingestion tests proving whitespace-only `id`/`orderNumber` and ambiguous `createdAt`/`updatedAt` are quarantined.
- [ ] Run the live focused test red against current Zod validators.
- [ ] Use the shared validator and non-whitespace refinements in ingestion; use it for Mock query/cursor parsing.
- [ ] Run domain, ingestion and Mock route tests green.

### Task 2: Safe upstream failure persistence

**Files:**
- Modify: `src/ingestion/retry.ts`, `src/ingestion/service.ts`, `src/db/repositories.ts`, `src/reprocessing/service.ts`
- Test: `tests/ingestion/retry.test.ts`, `tests/ingestion/service.test.ts`, `tests/reprocessing/service.test.ts`, `tests/db/views.test.ts`

**Interfaces:**
- Produces: `summarizeFailure(error): { errorClass, statusCode?, code?, message }`
- Repository receives only that bounded summary, never raw upstream error text.

- [ ] Add a unit test with `Bearer vendor-secret-123` in nested error messages and assert the summary contains only stable class/status/allowlisted code and fixed text.
- [ ] Run the retry test red because `summarizeFailure` is absent.
- [ ] Implement recursive status/code inspection with a fixed allowlist and bounded fixed messages.
- [ ] Run the retry test green.
- [ ] Add a live ingestion test whose adapter throws a retryable secret-bearing error; assert the secret is absent from `ingestion_runs`, `ingestion_failures`, `v_ingestion_failures_open`, and captured logger-shaped data.
- [ ] Run the focused live test red and confirm the current raw message is persisted.
- [ ] Change service/repository to persist only the summary and replace reprocessing raw exception persistence with a stable message.
- [ ] Run focused live and reprocessing/view tests green.

### Task 3: Executable documentation smoke and exact traceability

**Files:**
- Create: `tests/docs-smoke.sh`, `scripts/check-docs.mjs`
- Modify: `docs/requirements.md`, `package.json`, `.gitignore`
- Test: `tests/docs-smoke.sh`

**Interfaces:**
- Produces: `npm run test:docs`
- Checks: required files, local Markdown links, R-01 through R-20 rows with inline executable commands, required scope/ownership/budget topics, direct dependency license/version consistency.

- [ ] Write `scripts/check-docs.mjs` and a shell entrypoint that fail because the current requirements rows contain prose-only verification cells.
- [ ] Run `bash tests/docs-smoke.sh` and observe the expected traceability failure.
- [ ] Replace every R-row verification cell with exact commands such as `bash tests/smoke.sh`, focused `npm test -- ...`, `npm run build`, or `bash tests/docs-smoke.sh`.
- [ ] Add `test:docs` and run `bash tests/docs-smoke.sh` green.

### Task 4: Grafana state DR and Docker-only operations

**Files:**
- Create: `scripts/grafana-backup.sh`, `scripts/grafana-restore.sh`
- Modify: `tests/smoke.sh`, `README.md`, `docs/operations.md`, `docs/data-integration.md`

**Interfaces:**
- Backup: `GRAFANA_BACKUP_DIR=... scripts/grafana-backup.sh`
- Restore: `scripts/grafana-restore.sh --confirm ARCHIVE`
- Both operate only through the Compose `grafana` service and its `/var/lib/grafana` named volume.

- [ ] Extend Docker smoke to create a Grafana user, stop Grafana, call the absent backup script, mutate state, call the absent restore script, and assert the account is restored.
- [ ] Run `bash tests/smoke.sh` and observe failure at the missing script after earlier smoke gates pass.
- [ ] Implement backup with `umask 077`, partial file, custom retention and a stopped-Grafana precondition.
- [ ] Implement restore with `--confirm`, readable non-empty archive checks, archive path traversal checks, stopped-Grafana precondition and extraction only into `/var/lib/grafana`.
- [ ] Replace operational host `npm`/`node` commands with direct scripts or Dockerized Node; declare Bash/curl prerequisites.
- [ ] Document exact fresh-host source/config/secrets/PostgreSQL/Grafana/health/cutover/rollback sequence.
- [ ] Replace the nonexistent source-mode flag claim with compile-time adapter release commands, focused test/build/staging/cutover/rollback steps.
- [ ] Run shell syntax, docs smoke and Docker smoke green.

### Task 5: Final verification and commit

**Files:**
- Modify: `.superpowers/sdd/2026-09-01-pos-scm-grafana-mvp/task-8-report.md` (ignored report)

- [ ] Start an isolated PostgreSQL Compose project and run `TEST_DATABASE_URL=... npm test`; require 120+ tests, zero skipped.
- [ ] Run `bash tests/docs-smoke.sh`.
- [ ] Run `npm run build`.
- [ ] Run `bash tests/smoke.sh` and require `ALL SMOKE CHECKS PASSED` including Grafana state restore.
- [ ] Run `bash -n scripts/*.sh tests/*.sh` and `git diff --check` plus staged diff check.
- [ ] Append Fix Round 1 evidence and self-review to the Task 8 report.
- [ ] Commit with a focused review-fix message and leave the feature worktree in place for the parent coordinator.
