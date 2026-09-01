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
