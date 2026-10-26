# 배포 (devfor.link)

- URL: <https://looker-demo.devfor.link> (Cloudflare Tunnel → Traefik + Let's Encrypt, Sablier scale-to-zero)
- 스택: Portainer `looker-demo` (ID 32, endpoint local/3)
- GitOps — `choihunchul/looker-demo` `refs/heads/main`의 `compose.deploy.yaml`

## 배포 흐름

1. `main`에 코드 push
2. `git tag vX.Y.Z && git push origin vX.Y.Z`
3. Forgejo webhook(`refs/tags/*` push, hook id 30) → `portainer.devfor.link` stack webhook 호출
4. Portainer가 최신 `main`을 pull → `docker compose up`으로 이미지 리빌드·재배포
   (`ForceUpdate`/`ForcePullImage`라 같은 커밋의 태그 재push도 리빌드됨)

태그가 가리키는 커밋이 아니라 **항상 `main` HEAD가 배포**되므로, 태그는 배포 트리거로만 사용한다.
수동 재배포는 Portainer webhook POST 또는 UI의 Pull and redeploy로 가능.
스택 webhook URL의 `<uuid>`는 인증 없는 트리거 — 외부 노출 금지.

## 인프라 경로

```
브라우저 → Cloudflare edge → cloudflared 터널 (51dea0da-…, CNAME은
`cloudflared tunnel route dns`로 생성) → Traefik :443
→ crowdsec-bouncer@file → global-ratelimit@file → sablier-looker-demo@file
→ looker-demo-app-1 (admin 콘솔) / looker-demo-grafana-1 (`/grafana` prefix)
→ 공용 postgres `pos_scm`
```

- Cloudflared: `~/.cloudflared/config.yml` ingress에 `looker-demo.devfor.link →
  https://localhost:443`(`noTLSVerify`). 변경 후 `docker restart cloudflared`.
- Traefik: `~/workspace/conf/traefik/dynamic.yml`에 `sablier-looker-demo`
  미들웨어 등록됨 — 신규 sablier 그룹은 여기에 미들웨어가 없으면 라우터 404.
- Grafana 라우터는 `looker-demo-grafana-auth` forwardAuth(`app:3000/auth/grafana-forward`)
  로 SSO 프록시 헤더(`X-WEBAUTH-USER`)를 주입한다.

## Portainer 스택 환경변수

Stacks > looker-demo > Environment variables에서 관리. `${VAR:?}`는 필수 — 누락 시 배포 즉시 실패.

| 변수 | 필수 | 기본값 | 비고 |
|---|---|---|---|
| `APP_DB_PASSWORD` | O | — | 공용 postgres `pos_scm` 유저 비밀번호 |
| `ADMIN_PASSWORD_HASH` | O | — | `npm run` 해시 CLI(`scripts/admin-password-hash.mjs`)로 생성 |
| `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD` | O | — | Grafana 최고관리자 |
| `GRAFANA_READER_PASSWORD` | O | — | Grafana reader 계정 |
| `POSTGRES_DB` | | `pos_scm` | |
| `MOCK_SEED` | | `pos-scm-demo` | |
| `GENERATION_INTERVAL_MS` | | `10000` | |
| `OVERLAP_MINUTES` | | `10` | |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | | — | Google OAuth, 미설정 시 비활성 |
| `APP_BASE_URL` | | `https://looker-demo.devfor.link` | OAuth redirect base |

주의: 로컬 `.env`의 `APP_HOST_BIND`/`APP_HOST_PORT`/`GRAFANA_HOST_*`는 로컬
포트 바인딩용 — 배포 스택에는 없고 Traefik이 인그레스를 담당한다.
`ADMIN_SECURE_COOKIES`는 배포에서 항상 `"true"`.

주의: Portainer `POST /api/stacks/{id}/git`은 body의 `env`를 통째로 교체한다.
API로 git 설정 변경 시 기존 `Env`를 GET해 그대로 포함할 것.

## 파일

- `compose.deploy.yaml` — Portainer 스택. `image:` 없이 `build:`만 선언(레지스트리 미사용).
  `ports:` 없음 — Traefik만 인그레스. `restart: "no"`는 Sablier stop/start와 충돌하지 않게 하는 의도된 값.
  Portainer checkout은 Portainer 컨테이너 내부 `/data/compose/<id>`에 있어 상대경로
  bind mount는 호스트에 존재하지 않아 실패한다 — 배포용 설정 파일은 이미지에 베이크한다.
- `docker/grafana/Dockerfile` — grafana.ini·provisioning·대시보드를 이미지에 복사.
  `grafana_data` 볼륨은 배포에서 제외(`/var/lib/grafana` 아래 baked 대시보드와 충돌).
  로컬 `docker-compose.yml`은 기존대로 bind mount 사용.
- `docker-compose.yml` + `compose.traefik.yml` — 로컬/수동 배포용 원본. deploy 파일은 둘의 병합본.
- `Dockerfile` — node:22.23.4-bookworm-slim 2단계 (build → runtime).
  컨테이너 시작 시 `dist/db/migrate.js`가 마이그레이션을 실행한다.
- 스택 Env의 `ADMIN_PASSWORD_HASH`는 `scrypt$<salt>$<hash>` 형태라 Portainer가
  env-file로 주입할 때 `$`가 변수 인터폴레이션된다 — 값의 `$`를 `$$`로 이스케이프해 저장.

## 검증

```bash
docker logs portainer --since 10m | grep -i looker   # 빌드/재생성 확인
docker ps | grep looker-demo                          # 컨테이너 상태
curl -I https://looker-demo.devfor.link/             # sablier가 멈춘 상태면 wakeup 페이지 먼저 반환
```

## 변경 이력

- 2026-10-08 스택 신규 배포. `looker-demo.devfor.link` cloudflared ingress·DNS CNAME 추가.
  Forgejo webhook(태그 push) → Portainer 스택 webhook 자동 리빌드 연결.
