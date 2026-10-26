# POS·SCM Grafana MVP

POS 매출, SCM 생산, 할인 데이터가 어떻게 자동 수집·복구되고 대시보드로 연결되는지 공급사 API 없이 시연하는 Docker 기반 MVP입니다. 최초 기동 시 최근 90일 샘플을 PostgreSQL에 적재하고, 약 10초마다 새 데이터를 만듭니다. Grafana 5개 대시보드와 수동 재수집 운영 콘솔이 함께 제공됩니다.

> 중요: 현재 데이터는 모두 고정 시드의 Mock 샘플입니다. 실제 경영 판단에 사용하기 전에 공급사 API 어댑터, 필드 매핑, 보안·운영 구성을 확정해야 합니다.

## 1. 준비물

- Docker Engine 24+ 또는 Docker Desktop와 Docker Compose v2
- Bash 4+, `curl`, 표준 Unix `install`/`sed`/`cmp` (`git clone`으로 새 호스트를 복구할 때는 Git도 필요)
- 기본 포트 `3000`, `3001`
- 최소 4 GB 메모리가 있는 로컬 시연 환경

로컬 소스 빌드·테스트를 할 때만 Node.js 22+가 필요합니다. 시연 기동과 비밀번호 생성은 Docker만으로 할 수 있습니다.

## 2. 5분 시작

### 2.1 환경 파일 만들기

```bash
cp .env.example .env
```

`.env`의 다음 값을 서로 다른 난수 비밀번호로 바꾸세요.

- `POSTGRES_PASSWORD`: PostgreSQL 최고 관리자용
- `APP_DB_PASSWORD`: 앱 쓰기 계정용
- `GRAFANA_READER_PASSWORD`: Grafana 조회 전용 DB 계정용
- `GRAFANA_ADMIN_PASSWORD`: Grafana 관리자용

아래 명령은 Docker로 서로 다른 난수 4개를 출력합니다. 각 줄을 위 네 항목에 하나씩 붙여 넣으세요. `.env`는 Git에 포함되지 않습니다.

```bash
docker run --rm node:22.23.4-bookworm-slim node -e 'const {randomBytes}=require("node:crypto");for(let i=0;i<4;i+=1)console.log(randomBytes(36).toString("base64url"))'
```

### 2.2 운영 콘솔 비밀번호 해시 만들기

아래 명령은 터미널 입력을 화면에 표시하지 않고, Compose `.env`가 `$`를 변수로 오해하지 않도록 **작은따옴표까지 포함한 전체 할당문**을 출력합니다.

```bash
read -rsp "운영 콘솔 비밀번호: " ADMIN_PASSWORD && echo
export ADMIN_PASSWORD
docker run --rm -e ADMIN_PASSWORD \
  -v "$PWD/scripts/admin-password-hash.mjs:/tmp/admin-password-hash.mjs:ro" \
  node:22.23.4-bookworm-slim node /tmp/admin-password-hash.mjs
unset ADMIN_PASSWORD
```

출력 예시는 `ADMIN_PASSWORD_HASH='scrypt$...$...'`입니다. `.env`의 기존 `ADMIN_PASSWORD_HASH` 줄을 **출력된 한 줄 전체로 교체**하세요. 따옴표를 제거하거나 `ADMIN_PASSWORD_HASH=` 뒤에 다시 붙이지 않습니다. `docker compose config --quiet`로 구성을 확인한 뒤, 초기 로그인에는 해시가 아닌 방금 입력한 원본 비밀번호를 사용합니다.

### 2.3 기동

```bash
docker compose up -d --build
docker compose ps
```

`postgres`, `app`, `grafana` 세 서비스가 모두 `healthy`가 될 때까지 기다립니다. 초기 90일 적재로 첫 기동은 수십 초 걸릴 수 있습니다.

| 화면 | 주소 | 로그인 |
| --- | --- | --- |
| 앱 상태 | <http://localhost:13000/health> | 없음 |
| 재수집·Excel 운영 콘솔 | <http://localhost:13000/admin> | 2.2에서 입력한 원본 비밀번호 |
| Looker Studio 클라우드 임베드 | <http://localhost:13000/admin#lookerstudio> | 2.2에서 입력한 원본 비밀번호 |
| Looker 웹 대시보드 | <http://localhost:13000/looker> | 없음 (인증 불필요) |
| Grafana 대시보드 | <http://localhost:13001/grafana/> | 없음 (익명 뷰어 기본 활성화) |

Grafana에서 **Dashboards → POS·SCM 관제** 폴더를 열면 통합, 매출, 생산, 할인, 운영 대시보드 5개가 보이며, Looker Studio 웹 대시보드(`/looker`) 및 운영 콘솔 내 Looker Studio 임베드 탭(`/admin#lookerstudio`)에서도 동일한 5대 대시보드를 인터랙티브하게 확인하실 수 있습니다. 자세한 연동 및 명세는 [Looker Studio 가이드](docs/looker-studio-guide.md)를 참고하세요.

### Traefik 운영 배포

기존 `traefik_default` 네트워크가 있는 서버에서는 아래처럼 운영 override를 함께 사용합니다. 루트 URL은 운영 콘솔 로그인 화면으로 리다이렉트되며, `/looker`는 Looker Studio 웹 대시보드, `/grafana`는 Grafana 대시보드로 라우팅됩니다.

```bash
docker compose -f docker-compose.yml -f compose.traefik.yml config --quiet
docker compose -f docker-compose.yml -f compose.traefik.yml up -d --build
```

- 기본 루트: <https://looker-demo.devfor.link/> (→ `/admin` 자동 리다이렉트)
- 데이터 운영 콘솔: <https://looker-demo.devfor.link/admin>
- Looker Studio 클라우드 임베드: <https://looker-demo.devfor.link/admin#lookerstudio>
- Looker 웹 대시보드: <https://looker-demo.devfor.link/looker>
- Grafana 관제 대시보드: <https://looker-demo.devfor.link/grafana>
- PostgreSQL은 외부 네트워크에 직접 노출하지 않고 읽기 전용 뷰 및 터널을 통해 안전하게 중계합니다.
- 직접 확인용 앱·Grafana 포트는 기본적으로 `127.0.0.1`에만 바인딩됩니다.

## 3. 추천 시연 순서

1. Grafana **POS·SCM 통합 관제**에서 기간·지점·상품 카테고리 필터를 바꿔 봅니다.
2. 20초 후 매출 건수가 늘고 대시보드가 10초 주기로 갱신되는지 확인합니다.
3. 운영 콘솔의 **분석 데이터 다운로드**에서 최근 30일·전 지점·전체 카테고리를 선택해 요약·매출·생산·할인 4개 시트가 든 Excel 파일을 받습니다.
4. 운영 콘솔에서 매출·생산·할인 중 하나, 오늘보다 과거인 KST 기간, 지점을 선택해 재수집을 등록합니다.
5. `수신/신규/갱신/동일/격리/실패` 건수와 `정상 완료` 상태를 확인합니다. 같은 범위를 다시 실행해도 고유 원천 키가 중복되지 않습니다.

Excel 다운로드는 Grafana와 동일한 집계 뷰를 사용하며 최대 366일, 시트당 50,000행까지 지원합니다. 한도를 넘으면 기간·지점·카테고리 범위를 줄여 다시 요청합니다.

## 4. 일상 명령

```bash
# 상태
docker compose ps

# 최근 로그
docker compose logs --tail=200 app postgres grafana

# 중지(데이터 보존)
docker compose stop

# 재가동
docker compose up -d

# 백업(기본 ./backups, 30일 보관)
scripts/backup.sh

# Grafana 계정·설정 상태 백업(Grafana만 잠시 중지)
docker compose stop grafana
scripts/grafana-backup.sh
docker compose start grafana
```

`docker compose down` 역시 named volume을 보존하지만, `docker compose down --volumes`는 DB와 Grafana 데이터를 삭제하므로 운영에서 실행하지 마세요. 복구와 장애 대응은 [운영 매뉴얼](docs/operations.md)을 따릅니다.

## 5. 개발·검증

```bash
npm ci
bash tests/live-pg.sh
npm run test:docs
npm run build
bash -n scripts/*.sh tests/*.sh
bash tests/smoke.sh
git diff --check
```

`tests/live-pg.sh`는 격리된 PostgreSQL을 직접 기동해 생략 없는 전체 테스트를 실행합니다. `tests/smoke.sh`는 별도 Compose 프로젝트를 기동해 실제 PostgreSQL 통합, 90일 적재, 증분 추가, 재수집 멱등성, 재기동 복구, Grafana, PostgreSQL·Grafana 상태 백업/복구를 검증한 뒤 자원을 정리합니다.

## 6. 문서 지도

- [시스템 구성도](docs/system-architecture.md)
- [데이터 수집 프로세스](docs/data-collection-process.md)
- [요구사항 및 추적표](docs/requirements.md)
- [실 API 연동·필드 매핑·복구 설계](docs/data-integration.md)
- [배포·재수집·백업·장애 운영 매뉴얼](docs/operations.md)
- [비개발자용 직접 API 연동 설명](docs/non-developer-guide.md)
- [저장·정기 보고 전략](docs/storage-reporting-strategy.md)
- [프로젝트 일정·예산·TCO 가정](docs/project-timeline-and-tco.md)
- [제3자 소프트웨어 고지](THIRD_PARTY_NOTICES.md)

## 7. 납품·소스 인계 범위

인계 대상은 이 저장소의 응용 소스, SQL 마이그레이션, Docker 구성, Grafana 프로비저닝·대시보드 JSON, 테스트, 스크립트, 문서와 Git 이력입니다. 재빌드에 필요한 직접 Node 의존성은 `package-lock.json`, 인프라 이미지 버전은 `Dockerfile`과 `docker-compose.yml`에 고정되어 있습니다.

고객이 제공하는 공급사 API 명세·인증정보·실데이터, 도메인·TLS 인증서, 클라우드 계정은 저장소에 포함하지 않습니다. 제3자 소프트웨어의 권리는 각 라이선스에 따르며, 프로젝트 자체 저작권·이용권 귀속은 체결된 계약을 최우선으로 합니다.

MVP에는 **단일 관리자 기본 로그인**만 포함됩니다. RBAC, Google Workspace SSO, 비상 CSV 업로드, 정기 PDF/이메일 보고서, 외부 알림, HA, 장기 파티셔닝은 후속 확장 범위입니다.
