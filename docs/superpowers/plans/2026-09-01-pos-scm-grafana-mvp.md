# POS·SCM Grafana MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 자동 생성 Mock POS·SCM API를 증분·재수집해 PostgreSQL에 안전하게 저장하고 Grafana와 운영 화면에서 조회하는 Docker 기반 MVP를 구축한다.

**Architecture:** TypeScript/Fastify 단일 애플리케이션 안에서 Mock API, 공급사 어댑터, 수집 워커와 운영 API를 모듈로 분리한다. PostgreSQL의 원본·정규화·운영 테이블과 멱등 UPSERT를 데이터 신뢰성 경계로 삼고, Grafana는 프로비저닝된 조회 전용 연결과 대시보드 JSON을 사용한다.

**Tech Stack:** Node.js 22, TypeScript 5, Fastify 5, PostgreSQL 16, `pg`, Zod, Pino, Vitest, Docker Compose, Grafana OSS 12

**Spec:** `docs/superpowers/specs/2026-09-01-pos-scm-grafana-mvp-design.md`

## Global Constraints

- 초기 실행 시 최근 90일 데이터를 만들고 실행 중 약 10초마다 신규 데이터를 생성한다.
- 증분 수집은 기본 10분 중첩 구간, 멱등 UPSERT, 트랜잭션 이후 체크포인트 갱신 원칙을 지킨다.
- 수동 재수집 기본 최대 범위는 31일이며 더 긴 범위는 31일 이하 작업으로 분할한다.
- Grafana 자동 새로고침 기본값은 10초이며 DB 사용자는 분석 뷰 SELECT 전용이다.
- 로그에는 인증정보와 원본 고객 데이터 전체를 기록하지 않는다.
- 모든 업무 시각은 UTC로 저장하고 화면·일별 집계는 `Asia/Seoul` 기준으로 표시한다.
- 단일 관리자 로그인은 MVP 범위이며 RBAC, Google SSO와 비상 CSV 업로드는 확장안으로 문서화한다.
- 구현은 테스트 우선으로 진행하고 각 Task가 끝날 때 전체 테스트를 실행한다.

---

## File Map

```text
package.json                         개발·테스트·실행 명령과 의존성
tsconfig.json                        TypeScript 설정
vitest.config.ts                     단위·통합 테스트 설정
.env.example                         비밀이 아닌 환경변수 예시
Dockerfile                           애플리케이션 이미지
docker-compose.yml                   app, postgres, grafana 구성
src/config.ts                        환경변수 파싱
src/server.ts                        Fastify 조립과 수명주기
src/domain/types.ts                  공통 업무·페이지 타입
src/mock/catalog.ts                  지점·상품 기준정보
src/mock/generator.ts                결정적 90일/실시간 데이터 생성
src/mock/store.ts                    Mock 원천 저장소와 범위·커서 조회
src/mock/routes.ts                   POS·SCM·할인 Mock API
src/db/pool.ts                       PostgreSQL 연결
src/db/migrate.ts                    SQL 마이그레이션 실행기
src/db/repositories.ts               원본·업무·운영 데이터 저장
src/adapters/source.ts               공급사 API 포트
src/adapters/mock-http-source.ts     Mock API HTTP 어댑터
src/ingestion/retry.ts               재시도 분류·백오프
src/ingestion/service.ts             페이지 수집·UPSERT·체크포인트
src/ingestion/scheduler.ts           증분·대사·실시간 생성 스케줄
src/reprocessing/service.ts          범위 분할·수동 작업 처리
src/admin/auth.ts                    운영 화면 세션 인증
src/admin/routes.ts                  운영 API와 HTML 화면 제공
src/admin/public/index.html          수동 재수집 UI
src/admin/public/app.js              운영 UI 동작
db/migrations/001_schema.sql         원본·정규화·운영 스키마
db/migrations/002_views.sql          KPI·운영 분석 뷰
grafana/provisioning/datasources.yml PostgreSQL 데이터 소스
grafana/provisioning/dashboards.yml  대시보드 로더
grafana/dashboards/*.json            통합·매출·생산·할인·운영 화면
tests/**/*.test.ts                   단위·통합 테스트
tests/smoke.sh                       Docker 전체 흐름 검증
README.md                            실행·시연 안내
docs/requirements.md                 요구사항 정의서
docs/data-integration.md             연동·복구·실 API 전환 설계
docs/operations.md                   배포·운영·수동 재수집 매뉴얼
docs/non-developer-guide.md          비개발자용 직접 API 연동 설명
docs/storage-reporting-strategy.md   저장·정기보고 비교와 권고
docs/project-timeline-and-tco.md     1~2개월 일정·예산·운영비 추정
THIRD_PARTY_NOTICES.md               오픈소스 라이선스 고지
```

### Task 1: 실행 기반과 데이터 스키마

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `src/config.ts`
- Create: `src/db/pool.ts`, `src/db/migrate.ts`, `db/migrations/001_schema.sql`
- Test: `tests/config.test.ts`, `tests/db/migrations.test.ts`

**Interfaces:**
- Produces: `loadConfig(env): AppConfig`, `createPool(config): Pool`, `runMigrations(pool): Promise<void>`
- Produces DB tables: `raw_records`, `stores`, `products`, `sales`, `production`, `discounts`, `sync_checkpoints`, `ingestion_runs`, `ingestion_failures`, `quarantined_records`, `reprocessing_jobs`, `reconciliation_results`, `audit_logs`

- [ ] **Step 1: 설정 실패 테스트 작성**

```ts
it('requires database and admin secrets', () => {
  expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  expect(() => loadConfig({ DATABASE_URL: 'postgres://x' })).toThrow(/ADMIN_PASSWORD_HASH/);
});
```

- [ ] **Step 2: 테스트 실패 확인**

Run: `npm test -- tests/config.test.ts`
Expected: FAIL because `src/config.ts` does not exist.

- [ ] **Step 3: Zod 기반 설정과 프로젝트 기반 구현**

`AppConfig`에 `databaseUrl`, `port`, `mockSeed`, `generationIntervalMs`, `overlapMinutes`, `adminPasswordHash`를 정의한다. 기본값은 각각 3000, `pos-scm-demo`, 10000, 10으로 둔다. `package.json`에는 `dev`, `build`, `start`, `test`, `test:integration`, `db:migrate` 명령을 정의한다.

- [ ] **Step 4: 마이그레이션 통합 테스트 작성**

```ts
it('creates idempotent source keys and operational tables', async () => {
  await runMigrations(pool);
  await runMigrations(pool);
  const result = await pool.query(`select to_regclass('public.reprocessing_jobs') as name`);
  expect(result.rows[0].name).toBe('reprocessing_jobs');
});
```

`sales`, `production`, `discounts`에는 `UNIQUE(source_system, source_record_id)`를, 체크포인트에는 `PRIMARY KEY(source_system, data_type)`을 검증한다.
`audit_logs`에는 작업자, 작업명, 대상 기간·지점, 요청 IP, 결과와 생성 시각을 저장한다.

- [ ] **Step 5: SQL 실행기와 스키마 구현 후 검증**

Run: `npm test -- tests/config.test.ts tests/db/migrations.test.ts`
Expected: PASS; integration test skips only when `TEST_DATABASE_URL` is absent.

- [ ] **Step 6: 커밋**

```bash
git add package.json tsconfig.json vitest.config.ts .env.example src/config.ts src/db db/migrations/001_schema.sql tests
git commit -m "feat: establish application and database foundation"
```

### Task 2: 결정적 샘플 데이터와 Mock API

**Files:**
- Create: `src/domain/types.ts`, `src/mock/catalog.ts`, `src/mock/generator.ts`, `src/mock/store.ts`, `src/mock/routes.ts`, `src/server.ts`
- Test: `tests/mock/generator.test.ts`, `tests/mock/routes.test.ts`

**Interfaces:**
- Produces: `SourceDataType = 'sales' | 'production' | 'discounts'`
- Produces: `SourceRecord<T> { id, storeId, createdAt, updatedAt, status, payload }`
- Produces: `SourcePage<T> { items, nextCursor: string | null }`
- Produces: `generateInitialData(seed, now, days): GeneratedData`, `generateTick(seed, now, sequence): GeneratedData`
- Produces routes accepting `updatedFrom`, `updatedTo`, `storeId`, `cursor`, `limit`

- [ ] **Step 1: 생성 규칙 테스트 작성**

```ts
it('generates reproducible linked records', () => {
  const a = generateInitialData('fixed', new Date('2026-09-01T00:00:00Z'), 2);
  const b = generateInitialData('fixed', new Date('2026-09-01T00:00:00Z'), 2);
  expect(a).toEqual(b);
  expect(a.sales.length).toBeGreaterThan(0);
  expect(a.discounts.every(d => a.sales.some(s => s.id === d.payload.saleId))).toBe(true);
});
```

- [ ] **Step 2: 실패 확인**

Run: `npm test -- tests/mock/generator.test.ts`
Expected: FAIL because generator is missing.

- [ ] **Step 3: 카탈로그와 생성기 구현**

5개 지점, 4개 카테고리, 20개 상품을 고정한다. 날짜·시간·지점 가중치로 매출을 만들고, 생산 계획·실적·폐기량과 일부 주문 할인 연결을 생성한다. 금액은 정수 원 단위로 유지한다.
취소·부분 환불·음수 조정 거래를 결정적으로 생성하고 순매출에서 중복 차감되지 않게 원거래 관계를 둔다.

- [ ] **Step 4: 커서·필터 API 테스트 작성**

```ts
it('paginates in updatedAt/id order without gaps', async () => {
  const first = await app.inject({ url: '/api/pos/sales?limit=2' });
  const p1 = first.json();
  const second = await app.inject({ url: `/api/pos/sales?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}` });
  expect(second.json().items[0].id).not.toBe(p1.items[1].id);
});
```

- [ ] **Step 5: 메모리 원천 저장소와 Fastify 라우트 구현**

정렬 키는 `(updatedAt, id)`로 고정하고 커서는 두 값을 base64url JSON으로 인코딩한다. 범위 경계는 `updatedFrom <= updatedAt <= updatedTo`로 정의한다. 테스트용 `MOCK_ERROR_RATE`와 `MOCK_LATENCY_MS`를 적용한다.

- [ ] **Step 6: 검증 및 커밋**

Run: `npm test -- tests/mock`
Expected: PASS.

```bash
git add src/domain src/mock src/server.ts tests/mock
git commit -m "feat: add deterministic POS SCM mock APIs"
```

### Task 3: 멱등 저장과 증분 수집

**Files:**
- Create: `src/db/repositories.ts`, `src/adapters/source.ts`, `src/adapters/mock-http-source.ts`, `src/ingestion/retry.ts`, `src/ingestion/service.ts`
- Test: `tests/ingestion/retry.test.ts`, `tests/ingestion/service.test.ts`

**Interfaces:**
- Produces: `SourceAdapter.fetchPage(type, query): Promise<SourcePage<unknown>>`
- Produces: `IngestionService.ingest({ type, from, to, storeId?, mode }): Promise<IngestionResult>`
- `IngestionResult = { received, inserted, updated, unchanged, quarantined, failed }`

- [ ] **Step 1: 오류 분류·백오프 테스트 작성**

```ts
expect(classifyFailure({ statusCode: 429 })).toBe('retryable');
expect(classifyFailure({ statusCode: 401 })).toBe('terminal');
expect(backoffMs(1, () => 0)).toBe(5000);
expect(backoffMs(2, () => 0)).toBe(15000);
```

- [ ] **Step 2: 실패 확인 후 최소 재시도 정책 구현**

Run: `npm test -- tests/ingestion/retry.test.ts`
Expected: FAIL then PASS after implementing delays 5s, 15s, 45s plus bounded jitter.

- [ ] **Step 3: 중복·체크포인트 원자성 테스트 작성**

가짜 어댑터가 같은 페이지를 두 번 반환하게 한다. 첫 수집은 `inserted=2`, 두 번째는 `unchanged=2`이고 업무 테이블 행 수는 2인지 검증한다. 두 번째 페이지 저장을 강제로 실패시키고 체크포인트가 첫 페이지 이후 값에 머무는지 검증한다.

- [ ] **Step 4: Repository와 IngestionService 구현**

페이지마다 한 트랜잭션에서 원본 JSON·해시를 저장하고 Zod로 타입별 payload를 검증한 뒤 업무 테이블에 UPSERT한다. 필드 오류는 `quarantined_records`, 호출 오류는 `ingestion_failures`에 저장한다. 커밋 직전에 체크포인트를 갱신한다.

- [ ] **Step 5: 중첩 범위 테스트와 구현**

체크포인트가 `2026-09-01T01:00:00Z`이고 중첩이 10분일 때 다음 자동 수집 시작이 `00:50:00Z`인지 검증한다. 수동 모드는 전달받은 시작 시각을 변경하지 않는다.

- [ ] **Step 6: 전체 검증 및 커밋**

Run: `npm test -- tests/ingestion`
Expected: PASS with retry, idempotency, quarantine, rollback, overlap cases.

```bash
git add src/db/repositories.ts src/adapters src/ingestion tests/ingestion
git commit -m "feat: add resilient incremental ingestion"
```

### Task 4: 스케줄링과 자동 대사 복구

**Files:**
- Create: `src/ingestion/scheduler.ts`, `src/ingestion/reconciliation.ts`
- Modify: `src/server.ts`
- Test: `tests/ingestion/scheduler.test.ts`, `tests/ingestion/reconciliation.test.ts`

**Interfaces:**
- Produces: `startSchedulers(deps): () => Promise<void>` stop function
- Produces: `ReconciliationService.reconcile({ type, from, to }): Promise<ReconciliationResult>`

- [ ] **Step 1: 가짜 타이머 스케줄 테스트 작성**

10초마다 데이터 생성·증분 수집, 매시간 최근 24시간 재수집, 매일 최근 7일 대사가 각각 한 번 실행되는지 Vitest fake timers로 검증한다. 종료 함수 이후 실행되지 않는지도 검증한다.

- [ ] **Step 2: 실패 확인 후 스케줄러 구현**

Run: `npm test -- tests/ingestion/scheduler.test.ts`
Expected: FAIL then PASS; overlapping executions are skipped with a structured warning.

- [ ] **Step 3: 누락 탐지 테스트 작성**

Mock 원천에 100건, DB에 99건을 둔 뒤 `reconcile`이 `matched=false`, `missing=1`을 기록하고 자동 `reprocessing_jobs` 한 건을 만드는지 검증한다.

- [ ] **Step 4: 원본 ID·해시 기반 대사 구현**

공급사 합계 포트가 없을 때 페이지를 순회해 ID·해시를 비교한다. 차이가 없으면 결과만 기록하고, 차이가 있으면 해당 유형·기간의 `AUTO_RECONCILIATION` 작업을 중복 없이 생성한다.

- [ ] **Step 5: 검증 및 커밋**

Run: `npm test -- tests/ingestion`
Expected: PASS including deliberate omission recovery job creation.

```bash
git add src/ingestion src/server.ts tests/ingestion
git commit -m "feat: schedule ingestion and reconciliation"
```

### Task 5: 수동 재수집 API와 관리 화면

**Files:**
- Create: `src/reprocessing/service.ts`, `src/admin/auth.ts`, `src/admin/routes.ts`
- Create: `src/admin/public/index.html`, `src/admin/public/app.js`, `src/admin/public/styles.css`
- Modify: `src/server.ts`
- Test: `tests/reprocessing/service.test.ts`, `tests/admin/routes.test.ts`

**Interfaces:**
- Produces: `ReprocessingService.createJobs(request, actor): Promise<Job[]>`, `runNext(): Promise<void>`, `cancel(jobId, actor): Promise<void>`
- Produces endpoints: `POST /admin/login`, `POST /admin/api/reprocessing`, `GET /admin/api/reprocessing`, `GET /admin/api/reprocessing/:id`, `POST /admin/api/reprocessing/:id/cancel`, `POST /admin/api/reprocessing/:id/retry`

- [ ] **Step 1: 범위 분할·중복 잠금 테스트 작성**

```ts
it('splits a 70-day request into 31-day-or-smaller jobs', async () => {
  const jobs = await service.createJobs(request('2026-06-01', '2026-08-10'), 'admin');
  expect(jobs).toHaveLength(3);
  expect(jobs.every(j => differenceInDays(j.to, j.from) <= 31)).toBe(true);
});
```

동일 유형·지점·겹치는 기간의 `PENDING` 또는 `RUNNING` 작업은 409 오류인지 검증한다.

- [ ] **Step 2: 실패 확인 후 작업 서비스 구현**

작업 상태는 `PENDING/RUNNING/SUCCEEDED/PARTIAL/FAILED/CANCEL_REQUESTED/CANCELLED`로 제한한다. 페이지마다 카운터를 갱신하고 취소는 페이지 트랜잭션 이후 반영한다.

- [ ] **Step 3: 인증·권한 API 테스트 작성**

미인증 요청 401, 잘못된 로그인 401, 정상 세션으로 생성 202, 유효하지 않은 날짜와 미래 종료일 400을 검증한다. 세션 쿠키는 `HttpOnly`, `SameSite=Strict`를 검증한다.

- [ ] **Step 4: 운영 API와 화면 구현**

화면은 데이터 종류, 기간, 지점 입력과 확인 대화상자, 작업 표, 상태·진행률·신규·갱신·중복·격리·실패 수, 상세 오류, 취소·재시도 버튼을 제공한다. 사용자 입력은 DOM `textContent`로 출력하고 HTML로 삽입하지 않는다.
작업 생성·취소·재시도는 세션 사용자, 요청 IP, 대상 기간·지점과 결과를 `audit_logs`에 기록한다.

- [ ] **Step 5: 검증 및 커밋**

Run: `npm test -- tests/reprocessing tests/admin`
Expected: PASS.

```bash
git add src/reprocessing src/admin src/server.ts tests/reprocessing tests/admin
git commit -m "feat: add secure manual reprocessing console"
```

### Task 6: 분석 뷰와 Grafana 대시보드

**Files:**
- Create: `db/migrations/002_views.sql`
- Create: `grafana/provisioning/datasources.yml`, `grafana/provisioning/dashboards.yml`
- Create: `grafana/dashboards/overview.json`, `sales.json`, `production.json`, `discounts.json`, `operations.json`
- Test: `tests/db/views.test.ts`, `tests/grafana/dashboards.test.ts`

**Interfaces:**
- Produces SQL views: `v_sales_daily`, `v_production_daily`, `v_discounts_daily`, `v_overview_daily`, `v_ingestion_health`
- Produces Grafana variables: `$store`, `$category`; time range uses `$__timeFilter`

- [ ] **Step 1: KPI SQL 테스트 작성**

고정 fixture로 총매출 100000, 할인 10000, 순매출 90000, 거래수 2, 객단가 45000, 생산 달성률 90%, 폐기율 5%, 할인율 10%가 나오는지 검증한다. 취소 거래는 제외한다.

- [ ] **Step 2: 실패 확인 후 분석 뷰 구현**

Run: `npm test -- tests/db/views.test.ts`
Expected: FAIL then PASS with exact fixture values.

- [ ] **Step 3: 대시보드 정적 검증 테스트 작성**

각 JSON이 파싱되고 UID가 고유하며 `refresh: "10s"`, 기간·지점·카테고리 필터, 예상 패널 제목을 포함하는지 검증한다. SQL 문자열이 데이터 변경문을 포함하지 않는지 확인한다.

- [ ] **Step 4: 프로비저닝과 5개 대시보드 구현**

통합·매출·생산·할인 대시보드는 설계 KPI를, 운영 대시보드는 마지막 호출·데이터 시각, 지연, 연속 실패, 미해결 실패·격리·대사·수동 작업 상태를 표시한다. 한국어 제목과 단위(원, 건, %)를 사용한다.
Grafana 기본 타임존과 일별 SQL 경계를 `Asia/Seoul`로 설정하고 원화 세 자리 구분과 일관된 상태 색상을 적용한다.

- [ ] **Step 5: 검증 및 커밋**

Run: `npm test -- tests/db/views.test.ts tests/grafana/dashboards.test.ts`
Expected: PASS.

```bash
git add db/migrations/002_views.sql grafana tests/db/views.test.ts tests/grafana
git commit -m "feat: provision business and operations dashboards"
```

### Task 7: Docker 배포와 전체 스모크 테스트

**Files:**
- Create: `Dockerfile`, `docker-compose.yml`, `tests/smoke.sh`, `scripts/backup.sh`, `scripts/restore.sh`
- Modify: `src/server.ts`, `.env.example`, `package.json`

**Interfaces:**
- Exposes: app `http://localhost:3000`, admin `http://localhost:3000/admin`, Grafana `http://localhost:3001`
- Health checks: app `/health`, PostgreSQL `pg_isready`, Grafana `/api/health`

- [ ] **Step 1: 실패하는 스모크 테스트 작성**

`tests/smoke.sh`는 Compose 기동 후 세 health endpoint, 최근 90일 데이터 존재, 20초 후 매출 건수 증가, 중복 재수집 후 고유키 중복 0, Grafana 데이터 소스·5개 대시보드 API 노출을 검사한다.

- [ ] **Step 2: 스모크 테스트 실패 확인**

Run: `bash tests/smoke.sh`
Expected: FAIL because Docker deployment files are absent.

- [ ] **Step 3: 최소 권한 Docker 구성 구현**

앱은 비-root 사용자로 실행한다. PostgreSQL에는 app 쓰기 사용자와 `grafanareader`를 분리하고 분석 뷰에만 SELECT를 부여한다. Compose health dependency로 준비 순서를 보장하고 named volume을 사용한다. 비밀은 `.env`에서 주입한다.
백업은 `pg_dump` 사용자 지정 형식과 30일 보관을 지원한다. 복구는 대상 파일 확인과 명시적 확인 플래그 없이는 실행하지 않으며 임시 DB 왕복 테스트로 검증한다.

- [ ] **Step 4: 전체 스모크 검증**

Run: `bash tests/smoke.sh`
Expected: PASS with all services healthy, data growth observed, zero duplicate keys, five dashboards found.

- [ ] **Step 5: 장애 복구 스모크 추가·검증**

앱을 중지한 동안 Mock 원천 시간을 전진시키고 재기동한 뒤 누락 범위가 자동 보충되는지, 관리 API로 지정 기간 재수집이 성공하는지 검사한다.

Run: `bash tests/smoke.sh`
Expected: PASS including restart and manual reprocessing cases.

- [ ] **Step 6: 커밋**

```bash
git add Dockerfile docker-compose.yml tests/smoke.sh src/server.ts .env.example package.json
git commit -m "feat: package complete MVP with Docker Compose"
```

### Task 8: 납품 문서와 최종 검증

**Files:**
- Create: `README.md`, `docs/requirements.md`, `docs/data-integration.md`, `docs/operations.md`, `docs/non-developer-guide.md`, `docs/storage-reporting-strategy.md`, `docs/project-timeline-and-tco.md`, `THIRD_PARTY_NOTICES.md`
- Modify: `.gitignore`

**Interfaces:**
- Documents exact commands: startup, first login, dashboard access, backup, restore, manual reprocessing, real API adapter replacement

- [ ] **Step 1: 요구사항 추적표 작성**

`docs/requirements.md`에서 설계 성공 기준 각각을 구현 파일과 검증 명령에 연결한다. 포함 범위와 제외 범위, 업종 일반화 가정을 명시한다.

- [ ] **Step 2: 연동·복구 문서 작성**

`docs/data-integration.md`에 공급사 확인 질문, 인증정보 주입, 필드 매핑 표, 커서·중첩·UPSERT·체크포인트·격리·대사 흐름과 실제 어댑터 교체 절차를 기록한다.

- [ ] **Step 3: 운영 매뉴얼 작성**

`docs/operations.md`에 기동·중지, 상태 확인, 로그 확인, 수동 재수집, 실패 재시도, 백업·복구, 관리자 비밀번호 변경, Grafana 계정 관리와 장애별 대응표를 작성한다.

- [ ] **Step 4: 비즈니스 의사결정 문서 작성**

`docs/non-developer-guide.md`에는 Google Drive 수기 방식과 직접 API 방식의 차이, 자동 복구와 중복 방지를 설명한다. `docs/storage-reporting-strategy.md`에는 PostgreSQL 권고, 확장 조건, Grafana OSS 정기 PDF 제약과 HTML 이메일·캡처·상용 기능 대안을 비교한다. `docs/project-timeline-and-tco.md`에는 4주 Mock MVP와 2~4주 실연동·안정화, 500만~1,000만원 예산 전제, 인프라 월 비용 범위와 변동 요인을 명시한다. `THIRD_PARTY_NOTICES.md`에는 직접 의존성 라이선스를 기록한다.

- [ ] **Step 5: README 작성**

비개발자가 Docker 설치 후 `.env.example` 복사, 비밀번호 해시 생성, `docker compose up -d`, URL 접속과 샘플 시연을 순서대로 따라 할 수 있게 한다.

- [ ] **Step 6: 전체 검증 실행**

Run: `npm test`
Expected: all unit and static tests PASS.

Run: `npm run build`
Expected: TypeScript build exits 0 with no diagnostics.

Run: `bash tests/smoke.sh`
Expected: all service, ingestion, recovery, reprocessing and Grafana checks PASS.

Run: `git diff --check`
Expected: no whitespace errors.

- [ ] **Step 7: 최종 커밋**

```bash
git add README.md docs THIRD_PARTY_NOTICES.md .gitignore
git commit -m "docs: add deployment and operations handoff"
```
