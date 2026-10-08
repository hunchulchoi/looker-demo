# POS·SCM Grafana MVP - 운영 콘솔(Task 5) 및 Grafana 대시보드(Task 6) UX/UI 설계 명세서

**문서 버전:** 1.0.0<br>
**작성 기준일:** 2026-09-01<br>
**문서 분류:** SDD (Subagent-Driven Development) Design Brief<br>
**대상 구현 과업:** Task 5 (수동 재수집 API 및 운영 콘솔 UI), Task 6 (분석 뷰 및 Grafana 프로비저닝 대시보드)<br>
**상위 설계/계획 참조:**<br>
- 설계서: `docs/superpowers/specs/2026-09-01-pos-scm-grafana-mvp-design.md`<br>
- 계획서: `docs/superpowers/plans/2026-09-01-pos-scm-grafana-mvp.md`<br>

---

## 1. 개요 및 설계 원칙 (Overview & Design Principles)

### 1.1 배경 및 목적
본 문서는 POS(판매시점 정보관리)·SCM(공급망 관리) 파이프라인의 데이터 수집, 멱등 저장, 자동 대사 및 장애 복구를 관제하는 **내부 운영 콘솔(Admin Console)**과 비즈니스 KPI 및 파이프라인 건전성을 시각화하는 **Grafana 5대 대시보드**의 구현 상세 UX/UI 표준을 정의한다.

본 MVP의 운영 콘솔은 일반 소비자용 웹 서비스나 마케팅 랜딩 페이지가 아니며, 24/7 파이프라인의 무결성을 감시하고 필요시 안전하게 수동 복구를 수행하는 **절제된 프리미엄 운영 콘솔(Restrained Premium Operations-Console)** 엔지니어링 도구다.

### 1.2 핵심 설계 원칙
1. **Restrained High-Density Aesthetic (절제된 고밀도 콘솔 심미성):**<br>
   시각적 장식(그라디언트, 불필요한 일러스트, 광고성 배너)을 철저히 배제하고, 높은 정보 밀도와 데이터 가독성을 최우선으로 하는 Slate/Zinc 뉴트럴 다크·라이트 톤의 전문 엔지니어링 콘솔 스타일을 적용한다.
2. **Fail-Safe & Idempotency-First UX (안전 장치 및 멱등성 가시화):**<br>
   파괴적 작업(기존 데이터 덮어쓰기/삭제)에 대한 불안을 제거한다. 31일 초과 작업의 자동 분할 안내, 진행률의 실시간 폴링, 신규·갱신·동일·격리·실패의 6단 분기 결과를 명확히 드러내어 운영자가 멱등 처리 결과를 신뢰할 수 있게 돕는다.
3. **Zero-Ambiguity Korean Microcopy (무모호성 한국어 마이크로카피):**<br>
   어색한 번역투나 축약형 영문 약어를 배제하고, POS·SCM 실무 및 데이터 파이프라인 운영 표준 한국어 용어를 일관되게 적용한다.
4. **Strict Accessibility & Security-by-Design (접근성 및 내재된 보안):**<br>
   W3C WCAG 2.1 AA 명도 대비 및 키보드 탐색 표준을 준수하며, 모든 동적 데이터 렌더링 시 XSS 공격을 원천 차단하는 DOM 정책을 적용한다.

### 1.3 범위 경계 (Approved Scope Boundaries)
- **인증:** 단일 환경변수 기반 해시 인증 (`ADMIN_PASSWORD_HASH`), Fastify 세션 쿠키 (`HttpOnly`, `SameSite=Strict`). 다중 역할 권한 관리(RBAC)는 범위에서 제외한다.
- **파라미터 입력:** 웹 표준 HTML Form (데이터 종류, 시작/종료 일시, 지점 선택). 파일(CSV/Excel) 업로드는 지원하지 않는다.
- **분석 다운로드:** 인증된 운영자는 KST 기간(최대 366일), 지점, 카테고리, 데이터 종류를 선택해 Grafana와 동일한 집계 뷰를 `.xlsx`로 내려받는다. 원본 payload와 개인정보성 원문은 포함하지 않으며 시트당 50,000행을 상한으로 한다.
- **네트워크 및 프록시:** 애플리케이션 단일 포트(`:3000/admin`) 및 Grafana 포트(`:3001`) 직접 바인딩 구조. 필수 리버스 프록시 연동은 제외한다.
- **자동 갱신 주기:** 운영 대시보드 및 Grafana 전 대시보드는 10분 수집 주기에 최적화된 1분 주기 자동 새로고침(Auto-refresh: `1m`)을 표준으로 한다.

---

## 2. 정보 구조도 (Information Architecture)

```text
[POS/SCM Grafana MVP 관제 시스템]
├── Task 5: 운영 콘솔 (Admin Console - http://localhost:3000/admin)
│   ├── 1. 헤더 (Global Header)
│   │   ├── 시스템 식별자 ("POS·SCM 파이프라인 운영 콘솔")
│   │   ├── 실시간 수집 상태 인디케이터 (정상 / 수집 지연 / 오류)
│   │   └── 세션 정보 및 로그아웃 버튼
│   ├── 2. 수동 재수집 요청 제어판 (Reprocessing Control Panel)
│   │   ├── 데이터 종류 선택기 (전체 / 매출 / 생산 / 할인)
│   │   ├── 기간 선택기 (시작 일시 ~ 종료 일시, KST 기준)
│   │   ├── 대상 지점 선택기 (전체 지점 / 특정 지점)
│   │   └── 작업 요청 버튼 ("재수집 작업 등록")
│   ├── 3. 분석 데이터 Excel 다운로드 (Analytics Export)
│   │   ├── 데이터 종류 (전체 / 요약 / 매출 / 생산 / 할인)
│   │   ├── KST 날짜 범위, 지점, 카테고리 필터
│   │   └── 인증·읽기 전용 트랜잭션·행 제한·수식 주입 방어
│   ├── 4. 진행 중인 작업 큐 (Active Task Queue Monitor)
│   │   └── 실행 중/대기 중 작업 실시간 프로그레스 카드 (진행률 %, 경과 시간, 취소 버튼)
│   ├── 5. 재수집 실행 이력 및 결과 데이터 그리드 (Execution History & Data Grid)
│   │   ├── 상태 필터 탭 (전체 / 성공 / 부분완료 / 실패 / 취소)
│   │   ├── 이력 테이블 (작업 ID, 요청자, 유형, 기간, 지점, 상태 뱃지, 건수 통계 6종, 액션)
│   │   └── 페이지네이션 컨트롤
│   └── 6. 모달 레이어 (Modal Layer)
│       ├── [모달 A] 31일 초과 자동 분할 및 실행 확인 모달 (Confirmation Modal)
│       ├── [모달 B] 격리 레코드 및 오류 상세 인스펙터 (Quarantine & Error Inspector)
│       └── [모달 C] 작업 취소 재확인 다이얼로그 (Cancel Confirmation Dialog)
│
└── Task 6: Grafana 분석 대시보드 (Grafana - http://localhost:3001)
    ├── 1. 통합 관제 대시보드 (Overview - overview.json)
    ├── 2. 매출 분석 대시보드 (Sales - sales.json)
    ├── 3. 생산/수율 대시보드 (Production - production.json)
    ├── 4. 할인/프로모션 대시보드 (Discounts - discounts.json)
    └── 5. 파이프라인 운영 관제 대시보드 (Operations - operations.json)
```

---

## 3. 디자인 시스템 토큰 및 시각 계층 (Design Tokens)

### 3.1 컬러 팔레트 및 시맨틱 토큰 (Semantic Color Tokens)
모든 색상은 WCAG 2.1 AA 기준 텍스트 대비비 4.5:1 이상을 엄격히 만족한다.

| 시맨틱 토큰 | Hex Code | 용도 및 컴포넌트 | 명도 대비비 (on `#0F172A`) |
| :--- | :--- | :--- | :--- |
| `bg-app` | `#0F172A` (Slate 900) | 애플리케이션 최상위 배경 | - |
| `bg-surface` | `#1E293B` (Slate 800) | 카드, 패널, 모달 배경 | - |
| `bg-elevated` | `#334155` (Slate 700) | 입력 필드, 드롭다운, 호버 상태 배경 | - |
| `border-subtle` | `#334155` (Slate 700) | 일반 컨테이너 및 테이블 테두리 | 3.2:1 |
| `border-focus` | `#38BDF8` (Sky 400) | 포커스 링 (Focus Ring, 2px outline) | 8.5:1 |
| `text-primary` | `#F8FAFC` (Slate 50) | 주 제목, 핵심 수치, 강조 텍스트 | 15.8:1 |
| `text-secondary` | `#94A3B8` (Slate 400) | 라벨, 보조 설명, 테이블 헤더 | 5.2:1 |
| `text-muted` | `#64748B` (Slate 500) | 비활성 텍스트, 플레이스홀더 | 4.6:1 |

### 3.2 작업 상태(Status) 및 색상 시맨틱 정의
색약 및 시각 보조 사용자를 위해 단순 색상 구분에 의존하지 않고, **[색상 + 전용 상태 아이콘 + 명확한 한국어 텍스트 뱃지]**를 3중 결합하여 제공한다.

| 작업 상태 코드 | 한국어 뱃지 텍스트 | 배경색 (Badge BG) | 텍스트/보더색 | 상태 아이콘 (Heroicons/SVG) | 시맨틱 정의 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `PENDING` | **대기 중** | `#1E293B` | `#94A3B8` | `⏳` Clock | 큐에 등록되어 워커 배정을 대기하는 상태 |
| `RUNNING` | **수집 진행 중** | `#1E3A8A` (Blue 900) | `#60A5FA` (Blue 400) | `⚡` Pulse Spinner | 현재 페이지 단위 수집 및 UPSERT 수행 중 |
| `SUCCEEDED` | **정상 완료** | `#064E3B` (Green 900)| `#34D399` (Green 400)| `✓` Check Circle | 모든 레코드가 정상 수집 및 반영됨 (오류 0건) |
| `PARTIAL` | **부분 완료** | `#78350F` (Amber 900)| `#FBBF24` (Amber 400)| `⚠` Exclamation | 일부 레코드 격리(Quarantine) 또는 오류 발생 |
| `FAILED` | **실패** | `#7F1D1D` (Red 900)  | `#F87171` (Red 400)  | `✕` X Circle | 터미널 오류로 인해 작업이 중단됨 |
| `CANCEL_REQUESTED` | **취소 요청됨** | `#451A03` (Orange 950)| `#FB923C` (Orange 400)| `🛑` Pause/Hourglass | 취소 신호 수신 후 현재 트랜잭션 종료 대기 중 |
| `CANCELLED` | **사용자 취소** | `#1E293B` | `#64748B` | `⊘` Slash Circle | 트랜잭션 롤백/체크포인트 보존 후 정상 중단됨 |

### 3.3 타이포그래피 (Typography) 및 수치 렌더링
- **기본 글꼴 (UI Body):** `-apple-system`, `BlinkMacSystemFont`, `Apple SD Gothic Neo`, `Segoe UI`, `Roboto`, `sans-serif` (별도 웹폰트 다운로드 없음)
- **모노스페이스 글꼴 (수치, ID, 타임스탬프):** `JetBrains Mono`, `SF Mono`, `Fira Code`, `ui-monospace`, `monospace`
- **수치 가독성 규칙:** 모든 수치 및 테이블 셀에는 CSS `font-variant-numeric: tabular-nums`를 강제 적용하여 자릿수 변경 시 레이아웃 흔들림(Layout Shift)을 방지한다.

### 3.4 데이터 포맷팅 규칙 (Formatting Standards)
1. **타임스탬프 (KST 기준):**
   - 전체 일시: `YYYY-MM-DD HH:mm:ss` (예: `2026-09-01 14:05:12 (KST)`)
   - 날짜 전용: `YYYY-MM-DD` (예: `2026-09-01`)
   - 상대 시간(툴팁 병행): `3분 전`, `방금 전`
2. **원화 통화(KRW):**
   - 소수점 없는 정수 원 단위 표기: `1,234,567원` 또는 `₩1,234,567` (천 단위 쉼표 필수)
   - 대규모 요약 수치: `12.5억 원`, `4,500만 원` (Grafana Stat Panel)
3. **건수 및 수량:**
   - 천 단위 쉼표 및 단위 명시: `1,200건`, `0건`, `450개`
4. **비율 및 달성률:**
   - 소수점 첫째 자리 고정: `98.5%`, `0.0%`, `100.0%`
5. **소요 시간:**
   - `4.2초`, `1분 15초`, `12분 40초`

---

## 4. 반응형 레이아웃 및 컴포넌트 상태 명세 (Component Specs)

### 4.1 뷰포트 레이아웃 그리드
- **Desktop (1280px ~ 1920px+):**<br>
  최대 너비 `1440px` 중앙 정렬 컨테이너. 상단 제어판(Form) 4열 배치 (`데이터 종류 2열` + `시작/종료일시 4열` + `지점 3열` + `실행 버튼 3열`), 하단 데이터 그리드 12열 풀 와이드.
- **Tablet (768px ~ 1279px):**<br>
  제어판 2열 스택 구조. 데이터 그리드는 가로 스크롤(`overflow-x: auto`)을 지원하며 고정 열(작업 ID, 상태) 유지.
- **Mobile (360px ~ 767px):**<br>
  제어판 1열 수직 스택. 데이터 그리드는 카드 뷰(Card Stack) 형태로 자동 전환하여 모바일에서도 각 작업의 지표 6종을 2x3 그리드로 가독성 높게 표시.

### 4.2 컴포넌트 상태 정의 (Interaction States)

```css
/* 컴포넌트 포커스 및 상호작용 표준 스타일 */
:focus-visible {
  outline: 2px solid #38BDF8;
  outline-offset: 2px;
}
```

1. **Primary Button ("재수집 작업 등록", "확인 후 실행"):**
   - *Default:* 배경 `#2563EB` (Blue 600), 텍스트 `#FFFFFF`, 패딩 `10px 18px`, 라운드 `6px`, 폰트 600.
   - *Hover:* 배경 `#1D4ED8` (Blue 700).
   - *Active:* 배경 `#1E40AF` (Blue 800), 스케일 `0.98`.
   - *Focus-visible:* 테두리 `#38BDF8 2px outline`.
   - *Disabled:* 배경 `#334155`, 텍스트 `#64748B`, 커서 `not-allowed`.
   - *Loading:* 내부 텍스트 우측 스피너 회전, 클릭 차단 (`pointer-events: none`).
2. **Danger Button ("작업 취소", "강제 중단"):**
   - *Default:* 배경 `#DC2626` (Red 600), 텍스트 `#FFFFFF`.
   - *Hover:* 배경 `#B91C1C` (Red 700).
3. **Form Controls (Select, Input DateTime):**
   - *Default:* 배경 `#1E293B`, 테두리 `#475569 1px solid`, 텍스트 `#F8FAFC`, 높이 `42px`.
   - *Hover:* 테두리 `#64748B`.
   - *Focus:* 테두리 `#38BDF8 1px solid`, 그림자 `0 0 0 1px #38BDF8`.
   - *Invalid (오류):* 테두리 `#EF4444 1px solid`, 하단 에러 메시지 빨간색 표시.
4. **Data Grid (Table):**
   - *Row Default:* 배경 투명, 하단 보더 `#334155 1px solid`.
   - *Row Hover:* 배경 `#1E293B` 부드러운 전환 (`transition: background 0.15s ease`).
   - *Row Selected:* 배경 `#1E3A8A` (Blue 950).
5. **Loading Skeleton (스켈레톤 로더):**
   - 데이터 로딩 중 빈 화면 방지를 위해 가로줄 스켈레톤 애니메이션 (`background: linear-gradient(...)`, `shimmer 1.5s infinite`).
6. **Empty State (조회 결과 없음):**
   - 아이콘 `📭`, 메시지 `"선택한 조건에 해당하는 재수집 실행 이력이 없습니다."`, 보조 문구 `"상단 제어판에서 새로운 재수집 작업을 등록해 주세요."`.

---

## 5. 수동 재수집(Reprocessing) 워크플로우 및 상세 UX

```mermaid
sequenceDiagram
    autonumber
    actor Admin as 운영자 (Admin)
    participant UI as 운영 콘솔 UI (app.js)
    participant API as 운영 API (Fastify)
    participant Queue as 재수집 큐 & 워커
    participant DB as PostgreSQL

    Admin->>UI: 데이터 종류, 기간(예: 70일), 지점 선택 후 [재수집 요청] 클릭
    UI->>UI: 클라이언트 1차 유효성 검증 (시작일 <= 종료일, 미래 일시 차단)

    alt 선택 기간이 31일을 초과하는 경우 (> 31일)
        UI->>Admin: [모달 A] 31일 자동 분할(3개 작업) 안내 및 확인 요청
        Admin->>UI: [확인 후 실행] 클릭
    end

    UI->>API: POST /admin/api/reprocessing { type, from, to, storeId }
    API->>DB: 중복 실행 중 작업 검사 (동일 유형/지점/중복기간 PENDING/RUNNING 여부)

    alt 중복 작업이 이미 실행 중인 경우
        API-->>UI: 409 Conflict { code: 'DUPLICATE_RUNNING_JOB', message: '...' }
        UI-->>Admin: 경고 알림 ("동일 조건의 작업이 이미 진행 중입니다.")
    else 검증 통과
        API->>DB: 31일 단위 작업 레코드 생성 (상태: PENDING)
        API-->>UI: 202 Accepted { jobIds: ['job-1', 'job-2', 'job-3'] }
        UI-->>Admin: 토스트 메시지 ("총 3건의 재수집 작업이 큐에 등록되었습니다.")
    end

    loop 1.5초 주기 상태 폴링 (Polling)
        UI->>API: GET /admin/api/reprocessing/:id
        API->>DB: 현재 수집 진행 카운터 조회
        API-->>UI: { status: 'RUNNING', received: 450, inserted: 300, updated: 140, unchanged: 10, quarantined: 0, failed: 0, progress: 65 }
        UI->>Admin: 프로그레스 바 및 6대 지표 실시간 업데이트
    end

    opt 운영자가 [작업 취소] 클릭 시
        Admin->>UI: [작업 취소] 버튼 클릭
        UI->>Admin: [모달 C] "현재 페이지 트랜잭션 완료 후 안전하게 중단됩니다." 확인
        Admin->>UI: [취소 실행] 클릭
        UI->>API: POST /admin/api/reprocessing/:id/cancel
        API->>DB: 작업 상태 CANCEL_REQUESTED 로 변경
        Queue->>DB: 현재 페이지 트랜잭션 커밋 완료 후 루프 중단
        DB-->>API: 상태 CANCELLED 확정
        API-->>UI: { status: 'CANCELLED' }
        UI-->>Admin: 상태 뱃지 '사용자 취소'로 갱신
    end

    alt 작업 완료 (SUCCEEDED 또는 PARTIAL)
        Queue->>DB: 최종 카운터 및 완료 일시 기록
        UI-->>Admin: 완료 뱃지 전환 및 결과 요약 카드 표시
    end
```

### 5.1 [모달 A] 31일 초과 자동 분할 확인 모달 사양

- **트리거:** 사용자가 지정한 `(종료 일시 - 시작 일시)`가 31일을 초과할 때 (예: 2026-06-01 ~ 2026-08-10, 총 70일).
- **모달 타이틀:** `재수집 작업 자동 분할 및 실행 확인`
- **본문 안내 문구:**<br>
  > *"선택하신 재수집 기간(70일)은 단일 작업 최대 허용 범위(31일)를 초과합니다.*<br>
  > *시스템 안정성과 원활한 트랜잭션 처리를 위해 아래와 같이 **총 3건의 작업**으로 자동 분할하여 순차 실행합니다."*
- **분할 작업 목록 미리보기 테이블:**
  1. `1차 작업`: 2026-06-01 00:00:00 ~ 2026-07-02 00:00:00 (31일간)
  2. `2차 작업`: 2026-07-02 00:00:00 ~ 2026-08-02 00:00:00 (31일간)
  3. `3차 작업`: 2026-08-02 00:00:00 ~ 2026-08-10 23:59:59 (8일간)
- **멱등성 안내 배너 (Info Box):**<br>
  `ℹ 안내:` 기존 적재 데이터는 삭제되지 않으며, 동일 레코드는 안전하게 무시되거나 최신 상태로 갱신(UPSERT)됩니다.
- **버튼 구성:**
  - `[취소]` (Secondary Button, ESC 키 매핑)
  - `[분할 작업 일괄 등록]` (Primary Button, Enter 키 매핑)

### 5.2 결과 카운터 6종 레이아웃 (Results Breakdown Cards)
각 재수집 작업 완료/진행 시 테이블 확장 영역 또는 상세 모달에 6종 지표가 카드 형태로 표시된다.

```text
┌─────────────────┬─────────────────┬─────────────────┬─────────────────┬─────────────────┬─────────────────┐
│ ① 수신 건수     │ ② 신규 적재     │ ③ 갱신 반영     │ ④ 동일 (무변경) │ ⑤ 격리 (오류)   │ ⑥ 호출 실패     │
│ (Received)      │ (Inserted)      │ (Updated)       │ (Unchanged)     │ (Quarantined)   │ (Failed)        │
├─────────────────┼─────────────────┼─────────────────┼─────────────────┼─────────────────┼─────────────────┤
│ 1,520 건        │ 1,200 건        │ 310 건          │ 10 건           │ 0 건            │ 0 건            │
│ (전체 응답)     │ (신규 고유키)   │ (내용 변경분)   │ (동일 해시)     │ (스키마 위반)   │ (네트워크/5xx)  │
└─────────────────┴─────────────────┴─────────────────┴─────────────────┴─────────────────┴─────────────────┘
```

### 5.3 [모달 B] 격리(Quarantine) 레코드 및 오류 상세 인스펙터
- **트리거:** 결과 지표 중 `⑤ 격리 건수` > 0 또는 `⑥ 호출 실패` > 0 일 때 해당 수치를 클릭하거나 [오류 상세] 버튼 클릭 시 호출.
- **인스펙터 구성:**
  1. **헤더:** 작업 ID, 실패/격리 발생 일시 (KST), 총 격리 건수.
  2. **오류 분류 태그:** `SCHEMA_VALIDATION_FAILED`, `MISSING_MANDATORY_FIELD`, `TYPE_MISMATCH`.
  3. **실패 원인 요약 (Human-readable):** `"상품 단가 필드(unit_price) 누락으로 인한 Zod 스키마 검증 실패"`
  4. **원본 페이로드 뷰어 (JSON Code Block):**<br>
     구조화된 원본 레코드 JSON 출력. 단, 고객 식별자나 민감 정보는 마스킹 처리.
  5. **액션 바:** `[클립보드 복사]`, `[해당 건 제외 재시도]`, `[닫기]`.

---

## 6. 한국어 마이크로카피 및 UX 라이팅 가이드 (Korean Microcopy)

모든 UI 문구는 직관적이고 능동적인 한국어 표현을 사용한다.

| 화면 영역 / 요소 | 권장 한국어 마이크로카피 | 영문 코드 매핑 / 기술적 맥락 |
| :--- | :--- | :--- |
| **로그인 화면** | **POS·SCM 파이프라인 관리자 로그인** | `/admin/login` |
| 패스워드 입력 라벨 | **관리자 접근 비밀번호** | `adminPassword` |
| 패스워드 플레이스홀더 | `환경변수에 설정된 비밀번호를 입력하세요` | `placeholder` |
| 로그인 버튼 | **인증 및 콘솔 접속** | `Submit` |
| **제어판 라벨** | | |
| 데이터 종류 | **수집 대상 데이터** | `type` (`sales`, `production`, `discounts`, `all`) |
| 데이터 옵션: 전체 | **전체 데이터 (매출·생산·할인 통합)** | `all` |
| 데이터 옵션: 매출 | **POS 매출 내역 (주문/결제)** | `sales` |
| 데이터 옵션: 생산 | **SCM 생산 실적 (계획/생산/폐기)**| `production` |
| 데이터 옵션: 할인 | **프로모션 및 주문 할인** | `discounts` |
| 시작 일시 | **수집 시작 일시 (KST)** | `updatedFrom` |
| 종료 일시 | **수집 종료 일시 (KST)** | `updatedTo` |
| 대상 지점 | **대상 지점 선택** | `storeId` |
| 지점 옵션: 전체 | **전 지점 (5개 지점 전체)** | `all` |
| 등록 버튼 | **재수집 작업 등록** | `POST /admin/api/reprocessing` |
| **작업 액션** | | |
| 작업 취소 버튼 | **수집 중단 요청** | `POST /:id/cancel` |
| 실패 재시도 버튼 | **실패 작업 재실행** | `POST /:id/retry` |
| 오류 상세 버튼 | **격리 및 오류 원인 확인** | Modal Inspector |
| **토스트 알림 문구** | | |
| 등록 성공 알림 | `재수집 작업({jobId})이 등록되었습니다. 순차적으로 처리를 시작합니다.` | 202 Accepted |
| 취소 접수 알림 | `작업 중단 요청이 접수되었습니다. 현재 처리 중인 페이지 커밋 후 종료됩니다.` | Cancel requested |
| 중복 작업 경고 | `동일한 조건의 재수집 작업이 현재 실행 중입니다. 기존 작업 완료 후 다시 시도하세요.` | 409 Conflict |
| 네트워크 오류 알림 | `서버와의 통신이 원활하지 않습니다. 잠시 후 다시 시도해 주세요.` | Network Disconnected |
| 미래 일시 오류 | `수집 종료 일시는 현재 시각보다 미래일 수 없습니다.` | Validation Error |

---

## 7. 웹 접근성(A11y) 및 보안 UX 구현 명세 (Accessibility & Security)

### 7.1 W3C WCAG 2.1 AA 접근성 준수 명세
1. **키보드 내비게이션 및 포커스 트랩 (Focus Trap):**
   - 모달 활성화 시 포커스는 모달 내부 첫 번째 대화형 요소(`[취소]` 또는 `[닫기]`)로 강제 이동한다.
   - `Tab` 및 `Shift+Tab` 키는 모달 내부에서만 순환해야 하며, 바깥 배경 요소로 포커스가 탈출하지 않는다.
   - `ESC` 키 입력 시 열려 있는 모달이 즉시 닫히고, 포커스는 모달을 호출했던 트리거 버튼으로 복귀한다.
2. **스크린 리더 ARIA 속성 정의:**
   - 모달 컨테이너: `role="dialog"`, `aria-modal="true"`, `aria-labelledby="modal-title-id"`, `aria-describedby="modal-desc-id"`.
   - 실시간 프로그레스 바: `role="progressbar"`, `aria-valuenow="65"`, `aria-valuemin="0"`, `aria-valuemax="100"`, `aria-live="polite"`.
   - 상태 변경 토스트: `role="status"`, `aria-live="polite"`.
   - 오류 알림 배너: `role="alert"`, `aria-live="assertive"`.

### 7.2 보안 UX 명세 (OWASP XSS 방지 및 세션 보안)
1. **Strict DOM Text Rendering (XSS 방지):**<br>
   사용자 입력값(지점명, 날짜 문자열) 및 서버에서 수신한 동적 데이터(오류 메시지, 원본 ID 등)를 렌더링할 때 JavaScript `innerHTML` 사용을 엄격히 금지한다. 반드시 `element.textContent = data` 또는 안전한 DOM 노드 생성 방식(`document.createTextNode`)만을 사용한다.
2. **세션 쿠키 보안 정책:**<br>
   운영 콘솔 인증 쿠키는 `HttpOnly; SameSite=Strict; Path=/admin` 플래그를 설정하여 클라이언트 스크립트 탈취(XSS) 및 CSRF 요청을 원천 차단한다.
3. **Grafana 권한 격리:**<br>
   Grafana 데이터 소스는 쓰기 권한이 없는 PostgreSQL 전용 조회 계정(`grafanareader`)을 사용한다. 분석 뷰는 `db/migrations/007_analytics_views.sql`, base-table 권한 철회와 제한 뷰는 `db/migrations/008_analytics_security_fixes.sql`, 격리 요약 뷰는 `db/migrations/009_quarantine_payload_summary.sql`에 정의된다.

---

## 8. Grafana 5대 대시보드 패널 계층 및 쿼리 명세 (Task 6)

모든 대시보드는 **Grafana OSS 12** 기반으로 프로비저닝되며, 10분 수집 주기에 맞춘 1분 주기 자동 새로고침(`"refresh": "1m"`), 공통 템플릿 변수(`$store`, `$category`), 시간 범위 매크로(`$__timeFilter`)를 지원한다.

```text
[Grafana 5대 대시보드 전체 패널 구성 매트릭스]

1. 통합 관제 (overview.json) ─────── 뷰: v_overview_daily
   ├── [Row 1: KPI Stat] 순매출액 | 생산 달성률 | 평균 할인율 | 총 주문건수
   ├── [Row 2: TimeSeries] 일별 통합 추이 (순매출 vs 생산실적금액 vs 할인액)
   └── [Row 3: Table] 지점별 주요 KPI 비교 요약

2. 매출 분석 (sales.json) ────────── 뷰: v_sales_daily
   ├── [Row 1: KPI Stat] 총매출액 | 순매출액 | 결제건수 | 객단가(ATV) | 전일대비 증감율 | 전주대비 증감율
   ├── [Row 2: TimeSeries] 시간대별/일별 매출 및 주문 추이
   └── [Row 3: Grid] TOP 10 베스트셀러 상품 (BarChart) | 결제수단별 비중 (PieChart)

3. 생산/수율 분석 (production.json) ── 뷰: v_production_daily
   ├── [Row 1: KPI Stat] 총 계획량 | 총 생산 실적 | 종합 생산 달성률 | 종합 폐기/불량률
   ├── [Row 2: TimeSeries] 생산 계획 대비 실적 및 폐기량 추이
   └── [Row 3: Grid] 지점별 생산 달성률 게이지 (Gauge) | 품목별 폐기 사유 및 손실액 (Table)

4. 할인/프로모션 (discounts.json) ─── 뷰: v_discounts_daily
   ├── [Row 1: KPI Stat] 총 할인 지원액 | 평균 할인율 | 할인 적용 주문수 | 할인 적용률
   ├── [Row 2: Grid] 할인 유형별 비중 (PieChart) | 일별 할인액 및 매출 기여 추이 (TimeSeries)
   └── [Row 3: Table] 할인 적용 상품별 판매 성과 및 순매출 회수율

5. 파이프라인 운영 (operations.json) ─ 뷰: v_ingestion_health
   ├── [Row 1: Health Stat] API 수집 상태 | 최종 수집 성공 시각 | 수집 지연 시간(초) | 연속 실패 횟수
   ├── [Row 2: TimeSeries] 분당 수집 레코드 처리량 및 재시도 백오프 지연 추이
   └── [Row 3: Grid] 미해결 실패 로그 (Table) | 격리 레코드 (Table) | 일별 대사 불일치 (Table) | 수동 작업 큐 (Table)
```

---

### 8.1 대시보드 1: 통합 관제 대시보드 (`grafana/dashboards/overview.json`)
- **목적:** 경영진 및 총괄 운영자를 위한 전사 비즈니스 핵심 지표 실시간 관제.
- **연계 SQL 뷰:** `v_overview_daily`
- **패널 계층 및 구성:**

| 패널 ID / 위치 | 패널 유형 (Panel Type) | 패널 제목 (한국어) | 단위 (Unit) | SQL 쿼리 및 설명 |
| :--- | :--- | :--- | :--- | :--- |
| `p1-1` (Row 1) | **Stat** | **선택 기간 누적 순매출액** | `currencyKRW` (원) | `SELECT sum(net_sales) FROM v_overview_daily WHERE $__timeFilter(date)` |
| `p1-2` (Row 1) | **Stat** | **전사 생산 달성률** | `percent (0-100)` | `SELECT avg(production_achievement_rate) FROM v_overview_daily WHERE $__timeFilter(date)` |
| `p1-3` (Row 1) | **Stat** | **평균 할인율** | `percent (0-100)` | `SELECT avg(discount_rate) FROM v_overview_daily WHERE $__timeFilter(date)` |
| `p1-4` (Row 1) | **Stat** | **총 주문 거래수** | `locale` (건) | `SELECT sum(transaction_count) FROM v_overview_daily WHERE $__timeFilter(date)` |
| `p1-5` (Row 2) | **Time Series** | **전사 매출·생산·할인 통합 추이** | `currencyKRW` | 일별 `net_sales`, `production_amount`, `discount_amount` 3개 라인 차트 비교 |
| `p1-6` (Row 3) | **Table** | **지점별 종합 성과 비교 요약** | 다중 컬럼 | `store_name`, `net_sales`, `achievement_rate`, `discount_rate`, `orders` (정렬 지원) |

---

### 8.2 대시보드 2: 매출 분석 대시보드 (`grafana/dashboards/sales.json`)
- **목적:** POS 판매 실적, 주문 패턴, 객단가 및 상품별 기여도 심층 분석.
- **연계 SQL 뷰:** `v_sales_daily`
- **패널 계층 및 구성:**

| 패널 ID / 위치 | 패널 유형 | 패널 제목 (한국어) | 단위 (Unit) | 세부 설정 및 임계치 |
| :--- | :--- | :--- | :--- | :--- |
| `p2-1` (Row 1) | **Stat** | **총매출액 (Gross Sales)** | `currencyKRW` | 할인 전 총 주문 금액 합계 |
| `p2-2` (Row 1) | **Stat** | **순매출액 (Net Sales)** | `currencyKRW` | 총매출액 - 할인액 합계 |
| `p2-3` (Row 1) | **Stat** | **총 결제 거래수** | `short` (건) | 정상 결제 완료 건수 |
| `p2-4` (Row 1) | **Stat** | **평균 객단가 (ATV)** | `currencyKRW` | 순매출액 / 결제건수 |
| `p2-5` (Row 1) | **Stat** | **전일 대비 증감율 (DoD)** | `percent` | 전일 동시간 대비 매출 증감율 (Color: 녹색 > 0%, 적색 < 0%) |
| `p2-6` (Row 1) | **Stat** | **전주 대비 증감율 (WoW)** | `percent` | 전주 동요일 대비 매출 증감율 |
| `p2-7` (Row 2) | **Time Series** | **일별 매출 및 결제 건수 추이** | 좌축: 원, 우축: 건 | 다중 Y축 (Bar + Line 복합 그래프) |
| `p2-8` (Row 3) | **Bar Chart** | **매출 상위 TOP 10 상품** | `currencyKRW` | 가로 막대 그래프, 상위 10개 품목 정렬 |
| `p2-9` (Row 3) | **Pie Chart** | **결제 수단별 매출 비중** | `percent` | 신용카드, 간편결제, 현금, 모바일쿠폰 |

---

### 8.3 대시보드 3: 생산/수율 대시보드 (`grafana/dashboards/production.json`)
- **목적:** SCM 공정별 생산 계획 이행률, 실적, 불량/폐기율 및 손실 비용 추적.
- **연계 SQL 뷰:** `v_production_daily`
- **패널 계층 및 구성:**

| 패널 ID / 위치 | 패널 유형 | 패널 제목 (한국어) | 단위 (Unit) | 세부 설정 및 임계치 |
| :--- | :--- | :--- | :--- | :--- |
| `p3-1` (Row 1) | **Stat** | **총 생산 계획량** | `short` (개) | 목표 생산 수량 합계 |
| `p3-2` (Row 1) | **Stat** | **총 정상 생산량** | `short` (개) | 양품 검수 완료 수량 |
| `p3-3` (Row 1) | **Stat** | **종합 생산 달성률** | `percent` | 목표 100% (적색: <90%, 황색: 90~97%, 녹색: >=98%) |
| `p3-4` (Row 1) | **Stat** | **종합 폐기/불량률** | `percent` | 폐기량 / 총생산량 (임계치: 녹색 <2%, 황색 2~5%, 적색 >5%) |
| `p3-5` (Row 2) | **Time Series** | **일별 생산 계획 vs 실적 vs 폐기량** | `short` (수량) | 계획선(점선) vs 실적선(실선) vs 폐기(영역) |
| `p3-6` (Row 3) | **Gauge** | **지점별 생산 달성률 현황** | `percent` | 5개 지점 게이지 패널 (90~100% 임계치 색상) |
| `p3-7` (Row 3) | **Table** | **품목별 폐기 원인 및 추정 손실액** | 다중 컬럼 | 품목명, 생산량, 폐기량, 불량사유, 손실금액(원) |

---

### 8.4 대시보드 4: 할인/프로모션 대시보드 (`grafana/dashboards/discounts.json`)
- **목적:** 할인 프로모션 집행 현황, 할인 유형별 비용 및 매출 기여 효과 분석.
- **연계 SQL 뷰:** `v_discounts_daily`
- **패널 계층 및 구성:**

| 패널 ID / 위치 | 패널 유형 | 패널 제목 (한국어) | 단위 (Unit) | 세부 설정 및 설명 |
| :--- | :--- | :--- | :--- | :--- |
| `p4-1` (Row 1) | **Stat** | **총 할인 지원 금액** | `currencyKRW` | 집행된 총 할인액 |
| `p4-2` (Row 1) | **Stat** | **평균 할인율** | `percent` | 총할인액 / 총매출액 (목표 가이드라인 10% 미만) |
| `p4-3` (Row 1) | **Stat** | **할인 적용 주문수** | `short` (건) | 할인이 1건 이상 적용된 결제 건수 |
| `p4-4` (Row 1) | **Stat** | **전체 주문 대비 할인율** | `percent` | 할인 적용 주문수 / 총 결제 거래수 |
| `p4-5` (Row 2) | **Pie Chart** | **할인 유형별 금액 비중** | `percent` | 정액 할인, 정률 할인, 제휴/프로모션 할인 |
| `p4-6` (Row 2) | **Time Series** | **일별 할인 지원액 및 순매출 추이** | `currencyKRW` | 할인액 상승에 따른 순매출 견인 상관관계 확인 |
| `p4-7` (Row 3) | **Table** | **할인 적용 상위 상품 성과 분석** | 다중 컬럼 | 상품명, 정가, 할인액, 판매량, 할인 후 순매출 |

---

### 8.5 대시보드 5: 파이프라인 운영/건전성 대시보드 (`grafana/dashboards/operations.json`)
- **목적:** 수집 파이프라인 상태, Mock API 지연, 실패/격리 레코드, 대사 결과 및 수동 재수집 큐 실시간 관제.
- **연계 SQL 뷰:** `v_ingestion_health`
- **패널 계층 및 구성:**

| 패널 ID / 위치 | 패널 유형 | 패널 제목 (한국어) | 단위 (Unit) | 세부 설정 및 시맨틱 경보 조건 |
| :--- | :--- | :--- | :--- | :--- |
| `p5-1` (Row 1) | **Stat** | **수집 파이프라인 건전성** | `text` | `정상 가동` (녹색) / `수집 지연` (황색) / `오류 중단` (적색) |
| `p5-2` (Row 1) | **Stat** | **최종 수집 성공 시각** | `dateTimeAsIso` | 최근 체크포인트 커밋 시각 (1분 이상 경과 시 황색) |
| `p5-3` (Row 1) | **Stat** | **수집 지연 시간 (Latency)** | `s` (초) | 현재 시각 - 최종 수집 시각 (임계치: >60초 황색, >300초 적색) |
| `p5-4` (Row 1) | **Stat** | **연속 API 실패 횟수** | `short` (회) | 연속 실패 카운터 (0: 정상, >=3: 적색 경보) |
| `p5-5` (Row 2) | **Time Series** | **분당 레코드 수집 처리량 (Throughput)**| `ops` (건/분) | `sales`, `production`, `discounts` 초당 수집 건수 |
| `p5-6` (Row 2) | **Time Series** | **재시도 백오프 지연 시간 추이** | `ms` (밀리초) | 429/5xx 발생 시 지수 백오프 대기 시간 (5s, 15s, 45s) |
| `p5-7` (Row 3) | **Table** | **미해결 수집 실패 로그 (Failures)** | 다중 컬럼 | 발생시각, API 엔드포인트, HTTP 상태코드, 에러 메시지 |
| `p5-8` (Row 3) | **Table** | **격리(Quarantined) 레코드 현황** | 다중 컬럼 | 원본 ID, 지점, 스키마 위반 필드, 격리 일시, 페이로드 요약 |
| `p5-9` (Row 3) | **Table** | **정기 대사(Reconciliation) 불일치 이력**| 다중 컬럼 | 대사 일시, 검증 기간, Mock 건수, DB 건수, 누락 건수 |
| `p5-10` (Row 3)| **Table** | **수동 재수집 작업 큐 상태** | 다중 컬럼 | 작업 ID, 유형, 기간, 상태 뱃지, 신규/갱신/격리 건수 |

---

## 9. 공식 기술 문서 및 표준 출처 인용 (Technical Citations)

1. **W3C Web Content Accessibility Guidelines (WCAG) 2.1 (Level AA):**<br>
   - 텍스트 및 시각적 대비 (SC 1.4.3 Contrast Minimum): 일반 텍스트 4.5:1 이상, 대형 텍스트 3:1 이상 유지.<br>
   - 키보드 접근성 및 포커스 제어 (SC 2.1.1 Keyboard, SC 2.4.7 Focus Visible): 대화형 요소 포커스 링 의무화 및 모달 다이얼로그 포커스 트랩.<br>
   - *출처:* [W3C WCAG 2.1 Recommendation](https://www.w3.org/TR/WCAG21/)
2. **Grafana OSS 12 Dashboard & Provisioning Specification:**<br>
   - 대시보드 스키마 버전, 패널 사양 (`stat`, `timeseries`, `barchart`, `table`, `gauge`, `piechart`), 1분 자동 갱신 `"refresh": "1m"` 표준.<br>
   - 템플릿 변수 매크로 `$__timeFilter(column)` 및 읽기 전용 PostgreSQL 데이터 소스 프로비저닝 구조.<br>
   - *출처:* [Grafana Dashboards Documentation](https://grafana.com/docs/grafana/latest/dashboards/)
3. **PostgreSQL 16 Date/Time & Security Standards:**<br>
   - 한국 표준시 표기: `TO_CHAR(created_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS')`.<br>
   - 최소 권한 원칙: Grafana 연결 사용자(`grafanareader`)에 대한 분석 뷰 `SELECT` 전용 권한 부여.<br>
   - *출처:* [PostgreSQL 16 Documentation - Data Type Formatting Functions](https://www.postgresql.org/docs/16/functions-formatting.html)
4. **Fastify 5 Security & Session Management Standards:**<br>
   - `@fastify/cookie` 및 `@fastify/session` 기반 세션 쿠키 보안 플래그 (`HttpOnly; SameSite=Strict; Secure`).<br>
   - *출처:* [Fastify Ecosystem Documentation](https://fastify.dev/docs/latest/)
5. **OWASP Cross-Site Scripting (XSS) Prevention Cheat Sheet:**<br>
   - 동적 HTML 삽입 시 `innerHTML` 전면 금지 및 콘텍스트 인식 DOM 속성(`textContent`, `setAttribute`) 사용 원칙.<br>
   - *출처:* [OWASP Cheat Sheet Series - XSS Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html)

---

## 10. 구현 및 리뷰 검증 체크리스트 (Verification Checklist)

본 체크리스트는 **Task 5(운영 콘솔)** 및 **Task 6(Grafana 대시보드)** 개발을 담당하는 구현자와 PR 검토자(Reviewer)가 최종 인수 전 전수 검증하는 필수 기준이다.

### 10.1 Task 5: 운영 콘솔(Admin Console) 구현 체크리스트
- [ ] **인증 및 세션:**
  - [ ] 미인증 상태로 `/admin` 접속 시 로그인 폼으로 정상 렌더링되는가?
  - [ ] 잘못된 비밀번호 입력 시 401 오류 및 친절한 에러 문구가 표시되는가?
  - [ ] 세션 쿠키에 `HttpOnly` 및 `SameSite=Strict` 플래그가 설정되어 있는가?
- [ ] **수동 재수집 입력 폼:**
  - [ ] 데이터 종류(전체, 매출, 생산, 할인) 및 지점 드롭다운이 정상 동작하는가?
  - [ ] 시작 일시가 종료 일시보다 늦거나 미래 일시를 선택할 경우 클라이언트단에서 유효성 경고를 띄우는가?
- [ ] **31일 초과 자동 분할 UX:**
  - [ ] 31일을 초과하는 기간(예: 70일) 입력 시 [모달 A] 분할 안내 모달이 노출되는가?
  - [ ] 분할된 서브 작업 목록(31일, 31일, 8일)이 정확한 일시 범위로 미리보기에 출력되는가?
  - [ ] 사용자가 확인 버튼을 누르면 서브 작업들이 순차적으로 큐에 등록(202 Accepted)되는가?
- [ ] **중복 방지 및 충돌 처리:**
  - [ ] 동일 유형/지점/기간의 작업이 실행 중일 때 중복 등록 시 409 Conflict 경고가 발생하는가?
- [ ] **실시간 프로그레스 및 지표 카드:**
  - [ ] 작업 실행 중 1.5초 주기로 폴링되어 프로그레스 바와 수치가 갱신되는가?
  - [ ] 결과 6종(수신, 신규, 갱신, 동일, 격리, 실패) 수치가 올바른 시맨틱 컬러와 쉼표 포맷으로 출력되는가?
- [ ] **작업 취소 및 오류 인스펙터:**
  - [ ] [작업 취소] 클릭 시 `CANCEL_REQUESTED` 전이 후 현재 페이지 완료 후 안전하게 `CANCELLED`되는가?
  - [ ] 격리/실패 발생 시 [오류 상세] 모달에서 마스킹된 원본 JSON과 Zod 검증 사유가 확인되는가?
- [ ] **A11y 및 보안:**
  - [ ] 모든 모달에서 `ESC` 키 닫기 및 포커스 트랩이 작동하는가?
  - [ ] `textContent` 만을 사용하여 DOM이 조작되며 `innerHTML` 기반 XSS 취약점이 없는가?

### 10.2 Task 6: Grafana 대시보드 구현 체크리스트
- [ ] **프로비저닝 및 연동:**
  - [ ] `datasources.yml` 및 `dashboards.yml`을 통해 5대 대시보드가 자동 로딩되는가?
  - [ ] `grafanareader` 계정으로 연결되어 쓰기 시도가 원천 차단되는가?
- [ ] **공통 설정 검증:**
  - [ ] 5개 대시보드 모두 10초 자동 갱신(`refresh: "10s"`)이 적용되어 있는가?
  - [ ] `$store` (지점) 및 `$category` (상품 카테고리) 템플릿 변수가 모든 뷰 쿼리에 올바르게 바인딩되는가?
  - [ ] 시간 범위 선택기 변경 시 `$__timeFilter` 매크로가 정상 동작하는가?
- [ ] **대시보드별 패널 구성:**
  - [ ] **1. 통합 대시보드 (`overview.json`):** 순매출, 달성률, 할인율, 거래수 Stat 카드 및 추이 차트가 표시되는가?
  - [ ] **2. 매출 대시보드 (`sales.json`):** 총/순매출, ATV, 전일/전주 대비 증감율 및 TOP 10 상품 차트가 동작하는가?
  - [ ] **3. 생산 대시보드 (`production.json`):** 계획 대비 실적, 종합 달성률/폐기율 및 지점별 게이지가 동작하는가?
  - [ ] **4. 할인 대시보드 (`discounts.json`):** 총 할인액, 할인율, 할인 유형별 파이차트 및 상품별 분석이 표시되는가?
  - [ ] **5. 운영 대시보드 (`operations.json`):** 수집 헬스, 최종 수집 시각, 지연(Latency), 연속 실패, 격리/대사 테이블이 실시간 반영되는가?
- [ ] **포맷팅 및 다크 테마 일관성:**
  - [ ] 원화(`1,234,567원`), 건수(`1,200건`), 퍼센트(`98.5%`) 단위 포맷이 적절히 적용되어 있는가?
  - [ ] 데이터가 없는 기간 조회 시 빈 패널 오류 없이 `0` 또는 `No data`로 우아하게 처리되는가?
