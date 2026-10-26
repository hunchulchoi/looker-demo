# Third-Party Software Notices

본 문서는 납품 시점의 `package-lock.json`, `Dockerfile`, `docker-compose.yml`에 기반한 정보성 고지입니다. 라이선스 원문이나 법률 자문을 대체하지 않습니다. 재배포 전에 실제 배포 산출물의 전이 의존성·OS 패키지·Grafana 플러그인을 재스캔하고 각 라이선스 조건을 준수하세요.

## 직접 Node.js 의존성

| 패키지 | lockfile 버전 | 용도 | 라이선스 | 프로젝 |
| --- | ---: | --- | --- | --- |
| exceljs | 4.4.0 | Excel(.xlsx) 보고서 생성 | MIT | <https://github.com/exceljs/exceljs> |
| fastify | 5.12.1 | HTTP 서버 | MIT | <https://fastify.dev/> |
| pg | 8.23.0 | PostgreSQL 클라이언트 | MIT | <https://github.com/brianc/node-postgres> |
| zod | 4.5.4 | 스키마 검증 | MIT | <https://zod.dev/> |

## 직접 개발 의존성

| 패키지 | lockfile 버전 | 용도 | 라이선스 | 프로젝 |
| --- | ---: | --- | --- | --- |
| @types/node | 24.13.3 | Node.js 타입 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped> |
| @types/pg | 8.23.1 | pg 타입 | MIT | <https://github.com/DefinitelyTyped/DefinitelyTyped> |
| tsx | 4.23.13 | TypeScript 실행 도구 | MIT | <https://tsx.is/> |
| typescript | 5.9.3 | TypeScript 컴파일러 | Apache-2.0 | <https://www.typescriptlang.org/> |
| vitest | 3.2.7 | 테스트 러너 | MIT | <https://vitest.dev/> |

`package.json`의 `^` 범위와 실제 lockfile 버전은 다를 수 있으며, 재현·고지 기준은 납품된 `package-lock.json`입니다. 전이 의존성은 lockfile에 고정되어 있으므로 `npm ci`로 재현할 수 있습니다.

## 런타임·컨테이너 구성요소

| 구성요소 | 고정 버전/이미지 | 주요 라이선스 | 공식 정보 |
| --- | --- | --- | --- |
| Node.js | `node:22.23.4-bookworm-slim` | MIT(Node.js), 이미지 내 Debian 패키지별 라이선스 | <https://github.com/nodejs/node/blob/main/LICENSE> |
| PostgreSQL | `postgres:16-bookworm` | PostgreSQL License, 이미지 내 Debian 패키지별 라이선스 | <https://www.postgresql.org/about/licence/> |
| Grafana OSS | `grafana/grafana:13.2.0` | AGPL-3.0 | <https://github.com/grafana/grafana/blob/main/LICENSE> |

Grafana를 수정하거나 네트워크로 제공·재배포할 때의 AGPL-3.0 의무, Docker 이미지 내 패키지 고지, 상표 조건은 배포 형태별로 검토해야 합니다. 본 저장소는 Grafana 소스를 수정하지 않고 프로비저닝 설정과 대시보드 JSON을 제공합니다.

## 라이선스 텍스트·SBOM 확인

- 직접/전이 npm 패키지: `node_modules/<package>/LICENSE*`, 각 `package.json`, `package-lock.json`
- 런타임 이미지: 실제 배포 이미지를 SBOM 스캐너로 점검
- 버전 갱신 시: 이 문서의 버전·라이선스를 lockfile/이미지와 함께 갱신
