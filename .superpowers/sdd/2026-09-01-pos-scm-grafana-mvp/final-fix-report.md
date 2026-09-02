# Final whole-branch fix report

Date: 2026-09-01<br>
Branch: `feature/pos-scm-grafana-mvp`<br>
Review base: `7d0875b3006bf211307e92ca845143be290d80b4`<br>
Pre-wave HEAD: `dcc2c8481c49f5210b22d08156a06cd9f298d16a`

## Outcome

All Critical, Important Internal, Important Cursor, and Security/Polish findings in the final review package are addressed. The changes preserve the existing source-record model while making its one-line-per-sale constraint explicit at the boundary, make recovery durable and prompt, restrict Grafana to sanitized analytics views, and exercise shutdown/restart and disaster recovery in the Docker smoke test.

The final fresh PostgreSQL run passed all 20 test files and all 178 tests. The full Docker smoke passed, including the Compose-safe administrator hash, runtime login, Node as PID 1, SIGTERM drain and exit code 0, restart backfill, Grafana state recovery, and PostgreSQL backup/restore.

## Finding-by-finding resolution

| # | Finding | Resolution and regression evidence |
|---:|---|---|
| 1 | Requested 24-hour replay overwritten by checkpoint overlap | Automatic ingestion now starts at `min(requestedFrom, checkpoint - overlap)`. `preserves the scheduler requested 24-hour replay through the ingestion service` executes the real scheduler callback through `IngestionService` and proves the complete window survives. |
| 2 | Store-scoped/manual work advances a global checkpoint | Only automatic accepted/normalized records advance the global checkpoint. Manual and store-scoped reprocessing leave it unchanged. The regression test then performs automatic collection and proves a second store remains collectible. |
| 3 | No SIGTERM/SIGINT drain | `installGracefulShutdown` handles both signals once through `app.close()`. Fastify close hooks stop schedulers, await reprocessing, and close the pool. Unit tests hold an in-flight close hook to prove the drain is awaited. Docker smoke proves Node is PID 1, `docker compose stop --timeout 30 app` exits 0, and no ingestion/reprocessing row remains active. |
| 4 | Migrations rerun; temporary base-table grant | `schema_migrations` records filename, SHA-256 checksum, and apply time. A database/schema advisory lock serializes runners; each migration and its ledger row share one transaction. Detection of a legacy 009 install atomically baselines 001-009 before applying new migrations. Fresh migration 007 no longer grants protected base tables. Immutable 011 revokes obsolete upgrade grants and grants only approved views. Tests cover idempotence, concurrency, legacy upgrade, checksum-backed ledger contents, and final reader privileges. |
| 5 | Deleted sales and linked discounts remain analytic | Immutable migration 011 recreates the affected views so deleted/cancelled sales and their linked adjustment/discount records do not contribute. Exact-KPI view tests insert deleted source fixtures and prove totals remain unchanged. |
| 6 | Corrected records never resolve incidents | Corrected stable source records resolve matching open quarantine incidents. Successful retries resolve covered ingestion failures only when time, data type, source, and safe store scope agree. Operations views already filter on `resolved_at`, so resolved rows disappear. Tests cover matching correction and scoped resolution. |
| 7 | Restart leaves unreconstructable Mock ticks mismatched forever | Reconciliation recognizes persisted Mock-only ephemeral `tick-sale-*` and `tick-production-*` rows as non-durable generator artifacts and excludes only those DB-only identities. A restart-style regression proves they do not create endless no-op automatic jobs. |
| 8 | README hash assignment unsafe for Compose | `scripts/admin-password-hash.mjs` emits one complete single-quoted `ADMIN_PASSWORD_HASH='scrypt$...$...'` assignment. README tells the operator to paste the whole assignment; `.env.example` uses the same quoting. The CLI test uses a shell-special password and authenticates with the emitted hash. Docker smoke verifies Compose canonical escaping and a real container login. |
| 9 | Restored database selection is shell-only | The DR procedure writes `POSTGRES_DB` into `.env`, verifies the exact persisted line, unsets the shell override, and only then starts Compose. The documentation checker accepts the persisted sequence and rejects a shell-only export. |
| 10 | `git diff --check` failures | Markdown trailing-space hard breaks were replaced with portable `<br>` formatting and trailing whitespace removed. Whole-branch diff check from the review base is clean. |
| 11 | Repeated quarantine duplication and unsafe checkpoint advance | Migration 010 adds a stable quarantine identity and a partial unique key for open incidents. Invalid input uses UPSERT, while corrected input resolves the open identity. A page containing only quarantined rows does not advance the checkpoint; only accepted normalized records can do so. Tests cover repeat-invalid idempotence and quarantine-only pages. |
| 12 | Reconciliation checks raw hash only and fetches without retry | A match now requires the exact raw hash, a normalized business-table row, and no unresolved quarantine. Source pages use the shared bounded retry policy. Tests independently remove the normalized row, add an open quarantine, and inject a transient source error. |
| 13 | Oldest overlapping pending job starves the queue | Claiming uses `NOT EXISTS` against active overlaps and selects the oldest eligible row. The worker can skip a blocked oldest job and drain another independent pending job; a regression test proves it. |
| 14 | Reconciliation jobs wait for periodic recovery | After the recovery job transaction commits, reconciliation invokes `onRecoveryJobAvailable`. Server wiring calls `reprocessing.enqueue()` immediately. Callback failure is contained because the durable PENDING row remains available to recovery scanning. The test proves notification occurs after commit. |
| 15 | Dashboard labels/dimensions do not match data | Sales trend is honestly labeled daily and overview is labeled as selected-range cumulative data. Sale records now retain `paymentMethod`; production retains `wasteReason` and positive `unitCost`; generator, repository, views, and dashboard SQL use those fields. Static dashboard tests assert the labels and actual mapped dimensions. |
| 16 | Multi-item sales silently use `items[0]` | The source contract now requires exactly one normal line per sale source record and rejects multi-item input into quarantine. Integration documentation requires real adapters to expand vendor orders into stable line records and blocks cutover until transaction-count semantics are explicitly approved or a separate order model is added. A regression test proves no silent first-item attribution. |
| 17 | No role-password rotation procedure | Operations documentation provides exact `ALTER ROLE` commands plus `.env` updates and an ordered restart/health-check sequence: application role and app first, reader role and Grafana second. The checker rejects restart-before-persist ordering. |
| 18 | Persisted cursor is misleading and unused | Migration 010 removes `sync_checkpoints.cursor`; repository and interface no longer expose it. Cursor is documented as in-memory pagination state for a single run, while restart recovery uses the time checkpoint and overlap. Migration tests assert the column is absent. |
| 19 | Admin design migration references drifted | `docs/admin-console-and-dashboard-design.md` now points to migrations 007, 008, and 009 for analytics, restricted quarantine, and freshness views. |
| 20 | Grafana raw-variable SQL interpolation | All `${store:raw}` and `${category:raw}` interpolation is removed. Sentinel and selected-value conditions use Grafana `:sqlstring` quoting. Static tests reject raw interpolation and verify escaped variables in all dashboards. |
| 21 | Misleading UI status/font claims | The pipeline header is honest static copy (`재수집 작업 관리`) rather than a fake live status. The unsupported Pretendard claim/import is removed in favor of the local system font stack. |
| 22 | Sample volume and equal-timestamp metadata | Deterministic generation now gives weekends a distinct sales volume and populates the new business dimensions. Equal source timestamps update normalized rows when status or other mapped metadata changes. Tests cover both behaviors. |

## TDD evidence

Tests were added first for each behavior cluster and observed failing before implementation. The following captures the material RED to GREEN transitions from this wave.

| Cluster | RED evidence | GREEN evidence |
|---|---|---|
| Checkpoint, quarantine, incident, single-line sales, equal-time UPSERT | Focused live `tests/ingestion/service.test.ts`: 8 new failures, including 24-hour replay reduced to checkpoint overlap, manual checkpoint movement, repeated quarantine rows, unresolved incidents, silent multi-item acceptance, and stale equal-timestamp metadata. The isolated scheduler-through-service assertion observed a previous-day `12:00` request reduced to `11:20` on the current day. | Focused live suite passed 18/18. |
| Dashboard business dimensions and sample shape | `tests/mock/generator.test.ts` initially failed for missing payment/waste/cost dimensions and equal weekday/weekend counts. | Generator plus Mock/admin route suites passed 17/17. |
| Reconciliation and queue recovery | Focused reconciliation/reprocessing run initially had 6 failures: missing normalized/quarantine mismatch, missing source retry, Mock tick restart mismatch, no prompt wake, queue starvation, and test identity maintenance. | Focused live suites passed 34/34. |
| Graceful shutdown | `tests/server.test.ts` initially failed both signal cases because `installGracefulShutdown` did not exist. | Server suite passed 7/7, proving both signals and one-shot awaited drain. |
| Migration ledger and reader security | `tests/db/migrations.test.ts` initially had 3 failures: absent ledger, concurrent type/name collision, and rerun destruction of a legacy marker view. | Migration/view live suites passed 10/10; fresh and upgrade reader restrictions passed. |
| Deleted analytics | Exact KPI fixture initially included the deleted sale and its linked adjustment/discount. | View assertions passed with unchanged expected KPIs. |
| Dashboard SQL/semantics | Static dashboard run initially failed on dishonest titles, missing mapped dimensions, and raw variable interpolation. | Dashboard suite passed 15/15. |
| Compose-safe hash and DR/rotation docs | Password/docs focused run initially had 5 failures for the missing generator, missing persistent-DB checker, and missing ordered rotation checks. | Password/docs/dashboard focused run passed 35/35. |
| Full Docker composition | The first new pre-start assertion expected literal single-dollar serialization. Compose canonical JSON correctly represents a literal dollar as `$$`; inspection isolated this to the assertion before any service started. | The assertion now checks Compose's escaped canonical representation, while the later real login proves the container receives and verifies the original single-dollar scrypt hash. Full smoke passed. |

## Final verification evidence

### Fresh PostgreSQL integration suite

Command:

```sh
bash tests/live-pg.sh
```

Result after the final migration-baseline atomicity review:

```text
Test Files  20 passed (20)
Tests       178 passed (178)
Duration    21.16s
```

This run created a new isolated PostgreSQL database and exercised migrations, repositories, ingestion, reconciliation, reprocessing, admin, dashboards, documentation validators, and unit-level behavior.

### Full Docker smoke

Command:

```sh
bash tests/smoke.sh
```

Result:

```text
PASS: Compose config safely escapes the generated quoted admin password hash
PASS: application container runs as a non-root user
PASS: application, admin, PostgreSQL, and Grafana health checks respond
PASS: initial load contains 90-day source coverage and populated analytics views
PASS: configured generation interval drives the scheduler (6s maximum observed gap)
PASS: incremental generation increased sales (2973 -> 2977)
PASS: Grafana reader is restricted to analytics views
PASS: Grafana exposes one healthy datasource and five dashboards
PASS: Grafana state backup restores persisted accounts and resets the administrator credential
PASS: manual overlapping reprocessing succeeds without duplicate source keys
PASS: app runs as Node PID 1 and SIGTERM drains schedulers/workers with exit code 0
PASS: restart backfilled source time advanced during downtime (2981 -> 3012)
PASS: custom-format backup restored into a temporary database with matching data
ALL SMOKE CHECKS PASSED
```

The smoke used isolated project, volume, port, backup, and recovery-database names and cleaned them on exit.

### Additional gates

The following focused/final gates passed during the wave:

```sh
npm run build
npm run test:docs
npm test -- tests/admin/password-hash-cli.test.ts tests/docs/check-docs.test.ts tests/grafana/dashboards.test.ts
bash -n tests/smoke.sh scripts/*.sh tests/*.sh
git diff --check 7d0875b
```

Observed focused results include 35/35 for password/docs/dashboard, 34/34 for reconciliation/reprocessing, 18/18 for ingestion, and 10/10 for migrations/views. The final whole-branch diff is whitespace-clean.

## Upgrade and operational notes

- Migration 010 is the immutable ingestion-reliability upgrade: incident identity/deduplication, failure scope, and removal of misleading persisted cursor state.
- Migration 011 is the immutable analytics/security upgrade: protected-table revocation plus corrected sales/discount views and mapped dimensions.
- Migration 007 was also edited to remove obsolete protected-table grants for fresh installs. Existing installs receive the mandatory revoke from 011.
- A detected legacy installation through 009 is baselined under the same advisory lock, and all baseline ledger inserts are atomic. Applied migration checksum changes fail closed.
- Mock tick exclusion is intentionally limited to the documented Mock source and known ephemeral ID prefixes; it does not suppress vendor or durable-source mismatches.
- The MVP remains one sale line per source record. Vendor adapters must expand multi-item orders before ingestion; an order-level transaction model remains a deliberate future schema decision rather than implicit first-item behavior.

## Residual status

No unresolved Critical or Important findings remain from the supplied final review package. The intentional constraints above are documented acceptance boundaries, not silent runtime fallbacks.
