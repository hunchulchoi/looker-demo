# 요구사항 정의서·추적표

## 1. 목적과 전제

본 MVP는 공급사 API 개통 전에 `Mock API → 증분 수집 → PostgreSQL → Grafana/운영 콘솔`의 전체 흐름과 복구 통제를 검증한다. 업종 상세가 확정되지 않아 5개 지점, 상품·카테고리, 매출·생산·할인을 갖는 다지점 리테일/F&B 공통 모델을 사용한다. 금액은 정수 원, 저장 시각은 UTC, 화면·일별 집계는 `Asia/Seoul`이다.

## 2. 조달·성공 기준 추적표

| ID | 요구사항/판정 기준 | 구현 근거 | 검증 근거 |
| --- | --- | --- | --- |
| R-01 | Compose 1회로 앱·PostgreSQL·Grafana 기동 | `docker-compose.yml`, `Dockerfile`, `docker/postgres/init-users.sh` | `docker compose config --quiet`; `bash tests/smoke.sh` |
| R-02 | 빈 DB에 최근 90일 초기 적재 | `src/mock/generator.ts#generateInitialData`, `src/server.ts#bootstrapInitialIngestion` | `npm test -- tests/mock/generator.test.ts tests/server.test.ts`; `bash tests/smoke.sh` |
| R-03 | 약 10초마다 신규 데이터 누적 | `src/ingestion/scheduler.ts#startSchedulers`, `src/config.ts#generationIntervalMs` | `npm test -- tests/ingestion/scheduler.test.ts`; `bash tests/smoke.sh` |
| R-04 | 통합·매출·생산·할인·운영 5개 대시보드 | `grafana/dashboards`, `db/migrations/007_analytics_views.sql`, `db/migrations/008_analytics_security_fixes.sql`, `db/migrations/009_quarantine_payload_summary.sql` | `bash tests/live-pg.sh tests/db/views.test.ts tests/grafana/dashboards.test.ts`; `bash tests/smoke.sh` |
| R-05 | 기간·지점·카테고리 필터, 10초 갱신, KST | `grafana/dashboards`, `grafana/grafana.ini#default_timezone = Asia/Seoul` | `npm test -- tests/grafana/dashboards.test.ts` |
| R-06 | 일시적 API 오류 후 자동 재시도 | `src/ingestion/retry.ts`, `src/ingestion/service.ts` | `bash tests/live-pg.sh tests/ingestion/retry.test.ts tests/ingestion/service.test.ts` |
| R-07 | at-least-once에서 중복 없는 UPSERT | `db/migrations/001_schema.sql#UNIQUE (source_system, source_record_id)`, `src/db/repositories.ts#saveBusiness` | `bash tests/live-pg.sh tests/ingestion/service.test.ts`; `bash tests/smoke.sh` |
| R-08 | 페이지 커밋 후에만 체크포인트 갱신, 10분 중첩 | `src/ingestion/service.ts#effectiveFrom`, `src/db/repositories.ts#updateCheckpoint` | `bash tests/live-pg.sh tests/ingestion/service.test.ts` |
| R-09 | 불량 단일 레코드 격리, 정상 레코드 계속 | `src/ingestion/service.ts#sourceRecord`, `src/db/repositories.ts#async quarantine`, `db/migrations/001_schema.sql#CREATE TABLE IF NOT EXISTS quarantined_records` | `bash tests/live-pg.sh tests/ingestion/service.test.ts tests/db/views.test.ts` |
| R-10 | 매시간 24시간 재수집·매일 7일 대사 | `src/ingestion/scheduler.ts#hourlyReingestMs`, `src/ingestion/reconciliation.ts#ReconciliationService` | `bash tests/live-pg.sh tests/ingestion/scheduler.test.ts tests/ingestion/reconciliation.test.ts` |
| R-11 | 누락·해시 불일치를 검출하고 자동 재수집 작업 생성 | `src/ingestion/reconciliation.ts#createOrReuseRecoveryJob`, `db/migrations/003_active_auto_reconciliation_job_unique.sql#reprocessing_jobs_active_auto_reconciliation_identity_uq` | `bash tests/live-pg.sh tests/ingestion/reconciliation.test.ts` |
| R-12 | 종류·기간·지점 수동 재수집, 결과 6종 표시 | `src/admin/routes.ts#registerAdminRoutes`, `src/admin/public/app.js#prepareReprocessing`, `src/reprocessing/service.ts#ReprocessingService` | `bash tests/live-pg.sh tests/admin/routes.test.ts tests/reprocessing/service.test.ts`; `bash tests/smoke.sh` |
| R-13 | 31일 초과 범위 분할, 중복 실행 잠금, 취소·실패 재시도 | `src/reprocessing/service.ts#splitRange`, `src/reprocessing/service.ts#async cancel`, `src/reprocessing/service.ts#async retry`, `db/migrations/002_reprocessing_range_limit.sql`, `db/migrations/005_reprocessing_worker_lease_progress.sql`, `db/migrations/006_reprocessing_fencing_token.sql` | `bash tests/live-pg.sh tests/db/migrations.test.ts tests/reprocessing/service.test.ts` |
| R-14 | 단일 관리자 로그인과 감사 이력 | `src/admin/auth.ts#AdminAuth`, `src/admin/routes.ts#REPROCESSING_CREATE`, `db/migrations/001_schema.sql#CREATE TABLE IF NOT EXISTS audit_logs` | `bash tests/live-pg.sh tests/admin/auth.test.ts tests/admin/routes.test.ts` |
| R-15 | Grafana DB 계정은 분석 뷰 SELECT 전용 | `docker/postgres/init-users.sh#grafanareader`, `db/migrations/008_analytics_security_fixes.sql#REVOKE ALL ON stores`, `db/migrations/009_quarantine_payload_summary.sql#v_quarantined_records_dashboard` | `npm test -- tests/grafana/dashboards.test.ts`; `bash tests/smoke.sh` |
| R-16 | 공급사 오류 원문·인증정보를 로그·실패 요약·제한된 Grafana/관리자 뷰에 노출하지 않음 | `src/ingestion/retry.ts#summarizeFailure`, `src/db/repositories.ts#recordFailure`, `src/ingestion/scheduler.ts#scheduler_run_failed`, `src/reprocessing/service.ts#safePayloadForType`, `db/migrations/008_analytics_security_fixes.sql#REVOKE ALL ON stores`, `db/migrations/009_quarantine_payload_summary.sql#v_quarantined_records_dashboard` | `bash tests/live-pg.sh tests/ingestion/service.test.ts tests/ingestion/scheduler.test.ts tests/db/views.test.ts` |
| R-17 | 실 API 교체 위치·필드 매핑·복구·배포 문서 | `src/adapters/source.ts`, `docs/data-integration.md`, `docs/operations.md` | `bash tests/docs-smoke.sh`; `npm run build` |
| R-18 | PostgreSQL·Grafana 상태 백업·복구와 관리자 credential 재설정 검증 | `scripts/backup.sh`, `scripts/restore.sh`, `scripts/grafana-backup.sh`, `scripts/grafana-restore.sh`, `scripts/grafana-reset-admin.sh` | `bash -n scripts/*.sh tests/*.sh`; `bash tests/smoke.sh` |
| R-19 | 요구사항, 비개발자, 저장·보고, 일정·TCO, 라이선스 납품 | `README.md`, `docs/non-developer-guide.md`, `docs/storage-reporting-strategy.md`, `docs/project-timeline-and-tco.md`, `THIRD_PARTY_NOTICES.md` | `bash tests/docs-smoke.sh` |
| R-20 | 전체 소스와 재현 가능한 구성 인계 | `package-lock.json`, `Dockerfile`, `docker-compose.yml` | `npm ci`; `npm run build`; `bash tests/live-pg.sh`; `bash tests/smoke.sh`; `git diff --check` |
| R-21 | 인증된 관리자가 기간·지점·카테고리별 대시보드 집계 데이터를 Excel로 다운로드 | `src/admin/excel-export.ts`, `src/admin/routes.ts#/admin/api/export.xlsx`, `src/admin/public/index.html#excel-export-form` | `npm test -- tests/admin/excel-export.test.ts`; `bash tests/live-pg.sh tests/admin/routes.test.ts` |

## 3. 인수 판정

최종 인수 시 다음을 같은 커밋에서 실행한다.

```bash
bash tests/live-pg.sh
npm run test:docs
npm run build
bash -n scripts/*.sh tests/*.sh
bash tests/smoke.sh
git diff --check
```

`tests/live-pg.sh`는 격리된 실제 PostgreSQL URL을 주입해 DB 통합 케이스가 생략되지 않게 한다. `tests/smoke.sh`는 전체 Compose와 PostgreSQL·Grafana 복구를 다시 검증하는 2차 증거다.

## 4. 포함·제외·확장

| 구분 | 내용 |
| --- | --- |
| 포함 | Mock API/생성기, PostgreSQL 원본·정규화·운영 스키마, 수집·재시도·대사·재수집, 관리자 인증 기반 수동 Excel 집계 다운로드, 단일 관리자 콘솔, Grafana OSS 5개 대시보드, Docker, 백업·복구, 테스트·문서 |
| 승인된 MVP 제약 | 기본 로그인 1개 역할, 로컬은 HTTP/비보안 쿠키 허용, 외부 알림 없음, 단일 PostgreSQL/Grafana 인스턴스 |
| 제외 | 실제 공급사 계약·API 구현, 실데이터 이전, 도메인/TLS/리버스 프록시, 개인정보 영향평가, 정기 PDF 발송, 24x7 운영 인력 |
| 후속 확장 | RBAC, Google Workspace SSO, 비상 CSV 업로드, 정기 HTML/PDF 보고서, 외부 알림, HA/DR, 파티셔닝·분석 전용 저장소 |

## 5. 소스 소유·인계 책임

- **제공자 인계:** 저장소 전체, Git 이력, 빌드·배포·DB·Grafana·테스트·문서. 저장소 밖의 비공개 소스를 실행 전제로 두지 않는다.
- **발주자 인계:** 공급사 연락창구, API 명세·샌드박스, 인증정보 보관소, 코드·인프라 계정, 도메인/TLS, 실데이터 보존·접근 정책.
- **공동 인수:** 필드 매핑 승인, 표본 기간 대사, 장애·복구 훈련, 관리자 및 Grafana 초기 계정 교체.
- 자체 소스의 지식재산권 이전·이용 조건은 계약서가 본 문서보다 우선한다. 오픈소스와 컨테이너 이미지는 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)의 각 라이선스에 따른다.
