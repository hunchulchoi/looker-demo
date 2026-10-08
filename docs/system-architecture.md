# 시스템 구성도

이 문서는 현재 저장소에 구현된 POS·SCM Grafana MVP의 실행 구성과 데이터 흐름을 설명한다. 현재 데이터 원천은 외부 공급사 API가 아니라 애플리케이션 내부의 고정 시드 Mock 생성기이며, 실제 API 전환 절차는 [실 API 연동·필드 매핑·복구 설계](data-integration.md)를 따른다.

## 1. 배포 구성

```mermaid
flowchart LR
    user["대시보드 사용자"]
    operator["운영 관리자"]

    subgraph edge["접속 경계"]
        traefik["Traefik<br/>TLS · Host/Path 라우팅"]
    end

    subgraph compose["Docker Compose"]
        subgraph app["Fastify 애플리케이션"]
            admin["운영 콘솔<br/>/admin"]
            looker["Looker 웹 대시보드<br/>/looker"]
            api["관리·재수집·Excel API"]
            collector["Mock 생성기 · 수집 스케줄러<br/>대사 · 재처리 워커"]
            auth["관리자 세션 · Grafana ForwardAuth"]
        end

        grafana["Grafana<br/>5개 관제 대시보드"]

        subgraph postgres["PostgreSQL 16"]
            sourceTables["원본 · 격리 · 실행 이력"]
            domainTables["매출 · 생산 · 할인<br/>지점 · 상품"]
            analyticsViews["조회 전용 분석 뷰"]
        end
    end

    user --> traefik
    operator --> traefik
    traefik -->|"/admin · /looker · API"| admin
    traefik -->|"/grafana"| auth
    auth --> grafana
    admin --> looker
    admin --> api
    api --> domainTables
    collector --> sourceTables
    collector --> domainTables
    grafana -->|"grafanareader<br/>SELECT only"| analyticsViews
    domainTables --> analyticsViews
    sourceTables --> analyticsViews

    postgresVolume[("postgres_data")]
    grafanaVolume[("grafana_data")]
    postgres --- postgresVolume
    grafana --- grafanaVolume
```

로컬 실행에서는 Traefik 없이 앱과 Grafana가 각각 `127.0.0.1`의 포트로 노출된다. 운영 override를 적용하면 Traefik이 동일 도메인의 `/admin`, `/looker`, `/grafana` 경로를 분리하고 TLS를 종료한다. PostgreSQL은 외부에 직접 노출하지 않는다.

앱은 쓰기 계정 `pos_scm`으로 수집·운영 데이터를 처리한다. Grafana는 권한이 제한된 `grafanareader` 계정으로 분석 뷰만 조회하며, 보호 원본 테이블에는 접근하지 않는다.

## 2. 데이터 수집과 활용 흐름

```mermaid
flowchart TD
    timer["10초 Mock 생성<br/>정기 수집 스케줄"] --> mockApi["Mock POS·SCM HTTP API<br/>매출 · 생산 · 할인"]
    bootstrap["최초 기동<br/>최근 90일 데이터 생성"] --> mockApi
    manual["운영자 수동 재수집"] --> queue["재처리 작업"]
    reconcile["시간별 중첩 수집<br/>일별 7일 대사"] --> queue

    mockApi --> adapter["SourceAdapter<br/>페이지 조회 · 표준 계약 변환"]
    queue --> adapter
    adapter --> validation{"스키마·업무 규칙<br/>검증"}

    validation -->|"정상"| transaction["페이지 단위 DB 트랜잭션"]
    validation -->|"불량"| quarantine["quarantined_records"]
    transaction --> raw["raw_records<br/>원본 · SHA-256 해시"]
    transaction --> upsert["멱등 UPSERT<br/>sales · production · discounts"]
    transaction --> checkpoint["sync_checkpoints<br/>마지막 성공 시각"]
    transaction --> history["ingestion_runs<br/>실행 결과 · 실패 분류"]

    upsert --> views["Grafana·Excel 공용<br/>분석 뷰"]
    quarantine --> safeView["민감값을 제외한<br/>운영용 격리 뷰"]
    history --> views
    safeView --> views
    views --> grafana["Grafana 관제"]
    views --> looker["Looker 웹 대시보드"]
    views --> excel["운영 콘솔 Excel 다운로드"]

    transient["429 · 5xx · 네트워크 오류"] --> retry["5/15/45초 기반<br/>jitter 재시도"]
    retry --> adapter
```

증분 수집은 마지막 성공 시각보다 기본 10분 앞선 구간부터 다시 읽는다. 원천 고유 키와 payload 해시를 기준으로 신규·변경·동일 레코드를 구분하므로 중첩 수집과 수동 재수집을 반복해도 업무 레코드가 중복되지 않는다. DB 커밋이 실패하면 체크포인트도 함께 롤백되어 다음 실행에서 같은 구간을 다시 처리한다.

## 3. 주요 구성요소와 책임

| 구성요소 | 책임 | 주요 구현 위치 |
| --- | --- | --- |
| Fastify 애플리케이션 | HTTP 라우팅, 상태 확인, 시작·종료 생명주기 | `src/server.ts` |
| Mock 원천 | 고정 시드 데이터 생성과 POS·SCM HTTP 응답 | `src/mock/`, `src/adapters/mock-http-source.ts` |
| 수집 파이프라인 | 검증, 원본 저장, 정규화 UPSERT, 체크포인트, 재시도 | `src/ingestion/`, `src/db/repositories.ts` |
| 대사·재처리 | 누락 탐지, 자동·수동 재수집, 작업 복구 | `src/ingestion/reconciliation.ts`, `src/reprocessing/service.ts` |
| 운영 콘솔 | 관리자 인증, 수집 현황, 재수집, Excel 출력 | `src/admin/` |
| PostgreSQL | 원본·업무 데이터·실행 이력·분석 뷰 영속화 | `db/migrations/` |
| Grafana | PostgreSQL 분석 뷰 기반 5개 관제 대시보드 | `grafana/` |
| 배포 경계 | 컨테이너 구성, 상태 검사, 영속 볼륨, 운영 라우팅 | `docker-compose.yml`, `compose.traefik.yml` |

## 4. 현재 범위와 확장 경계

- 현재 release는 Mock-only이며 공급사 API 인증이나 vendor adapter가 구현되어 있지 않다.
- 실제 API 전환 시에도 `SourceAdapter` 뒤의 수집·저장·분석 경계를 유지하고, 공급사별 인증·paging·필드 변환은 새 adapter에 격리한다.
- PostgreSQL의 `raw_records`와 `quarantined_records`는 보호 원본이다. Grafana와 관리자 응답에는 허용된 요약만 노출한다.
- 백업·복구, 자격증명 교체와 장애 대응 절차는 [운영 매뉴얼](operations.md)을 따른다.

