# 저장·정기 보고 전략

## 결론

MVP와 초기 실운영은 **PostgreSQL에 원본·정규화·운영 이력을 저장하고 Grafana가 조회 전용 뷰를 읽는 구조**를 권고한다. 정기 PDF 발송은 현 MVP에서 제외하고 웹 대시보드를 우선한다.

## 1. 저장 방식 비교

| 선택지 | 장점 | 단점 | 선택 시점 |
| --- | --- | --- | --- |
| PostgreSQL 단일 DB(권고) | 트랜잭션, UPSERT, JSONB, SQL 뷰, 백업 도구, 낮은 운영 복잡도 | 대량 장기 분석과 동시 적재가 커지면 tuning 필요 | MVP~초기 운영 |
| PostgreSQL 월별 파티셔닝 | 보존/삭제, 기간 조회, vacuum 부담 개선 | 스키마·인덱스·백업 운영이 복잡 | 월별 데이터가 수천만 행으로 증가하거나 retention 보장 필요 시 |
| PostgreSQL read replica/보고 전용 DB | 적재와 대시보드 부하 격리 | 복제 지연·운영비용 | dashboard query가 수집 latency/SLA에 영향을 줄 때 |
| 분석 전용 warehouse/lakehouse | 초대량 스캔, 다수 소스, BI 동시성 | 동기화·거버넌스·비용 증가 | 2개 이상 팀/BI, 수억 행, 복잡 분석, PostgreSQL 튜닝 후에도 SLA 미달 시 |
| 조회 시마다 공급사 API 직접 계산 | 중간 저장 최소화 | 공급사 장애/한도에 대시보드가 직접 영향, 재현·감사·복구 어려움 | 본 요구에는 비권고 |

### 확장 트리거

다음을 월별로 계측하고, 2개 이상이 지속되면 부하 테스트 후 확장한다: DB 용량/증가율, 적재 p95 latency, Grafana p95 query latency, autovacuum/checkpoint 부하, backup/RTO, 보존정책, 동시 사용자 수. 특정 용량 숫자 하나로 미리 warehouse를 선택하지 않는다.

## 2. 현 DB 영역

- `raw_records`: 출처 원본 JSON, 원천 ID/시각/해시
- `sales`, `production`, `discounts`: 정규화 업무 데이터
- `sync_checkpoints`, `ingestion_*`, `reprocessing_*`, `reconciliation_*`, `audit_logs`: 복구·감사
- `v_*`: Grafana 조회 전용 KPI/운영 계약

Grafana에는 base table이 아닌 필요 최소 뷰만 `SELECT`로 공개한다. 실데이터 보존일, 삭제/익명화, 백업 보존일은 개인정보·계약 정책이 확정된 후 테이블별로 승인한다.

## 3. 정기 보고 선택지

| 방식 | 자동 일정/메일 | 모양 | 운영 부담 | 비용·제약 |
| --- | --- | --- | --- | --- |
| Grafana OSS 웹 대시보드(현재) | 웹 조회 | 상호작용 대시보드 | 낮음 | 오픈소스. 본 Compose에 정기 PDF/이메일 scheduler 없음 |
| 독자 HTML 이메일 | 가능 | 요약 표·링크 | 중간 | 동일 SQL 뷰를 읽는 보고 서비스, SMTP, 수신·재시도·개인정보 관리 필요 |
| OSS + 이미지 renderer + 외부 scheduler | 개발 시 가능 | PNG/PDF 캡처 | 높음 | renderer·browser·SMTP·인증·재시도 운영. renderer 자원 비용 추가 |
| Grafana Enterprise/Cloud Reporting | 제품 기능으로 가능 | PDF/CSV/이미지 첨부 | 상대적으로 낮음 | 상용 계약/제품 요건, SMTP/renderer 등 현행 공식 요건 확인 필요 |

Grafana 공식 문서는 자동 예약 보고를 Enterprise Reporting 기능으로 안내하며, 자체 호스팅 Enterprise의 보고에 SMTP와 image renderer를 요구한다. 별도 image renderer는 OSS에서도 사용할 수 있지만 현 MVP Compose에는 포함되지 않고 상당한 리소스가 필요할 수 있다. 정확한 기능·라이선스·자원 요구사항은 도입 시점의 [Grafana Reporting 공식 문서](https://grafana.com/docs/grafana/latest/visualizations/dashboards/create-reports/)와 [Image rendering 공식 문서](https://grafana.com/docs/grafana/latest/setup-grafana/image-rendering/)를 다시 확인한다.

## 4. 권고 로드맵

1. **MVP:** Grafana OSS 웹 대시보드만 운영하고 보고서 수신자·빈도·보안 요구를 수집한다.
2. **최소 확장:** 경영진이 요약 숫자와 대시보드 링크만 필요하면 동일 뷰 기반 HTML 이메일을 구현한다.
3. **시각 원본 필요:** 캡처 레이아웃·자원·재시도를 PoC한 뒤 renderer를 분리 배포한다.
4. **지원/SLA 중요:** Enterprise/Cloud의 현행 견적과 데이터 위치·SSO·보고 요건을 비교한다. 특정 상용 기능 가격을 본 문서의 보증값으로 간주하지 않는다.
