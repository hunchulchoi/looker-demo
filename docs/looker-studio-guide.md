# Looker Studio 대시보드 구축 및 연동 가이드

본 문서는 Google Looker Studio(구 Google Data Studio) 및 자체 웹 대시보드(`/looker`)를 통해 POS·SCM 5대 비즈니스 관제 대시보드(통합 관제, POS 매출, SCM 생산·수율, 할인·프로모션, 파이프라인 운영)를 연동하고 활용하는 통합 가이드입니다.

---

## 1. 개요 및 Looker Studio / Google Data Studio 명칭 안내

### 1.1 명칭 변경 및 호환성
* **리브랜딩 역사**: Google은 2022년 10월 자사의 무료 BI 도구인 **'Google Data Studio(구글 데이터 스튜디오)'**를 엔터프라이즈 BI 브랜드인 Looker와 통합하여 **'Looker Studio(루커 스튜디오)'**로 서비스명을 공식 변경했습니다.
* **동일성 및 호환성**: 두 명칭은 **완전히 동일한 공식 Google 서비스**입니다. 기존 `datastudio.google.com` 주소로 접속해도 자동으로 `lookerstudio.google.com`으로 이동하며, PostgreSQL 커넥터, 맞춤 SQL 쿼리, 계산된 필드 및 공유/임베딩 기능이 100% 동일하게 동작합니다.

### 1.2 두 가지 이용 방식
1. **공식 Google Looker Studio 클라우드 연동**: Looker Studio 웹사이트에서 PostgreSQL 커넥터로 원격 DB에 직접 연결하여 대시보드 생성 및 보고서 공유
2. **내장 Looker Studio 스타일 웹 대시보드 (`/looker`)**: 별도의 구글 계정이나 외부 설정 없이 브라우저에서 즉시 인터랙티브하게 확인 가능한 고성능 웹 대시보드

---

## 2. 통합 서비스 접속 및 라우팅 명세

| 경로 / URL | 화면 및 기능 | 인증 요구사항 |
| :--- | :--- | :--- |
| **`https://looker-demo.devfor.link/`** | 🔑 **기본 루트 (Admin 로그인)** | 루트 접속 시 `/admin`으로 자동 리다이렉트 (302 Found) |
| **`https://looker-demo.devfor.link/admin`** | ⚙️ **데이터 운영 콘솔** | 관리자 비밀번호 (`demo-password`) 입력 |
| **`https://looker-demo.devfor.link/looker`** | 📊 **Looker Studio 웹 대시보드** | **인증 불필요** (전사 KPI 및 차트 실시간 조회) |
| **`https://looker-demo.devfor.link/admin#lookerstudio`** | 🌐 **Looker Studio 클라우드 임베드** | 관리자 로그인 후 Google 공식 리포트 직접 조회 |
| **`https://looker-demo.devfor.link/grafana`** | 📈 **Grafana 관제 포털** | **로그인 불필요** (Anonymous Viewer 모드 기본 활성화) |

> 💻 **로컬 환경 주소**:
> - 웹 대시보드: `http://localhost:13000/looker` (또는 `http://localhost:13000/admin/looker`)
> - 운영 콘솔 및 Looker Studio 임베드: `http://localhost:13000/admin#lookerstudio`
> - Grafana: `http://localhost:13001/grafana/`
> - 독립 실행 파일: `looker-dashboard.html` (오프라인/로컬 브라우저 직접 열기)

---

## 3. 공식 Google Looker Studio 데이터 소스 연결

### 3.1 읽기 전용 계정 (`looker_reader`) 및 보안
저장소에 포함된 `scripts/setup-looker-user.sh`를 통해 최소 권한 원칙(Least Privilege)이 적용된 전용 계정이 생성되어 있습니다:
* **권한 범위**: `v_overview_daily`, `v_sales_daily`, `v_production_daily`, `v_discounts_daily`, `v_ingestion_health_snapshot` 등 분석 뷰에만 `SELECT` 허용, 원본 원천 테이블 및 DDL 직접 접근 차단

### 3.2 Looker Studio 데이터 소스 연결 (Google Sheets 브릿지)

> ⚠️ **변경 사항**: 기존 PostgreSQL 커넥터 + 공개 TCP 터널(`pinggy-free.link`) 방식은 무료 터널 만료로 폐기되었습니다. 현재는 **CSV 피드 → Google Sheets `IMPORTDATA` → Looker Studio** 브릿지를 사용합니다.
>
> ⚠️ **Cloudflare 환경 주의 (2026-10 확인)**: `devfor.link`가 Cloudflare 프록시 뒤에 있고 **Bot Fight Mode**가 Google Sheets fetcher(`GoogleDocs; apps-spreadsheets` UA)에 Managed Challenge를 걸어 `IMPORTDATA`가 실패합니다. 해결 방법:
> 1. **WAF skip rule**: CF 대시보드 → Security → WAF → `/looker-api*` 경로(또는 Google ASN)에 Bot Fight Mode 우회 규칙 추가 — 실시간 피드 유지 가능
> 2. **고정 데이터**: `looker-studio-data/`의 CSV 스냅샷을 시트에 직접 업로드(파일 → 가져오기 → 현재 시트 바꾸기) — Cloudflare 우회 없이 확실, 데이터는 스냅샷 시점으로 고정

#### 1단계: CSV 피드 엔드포인트
앱이 분석 뷰를 CSV로 노출합니다 (`LOOKER_API_KEY` 환경변수로 보호, 기본값 `looker-demo-2026`):

| 데이터셋 | URL |
| :--- | :--- |
| 통합 관제 | `https://looker-demo.devfor.link/looker-api/overview?key=LOOKER_API_KEY` |
| 매출 | `https://looker-demo.devfor.link/looker-api/sales?key=LOOKER_API_KEY` |
| 생산 | `https://looker-demo.devfor.link/looker-api/production?key=LOOKER_API_KEY` |
| 할인 | `https://looker-demo.devfor.link/looker-api/discounts?key=LOOKER_API_KEY` |
| 파이프라인 건전성 | `https://looker-demo.devfor.link/looker-api/operations_health?key=LOOKER_API_KEY` |
| 수집 실패 로그 | `https://looker-demo.devfor.link/looker-api/operations_failures?key=LOOKER_API_KEY` |
| 격리 레코드 | `https://looker-demo.devfor.link/looker-api/operations_quarantine?key=LOOKER_API_KEY` |
| 재수집 작업 큐 | `https://looker-demo.devfor.link/looker-api/operations_reprocessing?key=LOOKER_API_KEY` |

* 선택 쿼리: `&from=YYYY-MM-DD&to=YYYY-MM-DD` (기간 필터, 일별 데이터셋 한정)
* `date` 컬럼은 KST 기준 `YYYY-MM-DD`로 출력됩니다.

#### 2단계: Google Sheets 브릿지
1. 새 Google 시트 생성 → 데이터셋별 탭 추가 (`overview`, `sales`, `production`, `discounts`)
2. 각 탭 `A1` 셀에 입력:
   ```
   =IMPORTDATA("https://looker-demo.devfor.link/looker-api/overview?key=LOOKER_API_KEY")
   ```
   (데이터셋명만 바꿔서 4개 탭에 동일 적용)
3. `IMPORTDATA`는 약 1시간 주기로 자동 갱신됩니다.

#### 3단계: Looker Studio 연결
1. [Google Looker Studio](https://lookerstudio.google.com/) 접속 → **[만들기] → [데이터 소스]** 클릭
2. 커넥터 목록에서 **Google Sheets** 선택
3. 위 시트와 대응 탭 선택 → 첫 행을 헤더로 사용

> **대안**: `Apps Script`로 `/admin/api/looker/data` JSON을 주기적 pull하여 시트에 기록하는 방식도 가능합니다. `IMPORTDATA`가 더 간단하므로 권장합니다.

---

## 4. 5개 대시보드별 Looker Studio 상세 구축 명세

---

### [대시보드 1] POS·SCM 통합 관제 (Overview)

* **데이터 소스 선택**: 테이블 `v_overview_daily` 또는 아래 맞춤 쿼리

#### 맞춤 쿼리 (Custom Query)
```sql
SELECT 
  date,
  store_id,
  store_name,
  category,
  gross_sales,
  net_sales,
  discount_amount,
  transaction_count,
  planned_quantity,
  produced_quantity,
  production_quantity,
  waste_quantity
FROM v_overview_daily;
```

#### 계산된 필드 (Calculated Fields)
| 필드명 | 수식 | 데이터 유형 |
| :--- | :--- | :--- |
| `생산 달성률` | `SUM(produced_quantity) / NULLIF(SUM(planned_quantity), 0)` | 숫자 > 백분율 (%) |
| `평균 할인율` | `SUM(discount_amount) / NULLIF(SUM(gross_sales), 0)` | 숫자 > 백분율 (%) |
| `폐기율` | `SUM(waste_quantity) / NULLIF(SUM(planned_quantity), 0)` | 숫자 > 백분율 (%) |

#### 차트 및 컴포넌트 구성
1. **공통 컨트롤 필터**:
   - **기간 컨트롤**: 날짜 범위 (`date`, 기본: 최근 30일)
   - **드롭다운 필터 1**: `store_name` (지점 선택)
   - **드롭다운 필터 2**: `category` (카테고리 선택)
2. **스코어카드 (Scorecards)**:
   - ① **선택 기간 누적 순매출액**: `SUM(net_sales)` (원화 통화 `₩`)
   - ② **전사 생산 달성률**: `생산 달성률` (백분율 `%`, 조건부 서식: 98% 이상 녹색, 90% 미만 적색)
   - ③ **평균 할인율**: `평균 할인율` (백분율 `%`, 조건부 서식: 10% 이하 녹색, 15% 초과 적색)
   - ④ **총 주문 거래수**: `SUM(transaction_count)` (숫자)
3. **통합 추이 시계열 차트 (Time Series)**:
   - 측정기준: `date`
   - 측정항목: `SUM(net_sales)` (순매출액), `SUM(production_quantity)` (생산 실적량), `SUM(discount_amount)` (할인액)
4. **지점별 종합 성과 비교 요약 (Table)**:
   - 측정기준: `store_name` (지점)
   - 측정항목: `SUM(net_sales)` (순매출액), `생산 달성률`, `평균 할인율`, `SUM(transaction_count)` (주문 건수)
   - 정렬: `SUM(net_sales)` 내림차순

---

### [대시보드 2] POS 매출 분석 (Sales)

* **데이터 소스 선택**: 테이블 `v_sales_daily` 또는 아래 맞춤 쿼리

#### 맞춤 쿼리 (Custom Query)
```sql
SELECT 
  date,
  store_id,
  store_name,
  product_id,
  product_name,
  category,
  payment_method,
  gross_sales,
  discount_amount,
  net_sales,
  transaction_count,
  quantity
FROM v_sales_daily;
```

#### 계산된 필드 (Calculated Fields)
| 필드명 | 수식 | 데이터 유형 |
| :--- | :--- | :--- |
| `평균 객단가 (ATV)` | `SUM(net_sales) / NULLIF(SUM(transaction_count), 0)` | 통화 > KRW (₩) |
| `할인율` | `SUM(discount_amount) / NULLIF(SUM(gross_sales), 0)` | 숫자 > 백분율 (%) |

#### 차트 및 컴포넌트 구성
1. **스코어카드 (Scorecards)**:
   - ① **총매출액**: `SUM(gross_sales)` (원화)
   - ② **순매출액**: `SUM(net_sales)` (원화, **비교 기간: 이전 기간** 설정)
   - ③ **총 결제 거래수**: `SUM(transaction_count)` (숫자)
   - ④ **평균 객단가 (ATV)**: `평균 객단가 (ATV)` (원화)
2. **일별 매출 및 결제 건수 추이 (Combo Chart)**:
   - 측정기준: `date`
   - 계열 1 (막대 차트): `SUM(net_sales)` (좌측 Y축, 순매출액)
   - 계열 2 (꺾은선 차트): `SUM(transaction_count)` (우측 보조 Y축, 결제 건수)
3. **매출 상위 TOP 10 상품 (Horizontal Bar Chart)**:
   - 측정기준: `product_name`
   - 측정항목: `SUM(net_sales)`
   - 행 개수 제한: 10개 (내림차순 정렬)
4. **결제 수단별 매출 비중 (Donut Chart)**:
   - 측정기준: `payment_method`
   - 측정항목: `SUM(net_sales)`

---

### [대시보드 3] SCM 생산·수율 분석 (Production)

* **데이터 소스 선택**: 테이블 `v_production_daily` 또는 아래 맞춤 쿼리

#### 맞춤 쿼리 (Custom Query)
```sql
SELECT 
  date,
  store_id,
  store_name,
  product_id,
  product_name,
  category,
  waste_reason,
  planned_quantity,
  produced_quantity,
  waste_quantity,
  defective_quantity,
  estimated_loss_amount
FROM v_production_daily;
```

#### 계산된 필드 (Calculated Fields)
| 필드명 | 수식 | 데이터 유형 |
| :--- | :--- | :--- |
| `생산 달성률` | `SUM(produced_quantity) / NULLIF(SUM(planned_quantity), 0)` | 숫자 > 백분율 (%) |
| `폐기 및 불량 수량` | `SUM(waste_quantity) + SUM(defective_quantity)` | 숫자 |
| `종합 폐기/불량률` | `(SUM(waste_quantity) + SUM(defective_quantity)) / NULLIF(SUM(planned_quantity), 0)` | 숫자 > 백분율 (%) |

#### 차트 및 컴포넌트 구성
1. **스코어카드 (Scorecards)**:
   - ① **총 생산 계획량**: `SUM(planned_quantity)`
   - ② **총 정상 생산량**: `SUM(produced_quantity)`
   - ③ **종합 생산 달성률**: `생산 달성률`
   - ④ **종합 폐기/불량률**: `종합 폐기/불량률` (조건부 서식: 2% 이하 녹색, 5% 초과 적색)
2. **일별 생산 계획 vs 실적 vs 폐기량 시계열 차트**:
   - 측정기준: `date`
   - 측정항목: `SUM(planned_quantity)` (계획량), `SUM(produced_quantity)` (실적량), `폐기 및 불량 수량` (폐기량)
3. **지점별 생산 달성률 현황 (Gauge / Bar Chart)**:
   - 측정기준: `store_name`
   - 측정항목: `생산 달성률` (목표값 100% 설정)
4. **품목별 폐기 원인 및 추정 손실액 테이블**:
   - 측정기준: `product_name` (품목), `waste_reason` (폐기 원인)
   - 측정항목: `SUM(produced_quantity)` (생산량), `폐기 및 불량 수량` (폐기량), `SUM(estimated_loss_amount)` (추정 손실액 `₩`)
   - 정렬: `폐기 및 불량 수량` 내림차순

---

### [대시보드 4] POS 할인·프로모션 분석 (Discounts)

* **데이터 소스 선택**: 테이블 `v_discounts_daily` 또는 아래 맞춤 쿼리

#### 맞춤 쿼리 (Custom Query)
```sql
SELECT 
  date,
  store_id,
  store_name,
  product_id,
  product_name,
  category,
  discount_type,
  discount_amount,
  gross_sales,
  net_sales,
  discounted_transaction_count
FROM v_discounts_daily;
```

#### 계산된 필드 (Calculated Fields)
| 필드명 | 수식 | 데이터 유형 |
| :--- | :--- | :--- |
| `평균 할인율` | `SUM(discount_amount) / NULLIF(SUM(gross_sales), 0)` | 숫자 > 백분율 (%) |

#### 차트 및 컴포넌트 구성
1. **스코어카드 (Scorecards)**:
   - ① **총 할인 지원 금액**: `SUM(discount_amount)` (원화 `₩`)
   - ② **평균 할인율**: `평균 할인율` (백분율 `%`)
   - ③ **할인 적용 주문수**: `SUM(discounted_transaction_count)` (숫자)
2. **할인 유형별 금액 비중 (Donut Chart)**:
   - 측정기준: `discount_type`
   - 측정항목: `SUM(discount_amount)`
3. **일별 할인 지원액 및 순매출 추이 시계열 차트**:
   - 측정기준: `date`
   - 측정항목: `SUM(discount_amount)` (할인 지원액), `SUM(net_sales)` (할인 적용 순매출)
4. **할인 적용 상위 상품 성과 분석 테이블**:
   - 측정기준: `product_name` (상품)
   - 측정항목: `SUM(gross_sales)` (정가), `SUM(discount_amount)` (할인액), `SUM(discounted_transaction_count)` (판매 건수), `SUM(net_sales)` (할인 적용 순매출)
   - 정렬: `SUM(net_sales)` 내림차순

---

### [대시보드 5] 파이프라인 운영 관제 (Operations)

* **데이터 소스**:
  - `v_ingestion_health_snapshot` (건전성 요약)
  - `v_ingestion_failures_open` (미해결 수집 실패)
  - `v_quarantined_records_dashboard` (격리 레코드)
  - `v_reprocessing_jobs_status` (수동 재수집 큐 상태)

#### 차트 및 컴포넌트 구성
1. **상태 스코어카드**:
   - 수집 파이프라인 건전성: `health_status`
   - 수집 지연 시간: `data_freshness_seconds` (초 단위)
   - 연속 실패 횟수: `consecutive_failure_count`
2. **미해결 수집 실패 로그 테이블**:
   - 측정기준: `created_at` (발생 시각), `data_type` (데이터 종류), `status_code` (HTTP 상태), `error_message` (오류 메시지)
3. **격리 레코드 현황 테이블**:
   - 측정기준: `created_at` (격리 시각), `source_record_id` (원본 ID), `reason` (격리 사유), `payload_summary` (페이로드 요약)
4. **수동 재수집 작업 큐 상태 테이블**:
   - 측정기준: `id` (작업 ID), `created_at` (등록 시각), `status` (상태)
   - 측정항목: `inserted_count` (신규), `updated_count` (갱신), `quarantined_count` (격리), `failed_count` (실패)

---

## 5. 인터랙티브 웹 대시보드 (`/looker`) 기능 및 활용

* **10초 주기 실시간 자동 갱신**: 우측 상단 10초 카운트다운 타이머 및 펄스 인디케이터 탑재
* **실시간 복합 필터**: 7일 / 30일 / 90일 프리셋 및 사용자 지정 KST 날짜 범위, 지점별, 상품 카테고리별 필터링
* **원클릭 CSV 데이터 내보내기**: 현재 조회 중인 탭 및 필터 조건에 부합하는 집계 데이터를 즉시 CSV 파일로 다운로드
* **반응형 Google Blue 테마**: Google Looker Studio 스타일 가이드라인을 준수한 고가독성 UI
* **독립 실행 지원**: `looker-dashboard.html` 단독 파일을 통해 외부 웹서버 없이도 브라우저에서 직접 시연 가능

---

## 6. 정기 리포트(Periodic Reports) 및 자동 발송 기능

### 6.1 Looker 웹 대시보드 (`/looker`) 정기 리포트 탭
* **3대 경영 결산 리포트**:
  1. 📅 **일간 경영 리포트 (Daily Report)**: 매일 아침 전일 1일치 POS 순매출, SCM 생산량, 달성률, 주요 폐기 손실액 및 핵심 KPI 자동 결산 요약
  2. 📊 **주간 성과 종합 리포트 (Weekly Report)**: 최근 7일 지점별 매출 랭킹, 주간 생산 실적, 결제 수단 비중, 할인 프로모션 기여도
  3. 📈 **월간 결산 분석 리포트 (Monthly Report)**: 최근 30일 누적 순매출, 카테고리별 마진 및 폐기 손실, 지점별 달성률 추이 및 종합 재무/운영 지표
* **지점별 성과 순위 (Store Leaderboard)**: 🥇 1위, 🥈 2위, 🥉 3위 메달 및 등급 평가(A+, A, B)
* **정기 리포트 즉시 다운로드**: 원클릭으로 정기 결산 데이터가 포함된 `.xlsx` 다중 시트 Excel 파일 다운로드 및 인쇄/PDF 저장 지원

### 6.2 공식 Google Looker Studio 예약 전송 (Scheduled Delivery) 설정
공식 Google Looker Studio 클라우드 환경에서는 보고서를 주기적으로 이메일 PDF로 자동 발송하는 **'예약 전송'** 기능을 무료로 사용할 수 있습니다:
1. Google Looker Studio 보고서 우측 상단의 **[공유] 옆 드롭다운 화살표(▼) → [예약 전송(Schedule delivery)]** 클릭
2. **수신자 (Recipients)**: 보고서를 수신할 경영진/점주 이메일 주소 입력
3. **발송 주기 (Frequency)**:
   - 일간 리포트: `매일 (Daily)` 및 발송 시각 (예: 09:00 AM)
   - 주간 리포트: `매주 월요일 (Weekly on Monday)`
   - 월간 리포트: `매월 1일 (Monthly on day 1)`
4. **포함할 페이지**: 발송할 대시보드 페이지 선택
5. **[저장]** 클릭 시 지정된 시간에 자동으로 대시보드가 고품질 PDF로 렌더링되어 이메일로 자동 전달됩니다.

---

## 7. Google Looker Studio 대시보드 Admin 콘솔 임베딩 (`/admin#lookerstudio`)

### 7.1 개요 및 구조
운영 콘솔(`/admin`) 내 **🌐 Looker Studio** 탭을 통해 공식 Google Looker Studio 클라우드 보고서(`26f909fc-3e8c-4adb-93f7-e347e98a0e39`)를 iframe으로 직접 임베드하여 조회할 수 있습니다.

* **접속 경로**: `https://looker-demo.devfor.link/admin#lookerstudio` (로컬: `http://localhost:13000/admin#lookerstudio`)
* **듀얼 뷰어 지원**:
  1. **🌐 Google Looker Studio (공식 클라우드)**: 구글 클라우드에서 호스팅되는 실시간 Looker Studio 대시보드
  2. **📊 내장 Web 대시보드 (자체 BI)**: 별도 구글 로그인이나 권한 설정 없이 즉시 100% 가동되는 내장 대시보드(`/looker`)

### 7.2 Google 보고서 측 필수 권한 설정 절차
Looker Studio 보고서를 외부 웹 콘솔 iframe에서 로그인 요구 없이 바로 렌더링하려면 아래 2단계 설정이 반드시 활성화되어야 합니다:

1. **공유 권한 (Share Permissions)**:
   * 보고서 우측 상단 **[공유]** 버튼 클릭
   * 링크 설정에서 **"링크가 있는 모든 사용자가 볼 수 있음 (뷰어)"** 또는 사내 구글 워크스페이스 공개로 변경
2. **보고서 삽입 (Embed Report)**:
   * 상단 메뉴 **[파일] → [보고서 삽입]** 클릭
   * **"삽입 사용 설정"** 체크박스 활성화
   * 임베드 URL: `https://lookerstudio.google.com/embed/reporting/26f909fc-3e8c-4adb-93f7-e347e98a0e39`

### 7.3 보안 정책 (Content Security Policy)
서버([`src/admin/routes.ts`](file:///home/choi/project/workspace/looker-demo/src/admin/routes.ts))의 CSP 헤더에 구글 Looker Studio 도메인이 등록되어 안전하게 브라우저에 임베드됩니다:
```http
Content-Security-Policy: default-src 'self' ...; frame-src 'self' https://lookerstudio.google.com https://datastudio.google.com;
```

---

## 8. UI 안정성 및 정적 에셋/캐시 최적화 명세

### 8.1 브랜드 파비콘 (Favicon)
* **디자인**: NOVA RETAIL BI 플랫폼 정체성에 맞춘 다크 네이비 카드 + 스카이블루/코발트 3단계 성장 차트 바 아이콘
* **제공 규격**:
  * SVG 파비콘: `/favicon.svg` (현대 브라우저 및 고해상도 Retina 디스플레이)
  * ICO 파비콘: `/favicon.ico` (표준 16×16 / 32-bit RGBA 바이너리)
* **적용 화면**: 운영 콘솔(`/admin`), Looker 대시보드(`/looker`), 개인정보처리방침(`/privacy`), 가입 화면(`/signup`), 독립 실행 파일(`looker-dashboard.html`)

### 8.2 무결점 캐시 제어 및 CDN 방어
* **엄격한 비캐싱 헤더**: CSS 및 JS 라우트에 `Cache-Control: no-cache, no-store, must-revalidate`, `Pragma: no-cache`, `Expires: 0`을 적용하여 Cloudflare 프록시나 엣지에서 배포 시점의 일시적 오류(404 등)가 캐싱되는 문제를 원천 차단
* **캐시 버스팅 (Cache Busting)**: `styles.css`와 `app.js` 호출 시 고유 버전 쿼리 파라미터를 부여하여 업데이트 즉시 최신 파일 로드
* **Critical CSS 인라인 폴백**: 외부 CDN 지연이나 스타일시트 로드 실패 상황에서도 로그인 화면(`login-layout`, `login-panel`) 레이아웃이 절대 깨지지 않도록 핵심 CSS를 HTML `<head>`에 인라인으로 탑재




