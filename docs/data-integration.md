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

`query` 필드는 `from`, `to`, 선택 `storeId`, `cursor`, `limit`이다. `cursor`는 **현재 한 번의 실행에서 다음 페이지를 순회하는 동안에만 메모리에 유지**하며 `sync_checkpoints`에 저장하지 않는다. 프로세스 재시작이나 실패 복구는 영속 cursor가 아니라 마지막 성공 `updatedAt` 시각과 10분 중첩 범위로 다시 조회한다. 어댑터가 공급사 필드명, 인증, paging, 단위를 이 표준으로 변환하고, 수집 서비스는 공급사를 몰라야 한다.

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
| `paymentMethod` | `card`/`cash`/`mobile`/`voucher` | 결제 수단 코드 | payload 및 결제 수단 분석 |
| `items[].productId` | 상품 키 | `lines[].sku` | 일반 매출 record는 정확히 한 항목만 허용하고 그 항목을 `sales.product_id`로 사용 |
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
| `unitCost` | 양의 정수 KRW 단가 | 공급사 원가 필드 | payload 및 추정 손실액 |
| `wasteReason` | 공백 제외 폐기 사유 | 공급사 폐기 코드 | payload 및 폐기 사유 분석 |

### 4.4 할인 `payload`

| 표준 필드 | 타입/의미 | 예시 공급사 필드 | DB |
| --- | --- | --- | --- |
| `saleId` | 연결 매출 ID | `transaction_id` | `sale_source_record_id` |
| `type` | `fixed`/`percentage`/`promotion` | `discount_type` | `discount_type` |
| `amount` | 정수 KRW | `discount_amount` | `discount_amount` |
| 확장 `productId`, `rate` | 상품 단위, 승인된 율 | 공급사 필드 | 현 스키마·repository 확장 필요 |

매핑은 예시이며 공급사 스키마를 확인해 발주자가 승인한 표로 버전 관리한다. 필드를 임의로 추정해 생산에 반영하지 않는다.

시각 문자열의 허용 형식은 `YYYY-MM-DDTHH:mm:ss(.fraction)?Z` 또는 `YYYY-MM-DDTHH:mm:ss(.fraction)?±HH:mm`이다. 예를 들어 `2026-09-01T09:00:00Z`와 `2026-09-01T18:00:00+09:00`은 허용하고, timezone이 모호한 `2026-09-01T09:00:00`과 날짜만 있는 `2026-09-01`은 거부한다. 런타임 검증기는 이 계약과 동일하게 `id`, `orderNumber`, `paymentMethod`, `createdAt`, `updatedAt`, 생산의 `unitCost`/`wasteReason`을 필수 검증하며 위반 레코드는 업무 테이블에 넣지 않고 격리한다.

각 일반 매출 source record는 정확히 한 상품 항목을 가져야 하며 취소·환불 조정 record만 0개를 허용한다. 여러 상품을 담은 공급사 주문을 그대로 넘기면 첫 상품에 조용히 귀속하지 않고 record 전체를 격리한다. 실 API 어댑터 acceptance는 다중 상품 주문을 안정적인 line별 source ID로 **한 항목 record 여러 개로 확장**하는 fixture를 포함해야 한다. 이 경우 현재 `transaction_count`는 주문 수가 아니라 수용된 line record 수가 되므로, 실제 전환 전 주문 단위 모델/뷰를 추가하거나 대시보드 명칭·KPI 승인서를 line 기준으로 바꾸지 않으면 cutover를 승인하지 않는다.

## 5. 수집·복구 흐름

1. 증분 조회는 마지막 성공 `updatedAt`보다 기본 10분 앞에서 시작한다.
2. 어댑터가 실행 중 메모리 cursor를 따라 페이지를 받고, 공통/`payload` Zod 검증을 한다. 재시작 시 cursor를 복원한다고 주장하지 않고 시간 체크포인트 중첩으로 첫 페이지부터 안전하게 반복한다.
3. 페이지 트랜잭션에서 원본·해시 저장, 정규화 UPSERT, 불량 레코드 격리, 체크포인트 갱신을 한다.
4. DB 커밋이 실패하면 체크포인트도 롤백되어 다음 실행에서 같은 페이지를 안전하게 반복한다.
5. 429/5xx/네트워크·타임아웃은 5/15/45초 기반 jitter 재시도, 400/401/403/스키마 문제는 운영 오류로 기록한다. 공급사 `error.message` 원문은 저장하거나 로그하지 않고, 앱이 분류한 고정 요약(`Source request failed (HTTP 503)` 등)과 안전한 허용 목록 code만 `ingestion_runs`, `ingestion_failures`, Grafana view, 구조화 로그에 남긴다.
6. 매시간 최근 24시간을 중첩 재수집하고, 매일 최근 7일 원천 ID·해시를 DB와 대사한다.
7. 대사 불일치는 `AUTO_RECONCILIATION` 재수집 작업을 중복 없이 만든다.

### 보호 원본의 접근·보존 경계

`raw_records/quarantined_records`에는 재처리와 스키마 원인 분석을 위해 원천 payload가 의도적으로 저장되며, 고객 원문이나 공급사 응답의 민감 필드가 포함될 수 있다. 따라서 “원문 미저장”을 보장하지 않는다. 이 두 테이블은 앱 쓰기 계정과 승인된 PostgreSQL DBA만 접근하고, `grafanareader`는 base table 권한이 철회되어 sanitized `v_quarantined_records_dashboard`만 조회한다. 관리자 API도 `safePayloadForType`이 허용한 수치·상태 요약만 반환한다.

현재 MVP는 보호 원본을 자동 삭제하지 않는다. 실데이터 전환 전 발주자가 자료형별 보존일, 법적 보존, hold, 삭제 승인자와 backup 만료일을 정해야 하며, DB 원본과 별도 저장소 backup에 같은 정책을 적용한다. 운영자는 임의 SQL로 원본을 지우지 않고 승인된 보존 작업의 대상 건수·기간을 먼저 검토하고 복구 가능한 backup을 확인한 뒤 실행한다. 반면 `ingestion_runs`, `ingestion_failures`, 제한된 Grafana/관리자 뷰와 구조화 로그에는 공급사 오류 원문·인증정보를 저장하지 않고 고정 분류만 남긴다.

## 6. Mock → 실 API 어댑터 교체 절차

현재 MVP는 Mock-only이고 `SOURCE_MODE`를 구현하지 않았으며 vendor acceptance를 실행할 수 없다. 현재 코드를 실 API release로 승인하거나 아래 명령을 단순 환경변수 설정으로 활성화해서는 안 된다. 먼저 2~3번의 **vendor release acceptance**를 코드와 테스트로 구현·승인해야 하며, 그 전에는 4~7번을 실행하지 않는다.

1. 작업 브랜치를 만들고 기존 어댑터 골격을 복사한다.

   ```bash
   git switch -c integration/vendor-api
   cp src/adapters/mock-http-source.ts src/adapters/vendor-source.ts
   ```

2. 승인된 매핑 fixture와 민감값을 제거한 샌드박스 응답을 `tests/fixtures/vendor/`에 만들고, `tests/ingestion/vendor-source.test.ts`를 먼저 추가한다. `src/adapters/vendor-source.ts`가 `SourceAdapter`를 구현하도록 인증·URL·cursor·rate limit·필드 변환을 이 파일에 격리한다. 각 자료형의 paging, 경계 시각, 취소/수정, 429, 타임아웃, schema drift, 잘못된 레코드를 검증한다. 매출 fixture에는 다중 상품 vendor 주문이 안정적인 line별 ID와 정확히 한 `items[]` 항목을 가진 여러 source record로 확장되는 사례를 반드시 포함하고, 첫 항목만 선택하는 구현은 acceptance에서 거부한다.

   동일 release에 `src/adapters/vendor-master-data.ts`와 `tests/ingestion/vendor-master-data.test.ts`를 추가한다. **vendor master-data adapter는 승인된 stores와 products 매핑을 적재**해야 한다. 공급사의 지점/상품 endpoint 또는 승인된 기준 파일에서 안정 ID, 표시명, timezone, category, active 상태를 `stores`/`products`로 매핑하고 매핑 버전·승인자를 남긴다. 중복/공백 ID, 알 수 없는 category, 비활성 처리, 재실행 UPSERT를 fixture로 검증한다. 승인된 master data 적재는 매출·생산·할인 초기 수집보다 먼저 완료되어야 한다.

   ```bash
   npm test -- tests/ingestion/vendor-source.test.ts tests/ingestion/vendor-master-data.test.ts
   ```

3. **vendor release acceptance 게이트를 구현한다.** `src/config.ts`에 필수 enum `SOURCE_MODE=vendor`를 추가하고, 이 vendor release는 값 누락·`mock`·알 수 없는 값이면 시작 전에 종료해야 한다. `docker-compose.yml`은 `SOURCE_MODE`를 앱 컨테이너에 전달해야 한다. `src/server.ts`는 vendor 어댑터만 조립하고 Mock generator/route를 등록하지 않으며 ingestion/reprocessing/reconciliation의 `sourceSystem`을 승인된 공급사 고정 식별자로 사용해야 한다. 현재 Mock release의 선택 분기를 재사용하는 것이 아니라 별도 vendor 배포 계약으로 검증한다.

   vendor mode에서는 `src/mock/catalog.ts`를 import하지 않고 `src/server.ts`의 `seedCatalogue`를 실행하지 않는다. `prepare` 단계는 승인된 vendor master-data loader만 실행하고 그가 완료된 뒤에만 vendor 이벤트 bootstrap을 시작해야 한다. 현재 `src/server.ts`는 항상 `prepare: () => seedCatalogue(pool)`을 호출하므로, 이 경계를 코드와 테스트로 바꾸기 전에는 vendor acceptance를 통과할 수 없다.

   `tests/config.test.ts`에는 누락/`mock`/알 수 없는 모드의 시작 거부와 `vendor` 허용을 추가한다. `tests/server.test.ts`는 vendor 모드에서 Mock route/generator가 없고 `seedCatalogue`가 호출되지 않으며, vendor master data 적재가 이벤트 bootstrap보다 먼저임을 검증해야 한다. 승인된 fixture를 쓰는 DB 통합 테스트는 알려진 Mock ID/이름 일치 건수 0, vendor 매출 1건 이상, 모든 vendor 매출의 승인된 활성 `stores`/`products` 참조를 검증해야 한다. 아래 명령이 모두 통과한 commit만 `RELEASE_COMMIT`으로 승인한다.

   ```bash
   npm test -- tests/config.test.ts tests/server.test.ts tests/ingestion/vendor-source.test.ts tests/ingestion/vendor-master-data.test.ts tests/ingestion/service.test.ts tests/reprocessing/service.test.ts
   npm run build
   git diff --check
   git diff -- src/adapters/vendor-source.ts src/adapters/vendor-master-data.ts src/config.ts src/server.ts docker-compose.yml tests/config.test.ts tests/server.test.ts tests/fixtures/vendor tests/ingestion/vendor-source.test.ts tests/ingestion/vendor-master-data.test.ts
   ```

   이 acceptance가 “vendor release는 vendor 모드가 선택되지 않으면 기동 불가”, “Mock 생성·route·catalogue seed 경로 없음”, “승인된 vendor master data가 이벤트보다 먼저 적재됨”을 함께 보증한다. 현 저장소의 Mock-only release는 이 조건을 충족하지 않으므로 vendor acceptance 또는 실전환에 사용하면 안 된다.

4. acceptance를 통과한 vendor commit으로 스테이징 전용 환경을 만든다. 별도 Compose project/volume의 빈 PostgreSQL만 사용하고 Mock dump를 복구하지 않는다. secret store의 값을 Git에서 제외된 `.env.staging`에 넣고 `SOURCE_MODE=vendor`를 명시한다.

   ```bash
   cp .env.example .env.staging
   chmod 600 .env.staging
   printf '\nSOURCE_MODE=vendor\n' >> .env.staging
   docker compose --env-file .env.staging -p pos_scm_vendor_staging config --quiet
   docker compose --env-file .env.staging -p pos_scm_vendor_staging up -d --build --wait
   curl --fail http://localhost:3000/health
   curl --fail http://localhost:3001/api/health
   docker compose --env-file .env.staging -p pos_scm_vendor_staging exec -T postgres \
     psql --username postgres --dbname pos_scm --tuples-only --no-align \
     --command "select count(*) from raw_records where source_system = 'mock'"
   ```

   마지막 결과는 반드시 `0`이어야 한다. 수동 재수집 요청은 [운영 매뉴얼](operations.md#3-수동-재수집)의 Docker/curl 절차를 사용한다. 초기 적재, 증분, 재시도, 재수집, 원천 건수·금액·ID 표본 대사와 장애 훈련을 통과해야 한다.

5. 전환 전 Mock 상태를 **rollback 전용**으로 동결한다. 앱·Grafana를 중지한 상태에서 source 건수, KPI, canonical raw key/hash를 저장하고 PostgreSQL/Grafana를 백업한다. 이 Mock dump는 vendor 검증 DB에 절대 복구하지 않고 rollback에만 쓴다.

   ```bash
   CUTOVER_ID="$(date -u +%Y%m%dT%H%M%SZ)"
   CUTOVER_SNAPSHOT="/srv/recovery/pos-scm-cutover-$CUTOVER_ID"
   PREVIOUS_RELEASE_COMMIT=REPLACE_WITH_CURRENT_DEPLOYED_COMMIT_SHA
   RELEASE_COMMIT=REPLACE_WITH_ACCEPTED_VENDOR_COMMIT_SHA
   VENDOR_SOURCE_SYSTEM=REPLACE_WITH_APPROVED_VENDOR_SOURCE_SYSTEM
   VENDOR_DATABASE="pos_scm_vendor_${CUTOVER_ID//[TZ]/_}"
   PRE_CUTOVER_ENV="$CUTOVER_SNAPSHOT/pre-cutover.env"
   VENDOR_ENV="$CUTOVER_SNAPSHOT/vendor.env"
   install -d -m 700 "$CUTOVER_SNAPSHOT"
   git rev-parse --verify "${PREVIOUS_RELEASE_COMMIT}^{commit}"
   git rev-parse --verify "${RELEASE_COMMIT}^{commit}"
   test "$VENDOR_SOURCE_SYSTEM" != REPLACE_WITH_APPROVED_VENDOR_SOURCE_SYSTEM
   test "$VENDOR_SOURCE_SYSTEM" != mock
   install -m 600 .env "$PRE_CUTOVER_ENV"
   docker compose stop app grafana
   docker compose exec -T postgres sh -c \
     'psql -U postgres -d "$POSTGRES_DB" -Atc "select source_system, count(*) from raw_records group by source_system order by source_system"' \
     > "$CUTOVER_SNAPSHOT/pre-source-counts.tsv"
   docker compose exec -T postgres sh -c \
     'psql -U postgres -d "$POSTGRES_DB" -Atc "select count(*), min(occurred_at), max(occurred_at), coalesce(sum(net_amount), 0) from sales"' \
     > "$CUTOVER_SNAPSHOT/pre-kpi.tsv"
   docker compose exec -T postgres sh -c \
     'psql -U postgres -d "$POSTGRES_DB" -Atc "select source_system, data_type, source_record_id, source_updated_at, payload_hash from raw_records order by source_system, data_type, source_record_id, source_updated_at, payload_hash"' \
     > "$CUTOVER_SNAPSHOT/pre-canonical.tsv"
   PRE_CUTOVER_PG_BACKUP="$(BACKUP_DIR="$CUTOVER_SNAPSHOT" scripts/backup.sh)"
   PRE_CUTOVER_GRAFANA_BACKUP="$(GRAFANA_BACKUP_DIR="$CUTOVER_SNAPSHOT" scripts/grafana-backup.sh)"
   test -s "$PRE_CUTOVER_PG_BACKUP"
   test -s "$PRE_CUTOVER_GRAFANA_BACKUP"
   install -m 600 "$PRE_CUTOVER_ENV" "$VENDOR_ENV"
   sed -i "s/^POSTGRES_DB=.*/POSTGRES_DB=$VENDOR_DATABASE/" "$VENDOR_ENV"
   sed -i '/^SOURCE_MODE=/d' "$VENDOR_ENV"
   printf '\nSOURCE_MODE=vendor\n' >> "$VENDOR_ENV"
   grep -Fx "POSTGRES_DB=$VENDOR_DATABASE" "$VENDOR_ENV"
   grep -Fx 'SOURCE_MODE=vendor' "$VENDOR_ENV"
   ```

   secret manager의 vendor endpoint·인증정보를 `VENDOR_ENV`에 주입한 뒤 승인자가 검토한다. `PRE_CUTOVER_ENV`, 원래 Mock DB와 `PRE_CUTOVER_PG_BACKUP`은 수정하지 않는다.

6. PostgreSQL 서비스만 실행된 상태에서 **새 빈 vendor DB**를 만들고 schema migration을 실행한다. Mock dump나 기존 업무 DB를 복제하지 않는다. migration 뒤, 앱을 시작하거나 traffic을 전환하기 전에 `source_system='mock'` 건수가 `0`임을 명령으로 증명한다. 앱 시작 뒤에는 raw 건수만 다시 보지 않고, 알려진 Mock catalogue ID/이름 일치 건수와 vendor 매출→승인 master data 참조를 traffic 전환 승인 전에 검증한다.

   ```bash
   docker compose up -d --wait postgres
   docker compose exec -T postgres createdb --username postgres --owner pos_scm "$VENDOR_DATABASE"
   git switch --detach "$RELEASE_COMMIT"
   docker compose --env-file "$VENDOR_ENV" config --quiet
   docker compose --env-file "$VENDOR_ENV" build app
   docker compose --env-file "$VENDOR_ENV" run --rm --no-deps --entrypoint node app dist/db/migrate.js
   mock_rows="$(docker compose exec -T postgres psql --username postgres --dbname "$VENDOR_DATABASE" --tuples-only --no-align --command "select count(*) from raw_records where source_system = 'mock'" | tr -d '[:space:]')"
   test "$mock_rows" = 0
   docker compose --env-file "$VENDOR_ENV" up -d --wait app
   curl --fail http://localhost:3000/health
   mock_rows="$(docker compose exec -T postgres psql --username postgres --dbname "$VENDOR_DATABASE" --tuples-only --no-align --command "select count(*) from raw_records where source_system = 'mock'" | tr -d '[:space:]')"
   test "$mock_rows" = 0
   mock_catalog_rows="$(
     docker compose --env-file "$VENDOR_ENV" exec -T postgres \
       psql --username postgres --dbname "$VENDOR_DATABASE" --tuples-only --no-align \
       --command "
         select
           (select count(*) from stores
              where id = any (array['store-gangnam','store-hongdae','store-jamsil','store-yeouido','store-seongsu'])
                 or name = any (array['강남점','홍대점','잠실점','여의도점','성수점']))
           +
           (select count(*) from products
              where id ~ '^(coffee|beverage|bakery|meal)-[1-5]$'
                 or name ~ '^(커피|음료|베이커리|식사) 상품 [1-5]$');
       " | tr -d '[:space:]'
   )"
   test "$mock_catalog_rows" = 0
   vendor_sales_rows="$(
     docker compose --env-file "$VENDOR_ENV" exec -T postgres \
       psql --username postgres --dbname "$VENDOR_DATABASE" --tuples-only --no-align \
       --set=vendor_source="$VENDOR_SOURCE_SYSTEM" \
       --command "select count(*) from sales where source_system = :'vendor_source'" \
       | tr -d '[:space:]'
   )"
   test "$vendor_sales_rows" -gt 0
   unmapped_vendor_sales="$(
     docker compose --env-file "$VENDOR_ENV" exec -T postgres \
       psql --username postgres --dbname "$VENDOR_DATABASE" --tuples-only --no-align \
       --set=vendor_source="$VENDOR_SOURCE_SYSTEM" \
       --command "
         select count(*)
         from sales sale
         left join stores store on store.id = sale.store_id and store.active
         left join products product on product.id = sale.product_id and product.active
         where sale.source_system = :'vendor_source'
           and (store.id is null or (sale.product_id is not null and product.id is null));
       " | tr -d '[:space:]'
   )"
   test "$unmapped_vendor_sales" = 0
   docker compose --env-file "$VENDOR_ENV" exec -T postgres psql \
     --username postgres --dbname "$VENDOR_DATABASE" \
     --command 'select source_system, count(*) from raw_records group by source_system order by source_system'
   CUTOVER_APPROVAL_RECORD=REPLACE_WITH_SIGNED_APPROVAL_ID
   test "$CUTOVER_APPROVAL_RECORD" != REPLACE_WITH_SIGNED_APPROVAL_ID
   docker compose --env-file "$VENDOR_ENV" up -d --wait grafana
   curl --fail http://localhost:3001/api/health
   ```

   `mock_catalog_rows=0`은 현재 `src/mock/catalog.ts`의 5개 지점 ID/이름과 4개 category×5개 상품 ID/이름 pattern이 `stores`/`products`에 하나도 없음을 의미한다. `vendor_sales_rows>0`은 공백 데이터베이스의 가짜 통과를 막고, `unmapped_vendor_sales=0`은 모든 vendor 매출이 활성 승인 지점과, `product_id`가 있는 경우 활성 승인 상품에 연결됨을 뜻한다. 승인자는 실제 결재/변경 기록 ID로 `CUTOVER_APPROVAL_RECORD`를 교체한다. 이 모든 검사, vendor 원천 건수·금액·ID 표본, Grafana datasource 승인 뒤에만 외부 route를 전환한다. raw/catalogue/master-data 검사가 하나라도 실패하면 traffic을 열지 않고 7번 rollback을 수행한다.

7. 검증 실패 시 vendor 앱·Grafana를 먼저 중지해 모든 애플리케이션 write를 차단한다. 실패 vendor DB는 별도 접근제한 forensic dump(포렌식 사본)로 보존하고 rollback DB에 병합하지 않는다. 이것이 **원천 혼합 금지** 원칙이다. 이어서 pre-cutover Mock dump를 새 rollback DB에 복구하고, **앱이 계속 정지된 상태**에서 source 건수, KPI, canonical snapshot 세 가지를 비교한다. 세 비교가 모두 같은 뒤에만 직전 Mock commit을 선택하고 기동한다.

   ```bash
   docker compose --env-file "$VENDOR_ENV" stop app grafana
   FAILED_VENDOR_BACKUP_DIR="$CUTOVER_SNAPSHOT/failed-vendor"
   FAILED_VENDOR_PG_BACKUP="$FAILED_VENDOR_BACKUP_DIR/vendor.dump"
   install -d -m 700 "$FAILED_VENDOR_BACKUP_DIR"
   docker compose --env-file "$VENDOR_ENV" exec -T postgres pg_dump \
     --username postgres --dbname "$VENDOR_DATABASE" --format=custom --compress=6 \
     > "$FAILED_VENDOR_PG_BACKUP"
   test -s "$FAILED_VENDOR_PG_BACKUP"
   ROLLBACK_DATABASE="pos_scm_rollback_${CUTOVER_ID//[TZ]/_}"
   ROLLBACK_ENV="$CUTOVER_SNAPSHOT/rollback.env"
   scripts/restore.sh --confirm "$PRE_CUTOVER_PG_BACKUP" "$ROLLBACK_DATABASE"
   docker compose exec -T postgres psql --username postgres --dbname "$ROLLBACK_DATABASE" -Atc \
     'select source_system, count(*) from raw_records group by source_system order by source_system' \
     > "$CUTOVER_SNAPSHOT/rollback-source-counts.tsv"
   docker compose exec -T postgres psql --username postgres --dbname "$ROLLBACK_DATABASE" -Atc \
     'select count(*), min(occurred_at), max(occurred_at), coalesce(sum(net_amount), 0) from sales' \
     > "$CUTOVER_SNAPSHOT/rollback-kpi.tsv"
   docker compose exec -T postgres psql --username postgres --dbname "$ROLLBACK_DATABASE" -Atc \
     'select source_system, data_type, source_record_id, source_updated_at, payload_hash from raw_records order by source_system, data_type, source_record_id, source_updated_at, payload_hash' \
     > "$CUTOVER_SNAPSHOT/rollback-canonical.tsv"
   cmp "$CUTOVER_SNAPSHOT/pre-source-counts.tsv" "$CUTOVER_SNAPSHOT/rollback-source-counts.tsv"
   cmp "$CUTOVER_SNAPSHOT/pre-kpi.tsv" "$CUTOVER_SNAPSHOT/rollback-kpi.tsv"
   cmp "$CUTOVER_SNAPSHOT/pre-canonical.tsv" "$CUTOVER_SNAPSHOT/rollback-canonical.tsv"
   install -m 600 "$PRE_CUTOVER_ENV" "$ROLLBACK_ENV"
   sed -i "s/^POSTGRES_DB=.*/POSTGRES_DB=$ROLLBACK_DATABASE/" "$ROLLBACK_ENV"
   scripts/grafana-restore.sh --confirm "$PRE_CUTOVER_GRAFANA_BACKUP"
   git switch --detach "$PREVIOUS_RELEASE_COMMIT"
   docker compose --env-file "$ROLLBACK_ENV" up -d --build --wait
   curl --fail http://localhost:3000/health
   curl --fail http://localhost:3001/api/health
   post_rollback_count="$(docker compose --env-file "$ROLLBACK_ENV" exec -T postgres psql --username postgres --dbname "$ROLLBACK_DATABASE" -Atc "select count(*) from raw_records where source_system = 'mock'" | tr -d '[:space:]')"
   test "$post_rollback_count" -ge "$(awk -F'|' '$1 == "mock" { print $2 }' "$CUTOVER_SNAPSHOT/pre-source-counts.tsv")"
   post_rollback_freshness="$(docker compose --env-file "$ROLLBACK_ENV" exec -T postgres psql --username postgres --dbname "$ROLLBACK_DATABASE" -Atc "select coalesce(max(received_at) >= clock_timestamp() - interval '5 minutes', false) from raw_records where source_system = 'mock'" | tr -d '[:space:]')"
   test "$post_rollback_freshness" = t
   ```

   `cmp`는 Mock 앱 시작 **전**에만 수행한다. 기동 뒤에는 Mock 초기/주기 생성으로 새 행이 정상 추가될 수 있으므로 동일성 비교를 반복하지 않고 health, 건수 비감소, 최근 `received_at`으로 freshness를 확인한다. route 복귀는 이 사후 검증까지 성공해야 승인한다. 실패 vendor DB/dump는 보존정책 기간 동안 원래 vendor DB와 별도로 격리하며 Mock rollback DB 또는 이후 vendor DB에 자동 병합하지 않는다. 필요한 데이터가 있더라도 공급사 ID·취소·중복 규칙을 대사한 별도 승인 migration을 거쳐야 한다.

## 7. 전환 승인 체크리스트

- [ ] 샌드박스/운영 endpoint, IP allowlist, 인증 교체 책임자 확정
- [ ] vendor 지점·상품 master-data 원천, 안정 ID/이름/category/timezone/active 매핑, 버전·승인자 확정
- [ ] 매출·생산·할인 필드 매핑과 가정 승인
- [ ] 취소·환불·삭제·시간·금액 규칙 확정
- [ ] 최대 호출량·타임아웃·경계·cursor 테스트
- [ ] vendor mode의 Mock route/generator 미등록, `seedCatalogue` 미실행, master-data-first startup 테스트
- [ ] vendor 시작 후 알려진 Mock catalogue ID/이름 일치 0, vendor 매출 1건 이상, 승인 master data 미매핑 0
- [ ] 원천 대 DB 건수·금액·ID/해시 대사 통과
- [ ] 인증 만료, 429/5xx, schema drift, 장애 기간 후 복구 훈련
- [ ] rollback 방안, 백업 시점, 전환 창구, 승인자 기록
