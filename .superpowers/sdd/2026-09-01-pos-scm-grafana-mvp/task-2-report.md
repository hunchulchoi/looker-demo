# Task 2 Report: Deterministic Sample Data and Mock API

## Delivered files

- `src/domain/types.ts` — source record, page, sale, production, discount, and generated-data contracts.
- `src/mock/catalog.ts` — fixed five-store, four-category, twenty-product catalogue.
- `src/mock/generator.ts` — seeded initial/tick generation with UTC timestamps, integer won amounts, linked discounts, production data, and original-sale-linked cancellation, partial-refund, and negative-adjustment records.
- `src/mock/store.ts` — in-memory filter and `(updatedAt, id)` cursor pagination with base64url JSON cursors.
- `src/mock/routes.ts` — POS, SCM, and discount routes with inclusive range filters, cursor validation, and error/latency injection.
- `src/server.ts` — Fastify assembly and `/health` route; `MOCK_ERROR_RATE` and `MOCK_LATENCY_MS` are read at server construction unless test options override them.
- `tests/mock/generator.test.ts`, `tests/mock/routes.test.ts` — generator and HTTP-boundary behavior tests.

## TDD evidence

### RED 1 — missing generator

Command:

```text
npm test -- tests/mock/generator.test.ts
```

Result: exit 1. Vitest failed during collection with `Cannot find module '../../src/mock/catalog.js'`, proving the requested generator/catalogue contract did not exist.

### GREEN 1 — generator

Command:

```text
npm test -- tests/mock/generator.test.ts
```

Result: exit 0; `4 passed`.

### RED 2 — ISO boundary normalization

The route test `includes boundary records when clients omit UTC milliseconds` was added before the normalization fix.

Command:

```text
npm test -- tests/mock/routes.test.ts
```

Result: exit 1; `expected [] to include 'sale-0-0-000000'`. The raw lexical comparison excluded a record at an inclusive ISO boundary written without milliseconds.

### GREEN 2 — inclusive UTC filter

Command:

```text
npm test -- tests/mock/routes.test.ts
```

Result: exit 0; `5 passed` after parsing query timestamps to canonical UTC ISO strings before filtering.

### RED 3 — real-time tick visibility

The tick test was extended to require a newly generated sale's `updatedAt` to equal its supplied UTC creation time.

Command:

```text
npm test -- tests/mock/generator.test.ts
```

Result: exit 1; `expected false to be true`. New records were incorrectly assigned an update time two minutes in the future and could be excluded from a collector querying through `now`.

### GREEN 3 — immediate tick availability

Command:

```text
npm test -- tests/mock/generator.test.ts
```

Result: exit 0; `4 passed` after new sales retain `updatedAt === createdAt`; adjustment records still use a later update timestamp.

## Final verification

```text
npm test
```

Exit 0: `11 passed | 3 skipped (14)`. The three existing database migration tests were skipped because `TEST_DATABASE_URL` is not set.

```text
npm run build
```

Exit 0: `tsc -p tsconfig.json` completed with no diagnostics.

```text
git diff --check
```

Exit 0 with no whitespace errors.

## Self-review

- Fixed catalogue cardinalities and product-category coverage are tested.
- Generated values are seed-reproducible; timestamps are serialized UTC ISO strings; sales and discounts retain stable IDs and links.
- A real-time tick is immediately visible to an incremental query through its supplied `now` boundary.
- All three negative transaction forms have `originalSaleId` and an explicit `adjustmentKind`, so a later net-sales consumer can treat the adjustment exactly once rather than independently reclassifying the original sale.
- Range boundaries are inclusive after ISO normalization; pagination advances only past the `(updatedAt, id)` cursor pair, preventing duplicate page-boundary records.
- Error rate is clamped to `[0, 1]`, latency to a non-negative value, and both are injectable for resilience tests.
- Scope is limited to Task 2 Mock API/data concerns, including its required source-emission timer; no ingestion, reconciliation, database repository, admin, or Grafana work was added.

## Fix Round 1

### Changed files

- `src/mock/generator.ts` — makes cancellation, partial-refund, and negative-adjustment selection mutually exclusive per original sale.
- `src/mock/store.ts` — merges generated data, encodes only cursor keys, and canonicalizes decoded cursor timestamps.
- `src/server.ts` — owns the configurable 10-second tick interval, merges tick data into the route store, and clears the interval on server close.
- `tests/mock/generator.test.ts` — validates per-original adjustment uniqueness and a net-total invariant.
- `tests/mock/routes.test.ts` — validates cursor privacy, timestamp normalization, and fake-timer tick visibility.

### RED/GREEN evidence

1. Adjustment invariant

```text
npm test -- tests/mock/generator.test.ts
```

RED exit 1: `expected true to be false` at the assertion that an original sale had not already received an adjustment. This reproduced the cancellation/partial-refund/negative-adjustment overlap. GREEN exit 0 after mutually exclusive selection: `5 passed`.

2. Cursor payload

```text
npm test -- tests/mock/routes.test.ts
```

RED exit 1: decoded cursor keys included `createdAt`, `payload`, `status`, and `storeId` instead of only `id` and `updatedAt`. GREEN exit 0 after explicit key projection: `6 passed`.

3. Cursor timestamp normalization

```text
npm test -- tests/mock/routes.test.ts
```

RED exit 1: a cursor containing the equivalent timestamp without milliseconds selected `sale-0-0-000004` instead of the expected first item `sale-0-3-000003`. GREEN exit 0 after `new Date(parsed.updatedAt).toISOString()`: `7 passed`.

4. Timed tick appearance

```text
npm test -- tests/mock/routes.test.ts
```

RED exit 1: after `vi.advanceTimersByTimeAsync(10_000)`, the API response did not contain `tick-sale-000001`. GREEN exit 0 after interval-owned `generateTick` plus in-memory append: `8 passed`.

### Fix Round 1 final verification

```text
npm test -- tests/mock/generator.test.ts
npm test -- tests/mock/routes.test.ts
npm test
npm run build
git diff --check
```

All commands exited 0. The full suite reported `15 passed | 3 skipped (18)`; the existing migration tests remain skipped without `TEST_DATABASE_URL`.
