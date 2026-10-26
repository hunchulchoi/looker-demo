# 배포·재수집·백업·장애 운영 매뉴얼

## 1. 운영 기준

- 모든 명령은 `docker-compose.yml`이 있는 저장소 최상위에서 실행한다.
- 운영 호스트에는 Docker Engine/Compose v2, Git, Bash 4+, `curl`, 표준 Unix `install`/`sed`/`cmp`가 필요하다. 호스트 Node.js/npm은 필요하지 않다.
- 실서버에서는 `.env` 권한을 최소화하고, 비밀은 조직 secret manager로 이전한다.
- TLS 리버스 프록시 뒤에서 `ADMIN_SECURE_COOKIES=true`로 운영한다. 현 Compose의 직접 포트 노출은 로컬/MVP용이다.
- 이 MVP의 외부 페이지·SMS·메신저 알림은 미구현이므로 운영 담당자가 Grafana 운영 대시보드와 로그를 점검한다.

## 2. 기동·중지·상태·로그

```bash
# 구성 검증
docker compose config --quiet

# 최초/변경 배포
docker compose up -d --build

# 상태
docker compose ps
curl --fail http://localhost:3000/health
curl --fail http://localhost:3001/api/health

# 전체/개별 로그
docker compose logs --tail=200 app postgres grafana
docker compose logs --since=30m app
docker compose logs -f app

# 데이터를 보존하고 중지/재가동
docker compose stop
docker compose up -d
```

`docker compose down --volumes`는 영구 데이터를 삭제하므로 정상 운영 절차에 포함하지 않는다.

### 정상 기준

- `docker compose ps`: 3개 서비스 `healthy`
- `/health`: `{"status":"ok"}`; 초기 적재 중은 HTTP 503 `initializing`
- Grafana 운영 대시보드: 최종 성공, 데이터 시각, 연속 실패, 미해결 실패/격리/대사/수동 작업 확인

## 3. 수동 재수집

### 화면

1. <http://localhost:3000/admin>에 접속해 원본 관리자 비밀번호로 로그인한다.
2. 자료형(`전체/매출/생산/할인`), KST 시작·종료, 지점을 선택한다. 종료는 현재보다 미래일 수 없다.
3. 31일 초과 기간은 31일 이하 작업으로 자동 분할된다.
4. 상태와 `수신/신규/갱신/동일/격리/실패` 건수를 확인한다. 격리/실패가 1 이상이면 오류 상세를 확인한다.
5. `FAILED`/`PARTIAL` 작업은 원인을 해결한 후 **실패 작업 재실행**을 누른다. 실행 중 작업은 현재 페이지 트랜잭션 완료 후 취소된다.

재수집은 기존 행을 삭제하지 않고 자동 수집과 같은 UPSERT 경로를 쓴다.

### API/curl

```bash
COOKIE_JAR=/tmp/pos-scm-admin-cookie.txt
read -rsp "운영 콘솔 비밀번호: " ADMIN_PASSWORD && echo
export ADMIN_PASSWORD
docker run --rm -i -e ADMIN_PASSWORD node:22.23.4-bookworm-slim \
  node -e 'process.stdout.write(JSON.stringify({password:process.env.ADMIN_PASSWORD}))' | \
  curl --fail --silent --show-error -c "$COOKIE_JAR" \
    -H 'content-type: application/json' --data-binary @- \
    http://localhost:3000/admin/login
unset ADMIN_PASSWORD

curl --fail --silent --show-error -b "$COOKIE_JAR" \
  -H 'content-type: application/json' \
  -d '{"type":"sales","from":"2026-08-30T00:00:00+09:00","to":"2026-08-31T23:59:59+09:00","storeId":"all"}' \
  http://localhost:3000/admin/api/reprocessing

curl --fail --silent --show-error -b "$COOKIE_JAR" \
  'http://localhost:3000/admin/api/reprocessing?limit=20'

curl --fail --silent --show-error -b "$COOKIE_JAR" -X POST \
  http://localhost:3000/admin/api/reprocessing/JOB_ID/retry

curl --fail --silent --show-error -b "$COOKIE_JAR" -X POST \
  http://localhost:3000/admin/api/reprocessing/JOB_ID/cancel

curl --fail --silent --show-error -b "$COOKIE_JAR" -X POST \
  http://localhost:3000/admin/logout
rm -f "$COOKIE_JAR"
```

실제 비밀번호를 명령 이력에 남기지 말고, 운영 자동화에서는 secret store에서 body를 주입한다. `/tmp` cookie file은 사용 후 삭제한다. 위 예시의 `JOB_ID`는 목록/생성 응답의 숫자 ID로 바꾼다.

### 분석 데이터 Excel 다운로드

1. `/admin`의 **분석 데이터 다운로드**에서 데이터 종류, KST 시작·종료일, 지점, 카테고리를 선택한다.
2. **분석 데이터 Excel 다운로드**를 누르면 전체 선택 시 `요약/매출/생산/할인` 4개 시트를, 개별 선택 시 해당 시트만 받는다.
3. 파일은 Grafana와 동일한 집계 뷰만 포함한다. 원본 payload, 격리 원문, 인증정보는 포함하지 않는다.

서버는 최대 366일과 시트당 50,000행을 강제한다. HTTP `413 EXPORT_TOO_LARGE`가 나오면 기간을 줄이거나 지점·카테고리를 좁힌다. `400 INVALID_EXPORT_REQUEST`는 날짜 역전·미래 종료일·허용되지 않은 필터를 확인한다. 성공·거부·실패 요청은 `audit_logs.action = 'ANALYTICS_EXPORT'`로 기록되며 파일 내용은 감사 로그에 남기지 않는다.

로그인 curl에서 만든 cookie jar를 그대로 사용한 수동 확인 예시:

```bash
curl --fail --silent --show-error -b "$COOKIE_JAR" \
  -o pos-scm-analysis.xlsx \
  'http://localhost:3000/admin/api/export.xlsx?from=2026-08-01&to=2026-08-31&type=all&storeId=store-gangnam&category=%EC%BB%A4%ED%94%BC'
```

## 4. 백업

```bash
# 기본: ./backups, 30일 초과 파일 삭제
scripts/backup.sh

# 별도 경로, 14일 보관
BACKUP_DIR=/srv/pos-scm-backups BACKUP_RETENTION_DAYS=14 scripts/backup.sh
```

스크립트는 `pg_dump --format=custom --compress=6`을 쓰고 최종 파일 경로를 출력한다. 권장:

- 매일 1회 + 배포/실 API 전환 직전 추가 백업
- 서버와 장애 도메인이 다른 암호화 저장소로 복제
- 백업 파일 크기·종료코드·SHA-256·보관 삭제 결과 기록
- 월 1회 새 DB 이름으로 복구 훈련

### Grafana 상태 백업

프로비저닝 대시보드·datasource 정의는 Git에서 재생성되지만, Grafana 사용자·조직·설정은 `grafana_data` volume의 SQLite 상태에 있다. PostgreSQL 백업만으로는 이 상태가 복구되지 않는다. 일관된 Grafana 상태 백업을 위해 Grafana만 잠시 중지한다. 스크립트는 `grafana.db`와 선택적인 writable data만 보관하고, 읽기 전용으로 bind mount된 대시보드 JSON은 Git을 복구 원본으로 둔다.

```bash
docker compose stop grafana
GRAFANA_BACKUP_DIR=./backups/grafana GRAFANA_BACKUP_RETENTION_DAYS=30 scripts/grafana-backup.sh
docker compose start grafana
curl --fail http://localhost:3001/api/health
```

Grafana 상태 복구는 운영 Grafana가 중지된 상태와 명시적인 `--confirm`을 요구한다. 복구 전 현재 상태를 한 번 더 백업한다. backup 당시 값과 다른 새 credential을 승인받아 secret manager와 `.env`의 `GRAFANA_ADMIN_PASSWORD`에 먼저 기록하고, 같은 값을 아래 prompt에 입력한다.

```bash
docker compose stop grafana
scripts/grafana-restore.sh --confirm ./backups/grafana/grafana_YYYYMMDDTHHMMSSZ_PID.tar.gz
read -rsp "승인된 새 Grafana 관리자 비밀번호: " GRAFANA_NEW_ADMIN_PASSWORD && echo
export GRAFANA_NEW_ADMIN_PASSWORD
scripts/grafana-reset-admin.sh
docker compose start grafana
curl --fail http://localhost:3001/api/health
curl --fail --user "$GRAFANA_ADMIN_USER:$GRAFANA_NEW_ADMIN_PASSWORD" \
  http://localhost:3001/api/user
unset GRAFANA_NEW_ADMIN_PASSWORD
```

복구 archive의 `grafana.db`가 기존 관리자 password hash도 복원하므로 `.env`의 새 `GRAFANA_ADMIN_PASSWORD` 값(container의 `GF_SECURITY_ADMIN_PASSWORD`)만으로는 비밀번호가 바뀌지 않는다. 위 스크립트는 중지된 volume을 공식 Grafana CLI로 갱신한다. maintenance container는 `--rm`으로 제거되지만 실행 중 Docker 관리자에게는 secret 환경변수/CLI 인자가 보일 수 있으므로 승인된 단독 변경 창구에서 실행하고 터미널 transcript·디버그 로그를 남기지 않는다.

## 5. 복구

`restore.sh`는 실수 방지를 위해 `--confirm`, 유효한 custom archive, **존재하지 않는 새 DB 이름**을 요구한다. 현재 운영 DB 위에 덮어쓰지 않는다.

```bash
scripts/restore.sh --confirm ./backups/pos_scm_YYYYMMDDTHHMMSSZ_PID.dump pos_scm_restore_yyyymmdd

docker compose exec -T postgres psql -U postgres -d pos_scm_restore_yyyymmdd \
  -c 'select count(*) from sales'
```

복구 검증 후 운영 전환은 별도 변경 창구에서 한다. 현 Compose의 `POSTGRES_DB`를 복구 DB로 바꾸어 앱·Grafana를 재생성하는 방식이나, 검증된 dump를 새 운영 DB에 복구하는 방식을 선택한다. 전환 전에 기존 DB 백업과 rollback 시점을 기록한다.

### 새 호스트 전체 복구·전환·rollback 순서

아래는 소스, 구성·secret, PostgreSQL, Grafana, health, 전환 순서를 빠뜨리지 않기 위한 실행 예다. 값은 승인된 배포 기록과 secret manager에서 가져오며 예시 비밀번호를 운영에 쓰지 않는다. 새 호스트의 빈 전용 경로에서만 실행한다.

```bash
export DEPLOY_ROOT=/srv/pos-scm
export REPOSITORY_URL=https://example.invalid/approved/pos-scm.git
export RELEASE_COMMIT=REPLACE_WITH_APPROVED_COMMIT_SHA
export PREVIOUS_RELEASE_COMMIT=REPLACE_WITH_PREVIOUS_COMMIT_SHA
export PG_BACKUP=/srv/recovery/pos_scm_YYYYMMDDTHHMMSSZ_PID.dump
export GRAFANA_BACKUP=/srv/recovery/grafana_YYYYMMDDTHHMMSSZ_PID.tar.gz
export RESTORED_DATABASE=pos_scm_restore_yyyymmdd
export SERVICE_HOST=pos-scm.example.com
export NEW_HOST_IP=192.0.2.20
export OLD_HOST_IP=192.0.2.10

install -d -m 700 "$DEPLOY_ROOT"
test ! -e "$DEPLOY_ROOT/release"
git clone "$REPOSITORY_URL" "$DEPLOY_ROOT/release"
cd "$DEPLOY_ROOT/release"
git switch --detach "$RELEASE_COMMIT"
cp .env.example .env
chmod 600 .env
```

이 시점에 secret manager의 새 `POSTGRES_PASSWORD`, `APP_DB_PASSWORD`, `GRAFANA_READER_PASSWORD`, `ADMIN_PASSWORD_HASH`, `GRAFANA_ADMIN_PASSWORD`를 `.env`에 입력한다. 값이 채워지기 전에는 서비스를 기동하지 않는다. 그 다음 구성과 두 archive를 검증하고 PostgreSQL을 먼저 복구한다.

```bash
docker compose config --quiet
test -r "$PG_BACKUP" -a -s "$PG_BACKUP"
test -r "$GRAFANA_BACKUP" -a -s "$GRAFANA_BACKUP"
docker compose up -d postgres --wait
scripts/restore.sh --confirm "$PG_BACKUP" "$RESTORED_DATABASE"
sed -i "s/^POSTGRES_DB=.*/POSTGRES_DB=$RESTORED_DATABASE/" .env
grep -Fx "POSTGRES_DB=$RESTORED_DATABASE" .env
unset POSTGRES_DB
```

복구 DB 선택은 현재 shell의 `export`에만 두지 않는다. 위처럼 권한이 제한된 `.env`에 먼저 영구 반영하고 확인한 뒤 shell override를 지워야 재부팅·새 로그인·Compose 재생성 뒤에도 앱과 Grafana가 같은 DB를 선택한다.

Grafana는 아직 시작하지 않은 상태에서 상태를 복구한다. backup 당시 값과 다른 새 credential을 승인받아 secret manager와 `.env`의 `GRAFANA_ADMIN_PASSWORD`에 먼저 기록하고, 같은 값을 prompt에 입력한다. 이어 앱·Grafana를 빌드해 세 서비스 health와 복구 DB를 검증한다.

```bash
scripts/grafana-restore.sh --confirm "$GRAFANA_BACKUP"
read -rsp "승인된 새 Grafana 관리자 비밀번호: " GRAFANA_NEW_ADMIN_PASSWORD && echo
export GRAFANA_NEW_ADMIN_PASSWORD
scripts/grafana-reset-admin.sh
docker compose up -d --build --wait
docker compose ps
docker compose exec -T postgres psql -U postgres -d "$RESTORED_DATABASE" -c 'select count(*) from sales'
curl --fail http://localhost:3000/health
curl --fail http://localhost:3001/api/health
curl --fail --user "$GRAFANA_ADMIN_USER:$GRAFANA_NEW_ADMIN_PASSWORD" \
  http://localhost:3001/api/user
unset GRAFANA_NEW_ADMIN_PASSWORD
```

restore 후 CLI reset을 생략하면 새 호스트 `.env` 비밀번호가 아니라 archive에 있던 과거 비밀번호가 계속 유효하다.

TLS/LB/DNS는 이 저장소가 소유하지 않으므로 실제 route 변경 명령은 조직의 승인된 네트워크 runbook을 사용한다. 변경 전에는 운영 hostname을 새 IP로만 해석해 사전 검증하고, 승인자가 route를 바꾼 직후 일반 hostname을 확인한다.

```bash
curl --fail --resolve "$SERVICE_HOST:443:$NEW_HOST_IP" "https://$SERVICE_HOST/health"
# 여기서 승인된 조직 TLS/LB/DNS runbook으로 NEW_HOST_IP에 전환
curl --fail "https://$SERVICE_HOST/health"
```

전환 검증이 실패하면 먼저 같은 승인 runbook으로 route를 `OLD_HOST_IP`에 되돌린다. 데이터 볼륨이나 새 호스트 파일을 삭제하지 않으며, 직전 호스트가 정상인지 확인한다. 새 호스트의 코드만 직전 release로 점검해야 할 때에는 다음처럼 데이터 보존 상태로 재생성한다.

```bash
# 승인된 조직 TLS/LB/DNS runbook으로 OLD_HOST_IP에 rollback한 직후
curl --fail --resolve "$SERVICE_HOST:443:$OLD_HOST_IP" "https://$SERVICE_HOST/health"
git switch --detach "$PREVIOUS_RELEASE_COMMIT"
docker compose up -d --build --wait
curl --fail http://localhost:3000/health
```

DB까지 rollback해야 한다면 새 호스트의 앱·Grafana를 중지하고, 전환 전 PostgreSQL dump를 **다른 새 DB 이름**으로 `scripts/restore.sh --confirm` 복구한 뒤 `.env`의 `POSTGRES_DB`를 그 이름으로 영구 변경하고 `grep -Fx`로 확인한다. shell의 `POSTGRES_DB`는 `unset`한 뒤 Compose를 재생성한다. Grafana도 전환 전 archive로 `scripts/grafana-restore.sh --confirm` 복구한다. 운영 DB 또는 volume을 덮어쓰거나 삭제하지 않는다.

이 절차는 같은 source adapter release의 새 호스트 복구용이다. Mock → 실 API 첫 전환 rollback에는 직전 Mock release를 vendor 데이터가 기록된 DB에 절대 연결하지 않는다. [실 API 연동 가이드의 격리 DB 전환·rollback](data-integration.md#6-mock-실-api-어댑터-교체-절차)에 따라 pre-cutover dump의 새 clone과 pre-cutover config/Grafana만 사용하고, 실패 vendor 기간 데이터는 별도로 격리한다.

## 6. 관리자 비밀번호 변경

1. README 2.2 명령으로 새 `ADMIN_PASSWORD_HASH`를 만든다.
2. `.env`의 해시를 교체한다.
3. 앱만 재생성한다.

```bash
docker compose up -d --no-deps --force-recreate app
curl --fail http://localhost:3000/health
```

세션은 앱 메모리에 8시간 보관되므로 재생성 시 모든 기존 세션이 종료된다. 이전 비밀번호 로그인 실패와 새 비밀번호 성공을 확인한다.

## 7. Grafana 계정·데이터소스 관리

- Grafana 초기 관리자는 `.env`의 `GRAFANA_ADMIN_USER/PASSWORD`로 생성된다. 이 환경변수는 **최초 생성 시** 영향이 크므로, 기동 후에는 Grafana UI의 Administration → Users and access에서 변경한다.
- 관리자는 개인별 계정을 발급하고 공유 계정을 피한다. 최소 권한(Viewer/Editor/Admin)을 적용한다.
- DB 데이터소스는 `grafanareader`를 사용하며 적재 테이블 직접 조회가 금지되어 있다. `GRAFANA_READER_PASSWORD`를 교체하면 DB role과 `.env`를 함께 변경하고 Grafana를 재생성한다.
- 프로비저닝된 대시보드는 `allowUiUpdates: false`다. 영구 변경은 `grafana/dashboards/*.json`에 반영하고 Git 리뷰·테스트 후 배포한다.

### PostgreSQL 앱·조회 역할 비밀번호 교체

아래 순서는 URL 구분자가 없는 `base64url` 새 비밀번호를 생성해 DB role과 `.env`를 같은 변경 창구에서 갱신한다. 먼저 앱 role을 바꾸고 앱을 재생성·검증한 뒤, 조회 role을 바꾸고 Grafana를 재생성·검증한다. 중간 실패 시 다음 role로 진행하지 않고 기존 컨테이너와 승인된 직전 secret으로 복구한다.

```bash
cp .env .env.before-role-rotation
chmod 600 .env .env.before-role-rotation

NEW_APP_DB_PASSWORD="$(docker run --rm node:22.23.4-bookworm-slim node -e 'process.stdout.write(require("node:crypto").randomBytes(36).toString("base64url"))')"
export NEW_APP_DB_PASSWORD
docker compose exec -T postgres psql -U postgres -d "$POSTGRES_DB" \
  --set=app_password="$NEW_APP_DB_PASSWORD" <<'SQL'
SELECT format('ALTER ROLE pos_scm PASSWORD %L', :'app_password') \gexec
SQL
sed -i "s|^APP_DB_PASSWORD=.*|APP_DB_PASSWORD=$NEW_APP_DB_PASSWORD|" .env
grep -q '^APP_DB_PASSWORD=.' .env
unset APP_DB_PASSWORD
docker compose up -d --no-deps --force-recreate app
curl --fail http://localhost:3000/health
unset NEW_APP_DB_PASSWORD

NEW_GRAFANA_READER_PASSWORD="$(docker run --rm node:22.23.4-bookworm-slim node -e 'process.stdout.write(require("node:crypto").randomBytes(36).toString("base64url"))')"
export NEW_GRAFANA_READER_PASSWORD
docker compose exec -T postgres psql -U postgres -d "$POSTGRES_DB" \
  --set=reader_password="$NEW_GRAFANA_READER_PASSWORD" <<'SQL'
SELECT format('ALTER ROLE grafanareader PASSWORD %L', :'reader_password') \gexec
SQL
sed -i "s|^GRAFANA_READER_PASSWORD=.*|GRAFANA_READER_PASSWORD=$NEW_GRAFANA_READER_PASSWORD|" .env
grep -q '^GRAFANA_READER_PASSWORD=.' .env
unset GRAFANA_READER_PASSWORD
docker compose up -d --no-deps --force-recreate grafana
curl --fail http://localhost:3001/api/datasources/uid/pos-scm-postgres/health
unset NEW_GRAFANA_READER_PASSWORD
```

두 새 값을 조직 secret manager에도 같은 시점에 반영하고 `.env.before-role-rotation`은 검증이 끝난 뒤 조직의 비밀파일 폐기 절차로 제거한다. 명령에 `set -x`를 사용하거나 terminal transcript에 값을 남기지 않는다.

## 8. 장애 대응표

| 증상 | 1차 확인 | 조치 | 복구 확인/에스컬레이션 |
| --- | --- | --- | --- |
| `/health` 503 지속 | `docker compose logs app postgres`, DB health | DB 용량/인증/마이그레이션 오류 해결 후 app 재시작 | 90일 coverage 확인; 초기 적재가 3회 실패하면 개발자 |
| PostgreSQL `unhealthy` | `docker compose logs postgres`, disk | 디스크 확보, secret/volume 확인; 원본 볼륨 삭제 금지 | `pg_isready`; 손상 시 최신 검증 backup을 새 DB에 복구 |
| Grafana 대시보드 빈 화면 | Grafana datasource health, app/DB health, 기간 필터 | `grafanareader` 비밀번호·view grant·`POSTGRES_DB` 확인, Grafana 재생성 | `/api/datasources/uid/pos-scm-postgres/health`; 지속 시 DB/Grafana 담당 |
| `수집 지연` | 운영 dashboard, `ingestion_runs`, app log | 공급사 health/rate limit 확인, 자동 재시도 대기, 필요 시 영향 기간 수동 재수집 | 최종 성공/데이터 시각 회복; 3회 연속 실패나 SLA 초과 시 공급사 |
| 401/403 | app log의 오류 유형, 키 만료 | secret 교체, clock skew/IP allowlist 확인, app 재생성 | 작은 조회 성공 후 누락 기간 재수집; 바로 보안/공급사 |
| 429/5xx/타임아웃 | `ingestion_failures`/log, Retry-After | 자동 backoff 유지, 대량 수동 작업 중지, 공급사 상태 확인 | 체크포인트·건수 회복; 재시도 소진 시 공급사 |
| 스키마/필수 필드 변경 | 격리 사유·샌드박스 응답 | 무분별 재시도 금지, 어댑터/매핑/테스트 수정 | 표본+과거 기간 재수집·대사; 공급사+개발자 |
| 격리 증가 | 운영 콘솔/Grafana sanitized 메타데이터 | 원본 접근권한을 제한하고 유형별 원인 수정 | 해당 기간 재수집; 개인정보 노출 의심 시 보안 즉시 통보 |
| 대사 불일치 | `reconciliation_results`, AUTO 작업 | 자동 재수집 종료 대기 후 다시 대사 | 반복 불일치는 매핑/취소 규칙 재검토 |
| 수동 작업 `FAILED/PARTIAL` | 작업 상세·연결 ingestion failure | 원인 해결 후 retry; 같은 범위 동시 실행 금지 | 6개 counter와 최종 상태 확인 |
| 중복 KPI 의심 | unique key 중복 SQL, 취소/환불 표본 | 원본 삭제 금지, 백업, 대사·SQL 뷰 검토 | smoke의 duplicate 0 + 업무 합계 대사; 개발/데이터 담당 |
| 디스크 부족 | `df -h`, DB/Grafana 로그, backup 크기 | 로그/백업 보존 조정, 디스크 확장; DB 파일 수동 삭제 금지 | backup 성공, DB health, 신규 수집 확인 |

## 9. 정기 점검

| 주기 | 점검 |
| --- | --- |
| 매일 | 3 서비스 health, 지연/연속 실패/격리/대사, backup 성공 |
| 매주 | 수동 재수집 표본, 용량 추이, 미해결 failure/quarantine, 접근 계정 |
| 매월 | 새 DB 복구 훈련, secret/이미지/의존성 갱신 검토, 보존정책·RTO/RPO 적합성 |
