# Task 4: Scheduling and Automatic Reconciliation Report

## Delivered

- `startSchedulers(deps)` runs mock-data generation plus incremental ingestion every 10 seconds, a 24-hour automatic reingest every hour, and a seven-day reconciliation every day. Each schedule has an independent in-flight guard, logs skipped overlap as `{ event: 'scheduler_overlap_skipped', schedule }`, and the async stop function clears future schedules and prevents a pending generation from launching collection after shutdown.
- `ReconciliationService` pages the source adapter and compares every stable source record ID with the SHA-256 of its exact source JSON stored in `raw_records`. It writes all comparison results and creates one pending `AUTO_RECONCILIATION` recovery job per source/type/range when a missing or mismatched record is found.
- Server startup now shares the mock generator with the scheduler, connects the existing ingestion service and reconciliation service to the in-process Mock HTTP API, and stops schedulers before releasing the PostgreSQL pool.

## TDD evidence

### RED

1. `npm test -- tests/ingestion/scheduler.test.ts` failed during collection because `src/ingestion/scheduler.ts` did not exist.
2. `npm test -- tests/ingestion/reconciliation.test.ts` failed during collection because `src/ingestion/reconciliation.ts` did not exist.
3. The stop-during-generation assertion then failed with three ingestion calls, proving that clearing intervals alone did not prevent an already-active incremental run from continuing after shutdown.

### GREEN

1. The scheduler focused suite passed after implementing timers, schedule-specific overlap guards, structured warnings, and shutdown cancellation.
2. The live PostgreSQL reconciliation suite passed after implementing paginated ID-and-hash comparison, reconciliation-result persistence, and recovery-job deduplication.

## Verification

- `TEST_DATABASE_URL=postgres://looker_task4:looker_task4@127.0.0.1:55437/looker_task4_test npm test -- tests/ingestion` — 5 files, 16 tests passed.
- `TEST_DATABASE_URL=postgres://looker_task4:looker_task4@127.0.0.1:55437/looker_task4_test npm test` — 9 files, 34 tests passed.
- `npm run build` — passed.
- `git diff --check` — passed.

A temporary `postgres:16-alpine` container on port 55437 provided the live integration database and will be removed after the task commit.

## Fix Round 1

### Root causes

- Incremental collection captured identical `from` and `to` timestamps before generation. On a first run with no checkpoint, a tick generated after that instant could never be selected by the source range.
- Recovery-job deduplication depended on `WHERE NOT EXISTS`, which has no database uniqueness guarantee across concurrent transactions. Result recording and job lookup were also separate writes.
- Schedule guards were scoped to each schedule name, so an incremental run could overlap an hourly reingest or daily reconciliation. Shutdown cleared timers but did not wait for in-flight promises, and the production Fastify instance had logging disabled.

### RED

1. `npm test -- tests/ingestion/scheduler.test.ts` failed five new cases: the incremental request was `[12:00:10,12:00:10]` instead of the required post-generation window, `stop()` resolved before active generation/ingestion work, cross-schedule jobs were not serialized, and the failure event contained `raw payload: customer-secret`.
2. `TEST_DATABASE_URL=postgres://looker_task4:looker_task4@127.0.0.1:55438/looker_task4_fix1_test npm test -- tests/db/migrations.test.ts tests/ingestion/reconciliation.test.ts` failed because a duplicate active `AUTO_RECONCILIATION` row inserted successfully instead of returning PostgreSQL error `23505`.

### GREEN

- Incremental work now generates first, captures `to` afterward, and queries the preceding 10-second window. The scheduler test appends a real `generateTick` record to `MockSourceStore` at `12:00:15Z` and proves `tick-sale-000001` is recovered.
- A single scheduler coordinator queues different schedule classes, skips duplicate queued/active work with a structured warning, and `stop()` clears queued future work then awaits the active drain. Tests cover queued incremental/hourly/daily collisions and stop during both ingestion and reconciliation.
- Scheduler failures emit only `{ event, schedule, errorType }`; Fastify production startup enables Pino and passes `app.log` as the scheduler logger.
- New immutable migration `003_active_auto_reconciliation_job_unique.sql` first marks legacy duplicate active recovery jobs as failed, then creates a partial unique index for the exact active recovery identity. Reconciliation creates/reuses that job with `ON CONFLICT` inside the same transaction that records the result. A `Promise.all` test proves two racing reconciliations produce one job and two linked result rows.

### Fix verification

- `TEST_DATABASE_URL=postgres://looker_task4:looker_task4@127.0.0.1:55438/looker_task4_fix1_test npm test` — 9 files, 40 tests passed.
- `npm run build` — passed.
- `git diff --check` — passed.

The Fix Round 1 temporary PostgreSQL container uses port 55438 and will be removed after commit.

## Fix Round 2

### Root causes

- `Promise.all` rejects when its first child rejects, while the other ingestion or reconciliation promises continue. That allowed the scheduler drain to release its coordinator and shutdown wait before the remaining type finished.
- Recovery-job creation handled a conflict by selecting an active row in a second statement. If the conflicting row became terminal in between, that select could be empty and the old non-null assertion converted `undefined` to `NaN`.

### RED

1. `npm test -- tests/ingestion/scheduler.test.ts` failed multi-type incremental and hourly regressions: a rejected `sales` promise released the coordinator, so later schedules launched while the deferred `production` promise remained active (`8` and `4` ingestion calls rather than the expected `2`).
2. `npm test -- tests/ingestion/reconciliation.test.ts` failed because `createOrReuseRecoveryJob` was absent. The new controlled query sequence models conflict → no active lookup → successful retry.

### GREEN

- `settleAll` uses `Promise.allSettled`, then rethrows one rejection only after every launched sibling settles. Incremental, hourly reingest, and daily reconciliation all use it; regression tests prove queued work stays blocked and `stop()` waits for deferred siblings.
- `createOrReuseRecoveryJob` is now exported as a focused database boundary and makes up to three conflict-safe create/select attempts inside the caller's transaction. It returns only a real job ID or throws a clear error; it can no longer return `NaN`. A live row-lock/status-transition test proves a terminal conflicting job is replaced or reused with one active recovery job.

### Fix verification

- `TEST_DATABASE_URL=postgres://looker_task4:looker_task4@127.0.0.1:55439/looker_task4_fix2_test npm test -- tests/ingestion/reconciliation.test.ts tests/ingestion/scheduler.test.ts` — 14 tests passed.
- Final full-suite/build/diff evidence is recorded with the Task 4 Fix Round 2 commit.

The Fix Round 2 temporary PostgreSQL container uses port 55439 and will be removed after commit.
