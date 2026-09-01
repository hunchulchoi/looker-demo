# 실 API 연동·필드 매핑·복구 가이드

## 1. 공급사에 먼저 확인할 질문

1. 레코드별 영구적 고유 ID가 있고 지점간 충돌하지 않는가?
2. `updatedAt`을 기준으로 범위 조회할 수 있고, 경계값 포함 여부와 정렬순서가 명시되어 있는가?
3. cursor/page token은 언제 만료되며, 페이지 순회 중 원천 변경 시 누락·중복 규칙은 무엇인가?
4. 최대 page size, 호출량, 429의 `Retry-After`, 타임아웃, 계획 점검 정책은?
5. OAuth2, API key, HMAC, mTLS 중 어떤 인증을 쓰며 token 만료·교체 절차는?
6. 취소·부분 환불·삭제·폐기·할인 철회를 상태, 별도 조정 레코드 중 무엇으로 표현하는가?
7. 과거 전체 재조회와 장애 기간 사후 조회가 가능하며 보존 기간은?
8. 지점·상품 기준정보의 고유 키, 비활성/병합, 타임존은?
9. 건수·금액 합계 API, webhook, 수정 이력, 스키마 버전 공지/SLA가 있는가?
10. 금액의 통화·세금·반올림 규칙과 수량 단위가 무엇인가?

고유 ID나 수정일 조회가 없으면 날짜 단위 전체 재수집 + 안정적 복합키 + 정규화 레코드 해시 비교로 대체한다. 이 대체안은 호출량과 DB 비용을 높이므로 공급사 확인 후 일정·예산을 재산정해야 한다.

## 2. 인증정보 주입

- 토큰·API key·client secret은 소스, Dockerfile, Grafana JSON, 로그에 쓰지 않는다.
- 로컬은 Git에서 제외된 `.env`, 운영은 호스팅 플랫폼 secret store/Docker secret을 사용한다.
- 예: `VENDOR_API_BASE_URL`, `VENDOR_CLIENT_ID`, `VENDOR_CLIENT_SECRET`, `VENDOR_TIMEOUT_MS`, `VENDOR_PAGE_SIZE`.
- 애플리케이션 시작 시 필수 값과 범위를 Zod로 검증하고, 오류에는 변수 이름만 포함한다.
- 키 교체 시 새 secret 배포 → 앱 재생성 → health/신규 수집 확인 → 이전 키 폐기 순서를 따른다.

## 3. 표준 응답 계약

`src/adapters/source.ts`의 `SourceAdapter.fetchPage(type, query)`는 아래 형태를 반환한다.

```json
{
  "items": [
    {
      "id": "vendor-stable-id",
      "storeId": "STORE-001",
      "createdAt": "2026-09-01T00:00:00.000Z",
      "updatedAt": "2026-09-01T00:05:00.000Z",
      "status": "completed",
      "payload": {}
    }
  ],
  "nextCursor": null
}
```

`query` 필드는 `from`, `to`, 선택 `storeId`, `cursor`, `limit`이다. 어댑터가 공급사 필드명, 인증, paging, 단위를 이 표준으로 변환하고, 수집 서비스는 공급사를 몰라야 한다.

## 4. 필드 매핑 표

### 4.1 공통 메타데이터

| 표준 필드 | 타입/규칙 | 공급사 예시 | DB 반영 | 필수 |
| --- | --- | --- | --- | --- |
| `id` | 공백 제외 1자 이상, 영구 고유 | `transaction_id` | `source_record_id` unique key | 예 |
| `storeId` | 승인된 지점 키 | `branch_code` | `store_id` | 예 |
| `createdAt` | 초 단위 이상이며 `Z` 또는 `±HH:mm` offset을 명시한 ISO-8601 | `created_at` | `source_created_at` | 예 |
| `updatedAt` | 초 단위 이상이며 `Z` 또는 `±HH:mm` offset을 명시한 ISO-8601, 증분 기준 | `modified_at` | `source_updated_at`, checkpoint | 예 |
| `status` | 상태 매핑표의 표준값 | `state` | 업무 테이블 `status` | 예 |
| 원본 응답 | 개인/비밀 필드 최소화 | 전체 object | `raw_records.payload`, SHA-256 | 조정 |

### 4.2 매출 `payload`

| 표준 필드 | 타입/의미 | 예시 공급사 필드 | 정규화 대상 |
| --- | --- | --- | --- |
| `orderNumber` | 공백 제외 1자 이상 | `receipt_no` | payload |
| `items[].productId` | 상품 키 | `lines[].sku` | 현 구현은 첫 항목을 `sales.product_id`로 사용; 다중 항목 실연동 시 sale_items 분리 검토 |
| `items[].quantity` | 정수 수량 | `lines[].qty` | `quantity` 합계 |
| `items[].unitPrice` | 정수 KRW | `unit_price` | payload |
| `items[].amount` | 정수 KRW | `line_amount` | payload |
| `grossAmount` | 할인 전 총액 | `gross_total` | `gross_amount` |
| `discountAmount` | 할인액 | `discount_total` | `discount_amount` |
| `netAmount` | 환불/조정 포함 순액 | `net_total` | `net_amount` |
| `originalSaleId` | 원거래 ID | `original_transaction_id` | `original_sale_source_record_id` |
| `adjustmentKind` | `cancellation`/`partial_refund`/`negative_adjustment` | 공급사 코드 매핑 | payload/분석 제외 규칙 |

### 4.3 생산 `payload`

| 표준 필드 | 타입/의미 | 예시 공급사 필드 | DB |
| --- | --- | --- | --- |
| `productId` | 상품 키 | `sku` | `product_id` |
| `plannedQuantity` | 계획 정수 수량 | `plan_qty` | `planned_quantity` |
| `actualQuantity` | 실적 정수 수량 | `actual_qty` | `produced_quantity` |
| `wasteQuantity` | 폐기 정수 수량 | `waste_qty` | `waste_quantity` |
| 확장 `defectiveQuantity` | 불량 수량 | `defect_qty` | 현 표준 payload 스키마 확장 후 `defective_quantity` |
| 확장 `unitCost`, `wasteReason` | 원가, 폐기 사유 | 공급사 필드 | 분석 뷰가 payload에서 선택 사용 |

### 4.4 할인 `payload`

| 표준 필드 | 타입/의미 | 예시 공급사 필드 | DB |
| --- | --- | --- | --- |
| `saleId` | 연결 매출 ID | `transaction_id` | `sale_source_record_id` |
| `type` | `fixed`/`percentage`/`promotion` | `discount_type` | `discount_type` |
| `amount` | 정수 KRW | `discount_amount` | `discount_amount` |
| 확장 `productId`, `rate` | 상품 단위, 승인된 율 | 공급사 필드 | 현 스키마·repository 확장 필요 |

매핑은 예시이며 공급사 스키마를 확인해 발주자가 승인한 표로 버전 관리한다. 필드를 임의로 추정해 생산에 반영하지 않는다.

시각 문자열의 허용 형식은 `YYYY-MM-DDTHH:mm:ss(.fraction)?Z` 또는 `YYYY-MM-DDTHH:mm:ss(.fraction)?±HH:mm`이다. 예를 들어 `2026-09-01T09:00:00Z`와 `2026-09-01T18:00:00+09:00`은 허용하고, timezone이 모호한 `2026-09-01T09:00:00`과 날짜만 있는 `2026-09-01`은 거부한다. 런타임 검증기는 이 계약과 동일하게 `id`, `orderNumber`, `createdAt`, `updatedAt`을 필수 검증하며 위반 레코드는 업무 테이블에 넣지 않고 격리한다.

## 5. 수집·복구 흐름

1. 증분 조회는 마지막 성공 `updatedAt`보다 기본 10분 앞에서 시작한다.
2. 어댑터가 cursor를 따라 페이지를 받고, 공통/`payload` Zod 검증을 한다.
3. 페이지 트랜잭션에서 원본·해시 저장, 정규화 UPSERT, 불량 레코드 격리, 체크포인트 갱신을 한다.
4. DB 커밋이 실패하면 체크포인트도 롤백되어 다음 실행에서 같은 페이지를 안전하게 반복한다.
5. 429/5xx/네트워크·타임아웃은 5/15/45초 기반 jitter 재시도, 400/401/403/스키마 문제는 운영 오류로 기록한다. 공급사 `error.message` 원문은 저장하거나 로그하지 않고, 앱이 분류한 고정 요약(`Source request failed (HTTP 503)` 등)과 안전한 허용 목록 code만 `ingestion_runs`, `ingestion_failures`, Grafana view, 구조화 로그에 남긴다.
6. 매시간 최근 24시간을 중첩 재수집하고, 매일 최근 7일 원천 ID·해시를 DB와 대사한다.
7. 대사 불일치는 `AUTO_RECONCILIATION` 재수집 작업을 중복 없이 만든다.

### 보호 원본의 접근·보존 경계

`raw_records/quarantined_records`에는 재처리와 스키마 원인 분석을 위해 원천 payload가 의도적으로 저장되며, 고객 원문이나 공급사 응답의 민감 필드가 포함될 수 있다. 따라서 “원문 미저장”을 보장하지 않는다. 이 두 테이블은 앱 쓰기 계정과 승인된 PostgreSQL DBA만 접근하고, `grafanareader`는 base table 권한이 철회되어 sanitized `v_quarantined_records_dashboard`만 조회한다. 관리자 API도 `safePayloadForType`이 허용한 수치·상태 요약만 반환한다.

현재 MVP는 보호 원본을 자동 삭제하지 않는다. 실데이터 전환 전 발주자가 자료형별 보존일, 법적 보존, hold, 삭제 승인자와 backup 만료일을 정해야 하며, DB 원본과 별도 저장소 backup에 같은 정책을 적용한다. 운영자는 임의 SQL로 원본을 지우지 않고 승인된 보존 작업의 대상 건수·기간을 먼저 검토하고 복구 가능한 backup을 확인한 뒤 실행한다. 반면 `ingestion_runs`, `ingestion_failures`, 제한된 Grafana/관리자 뷰와 구조화 로그에는 공급사 오류 원문·인증정보를 저장하지 않고 고정 분류만 남긴다.

## 6. Mock → 실 API 어댑터 교체 절차

현재 실행 경로는 Mock 전용이며 `SOURCE_MODE` 같은 런타임 전환 플래그는 구현되어 있지 않다. 실 API 전환은 아래의 명시적인 코드 변경·릴리스 절차다. 검증 없이 환경변수 하나로 운영 원천이 바뀐다고 가정하면 안 된다.

1. 작업 브랜치를 만들고 기존 어댑터 골격을 복사한다.

   ```bash
   git switch -c integration/vendor-api
   cp src/adapters/mock-http-source.ts src/adapters/vendor-source.ts
   ```

2. 승인된 매핑 fixture와 민감값을 제거한 샌드박스 응답을 `tests/fixtures/vendor/`에 만들고, `tests/ingestion/vendor-source.test.ts`를 먼저 추가한다. `src/adapters/vendor-source.ts`가 `SourceAdapter`를 구현하도록 인증·URL·cursor·rate limit·필드 변환을 이 파일에 격리한다. 각 자료형의 paging, 경계 시각, 취소/수정, 429, 타임아웃, schema drift, 잘못된 레코드를 검증한다.

   ```bash
   npm test -- tests/ingestion/vendor-source.test.ts
   ```

3. `src/config.ts`에 공급사 환경변수의 필수값·범위 검증을 추가하고 `src/server.ts` 조립을 vendor 어댑터로 바꾼다. ingestion/reprocessing/reconciliation의 `sourceSystem: 'mock'`도 공급사 고정 식별자로 함께 바꾼다. 인증정보는 반환 객체, 오류, 로그에 넣지 않는다.

   ```bash
   npm test -- tests/config.test.ts tests/ingestion/vendor-source.test.ts tests/ingestion/service.test.ts tests/reprocessing/service.test.ts
   npm run build
   git diff -- src/adapters/vendor-source.ts src/config.ts src/server.ts tests/fixtures/vendor tests/ingestion/vendor-source.test.ts
   ```

4. 스테이징 전용 환경을 만들고 secret store의 값을 `.env.staging`에 주입한다. 이 파일은 Git에 추가하지 않는다. 별도 Compose 프로젝트로 빌드하고 작은 기간·지점 1개를 수동 재수집해 공급사 건수·금액·ID 표본을 대사한다.

   ```bash
   cp .env.example .env.staging
   chmod 600 .env.staging
   docker compose --env-file .env.staging -p pos_scm_vendor_staging config --quiet
   docker compose --env-file .env.staging -p pos_scm_vendor_staging up -d --build --wait
   curl --fail http://localhost:3000/health
   curl --fail http://localhost:3001/api/health
   ```

   수동 재수집 요청은 [운영 매뉴얼](operations.md#3-수동-재수집)의 Docker/curl 절차를 그대로 사용한다. 이 단계에서 초기 적재, 증분, 재시도, 재수집, 대사 장애 훈련까지 통과해야 한다.

5. 첫 전환에서는 Mock DB에 vendor release를 연결하지 않는다. 승인된 release commit, 환경 파일, PostgreSQL, Grafana를 snapshot하고 앱·Grafana를 중지한 다음, snapshot dump를 **새 vendor 전용 DB**에 복구한다. vendor 환경 파일의 `POSTGRES_DB`는 이 새 DB만 가리켜야 한다.

   ```bash
   CUTOVER_ID="$(date -u +%Y%m%dT%H%M%SZ)"
   CUTOVER_SNAPSHOT="/srv/recovery/pos-scm-cutover-$CUTOVER_ID"
   PREVIOUS_RELEASE_COMMIT=REPLACE_WITH_CURRENT_DEPLOYED_COMMIT_SHA
   RELEASE_COMMIT="$(git rev-parse HEAD)"
   VENDOR_DATABASE="pos_scm_vendor_${CUTOVER_ID//[TZ]/_}"
   PRE_CUTOVER_ENV="$CUTOVER_SNAPSHOT/pre-cutover.env"
   VENDOR_ENV="$CUTOVER_SNAPSHOT/vendor.env"
   install -d -m 700 "$CUTOVER_SNAPSHOT"
   git rev-parse --verify "${PREVIOUS_RELEASE_COMMIT}^{commit}"
   install -m 600 .env "$PRE_CUTOVER_ENV"
   docker compose stop app grafana
   docker compose exec -T postgres sh -c \
     'psql -U postgres -d "$POSTGRES_DB" -Atc "select source_system, count(*) from raw_records group by source_system order by source_system"' \
     > "$CUTOVER_SNAPSHOT/pre-source-counts.tsv"
   docker compose exec -T postgres sh -c \
     'psql -U postgres -d "$POSTGRES_DB" -Atc "select count(*), min(occurred_at), max(occurred_at), sum(net_amount) from sales"' \
     > "$CUTOVER_SNAPSHOT/pre-kpi.tsv"
   PRE_CUTOVER_PG_BACKUP="$(BACKUP_DIR="$CUTOVER_SNAPSHOT" scripts/backup.sh)"
   PRE_CUTOVER_GRAFANA_BACKUP="$(GRAFANA_BACKUP_DIR="$CUTOVER_SNAPSHOT" scripts/grafana-backup.sh)"
   scripts/restore.sh --confirm "$PRE_CUTOVER_PG_BACKUP" "$VENDOR_DATABASE"
   install -m 600 "$PRE_CUTOVER_ENV" "$VENDOR_ENV"
   sed -i "s/^POSTGRES_DB=.*/POSTGRES_DB=$VENDOR_DATABASE/" "$VENDOR_ENV"
   grep -Fx "POSTGRES_DB=$VENDOR_DATABASE" "$VENDOR_ENV"
   ```

   secret manager의 vendor endpoint·인증정보를 `VENDOR_ENV`에 주입한 뒤 승인자가 검토한다. `PRE_CUTOVER_ENV`와 원래 Mock DB는 수정하지 않는다.

6. 승인된 전환 창구에서 vendor commit과 vendor 전용 환경 파일로만 기동한다. 작은 기간 재수집, 원천 건수·금액·ID 표본, source system별 건수, Grafana datasource를 확인한 뒤에만 route를 전환한다.

   ```bash
   git switch --detach "$RELEASE_COMMIT"
   docker compose --env-file "$VENDOR_ENV" config --quiet
   docker compose --env-file "$VENDOR_ENV" up -d --build --wait
   curl --fail http://localhost:3000/health
   curl --fail http://localhost:3001/api/health
   docker compose --env-file "$VENDOR_ENV" exec -T postgres psql \
     -U postgres -d "$VENDOR_DATABASE" \
     -c 'select source_system, count(*) from raw_records group by source_system order by source_system'
   ```

7. 검증 실패 시 vendor 앱·Grafana를 먼저 중지해 추가 write를 차단한다. 실패 기간 데이터는 vendor 전용 DB와 별도 forensic dump에 보존하고 Mock DB로 복사하지 않는다. pre-cutover dump를 또 다른 새 rollback DB에 복구하고, pre-cutover config에서 그 DB 이름만 바꾼 환경 파일로 직전 Mock release를 기동한다. 이것이 **원천 혼합 금지** 원칙이다.

   ```bash
   docker compose --env-file "$VENDOR_ENV" stop app grafana
   FAILED_VENDOR_BACKUP_DIR="$CUTOVER_SNAPSHOT/failed-vendor"
   FAILED_VENDOR_PG_BACKUP="$FAILED_VENDOR_BACKUP_DIR/vendor.dump"
   install -d -m 700 "$FAILED_VENDOR_BACKUP_DIR"
   docker compose --env-file "$VENDOR_ENV" exec -T postgres sh -c \
     'pg_dump --username postgres --dbname "$POSTGRES_DB" --format=custom --compress=6' \
     > "$FAILED_VENDOR_PG_BACKUP"
   test -s "$FAILED_VENDOR_PG_BACKUP"
   ROLLBACK_DATABASE="pos_scm_rollback_${CUTOVER_ID//[TZ]/_}"
   ROLLBACK_ENV="$CUTOVER_SNAPSHOT/rollback.env"
   scripts/restore.sh --confirm "$PRE_CUTOVER_PG_BACKUP" "$ROLLBACK_DATABASE"
   install -m 600 "$PRE_CUTOVER_ENV" "$ROLLBACK_ENV"
   sed -i "s/^POSTGRES_DB=.*/POSTGRES_DB=$ROLLBACK_DATABASE/" "$ROLLBACK_ENV"
   scripts/grafana-restore.sh --confirm "$PRE_CUTOVER_GRAFANA_BACKUP"
   git switch --detach "$PREVIOUS_RELEASE_COMMIT"
   docker compose --env-file "$ROLLBACK_ENV" up -d --build --wait
   curl --fail http://localhost:3000/health
   curl --fail http://localhost:3001/api/health
   docker compose --env-file "$ROLLBACK_ENV" exec -T postgres psql \
     -U postgres -d "$ROLLBACK_DATABASE" -Atc \
     'select source_system, count(*) from raw_records group by source_system order by source_system' \
     > "$CUTOVER_SNAPSHOT/rollback-source-counts.tsv"
   docker compose --env-file "$ROLLBACK_ENV" exec -T postgres psql \
     -U postgres -d "$ROLLBACK_DATABASE" -Atc \
     'select count(*), min(occurred_at), max(occurred_at), sum(net_amount) from sales' \
     > "$CUTOVER_SNAPSHOT/rollback-kpi.tsv"
   cmp "$CUTOVER_SNAPSHOT/pre-source-counts.tsv" "$CUTOVER_SNAPSHOT/rollback-source-counts.tsv"
   cmp "$CUTOVER_SNAPSHOT/pre-kpi.tsv" "$CUTOVER_SNAPSHOT/rollback-kpi.tsv"
   ```

   두 `cmp`가 모두 성공한 뒤에만 rollback route를 승인한다. 첫 전환의 source system 결과는 `mock`만 있어야 한다. 실패 vendor DB/dump는 접근 제한 상태로 보존정책 기간 동안 격리한다. 그 기간 데이터가 업무상 필요하면 공급사 ID·취소·중복 규칙을 대사한 별도 승인 migration으로만 새 vendor release에 반영하며, Mock rollback DB에는 병합하지 않는다.

## 7. 전환 승인 체크리스트

- [ ] 샌드박스/운영 endpoint, IP allowlist, 인증 교체 책임자 확정
- [ ] 매출·생산·할인 필드 매핑과 가정 승인
- [ ] 취소·환불·삭제·시간·금액 규칙 확정
- [ ] 최대 호출량·타임아웃·경계·cursor 테스트
- [ ] 원천 대 DB 건수·금액·ID/해시 대사 통과
- [ ] 인증 만료, 429/5xx, schema drift, 장애 기간 후 복구 훈련
- [ ] rollback 방안, 백업 시점, 전환 창구, 승인자 기록
