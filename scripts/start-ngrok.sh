#!/usr/bin/env bash
set -Eeuo pipefail

# ngrok PostgreSQL TCP 터널 기동 스크립트

NETWORK_NAME="${COMPOSE_PROJECT_NAME:-production}_default"

# .env 파일이 있으면 로드
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

NGROK_AUTHTOKEN="${NGROK_AUTHTOKEN:-${NGROK_AUTH_TOKEN:-}}"

if [ -z "${NGROK_AUTHTOKEN}" ]; then
  if [ -n "${1:-}" ]; then
    NGROK_AUTHTOKEN="$1"
  else
    read -rsp "ngrok Authtoken을 입력하세요 (https://dashboard.ngrok.com/get-started/your-authtoken): " NGROK_AUTHTOKEN && echo
  fi
fi

if [ -z "${NGROK_AUTHTOKEN}" ]; then
  echo "❌ 오류: ngrok Authtoken이 입력되지 않았습니다."
  echo "👉 https://dashboard.ngrok.com/get-started/your-authtoken 에서 무료 토큰을 복사해 사용하세요."
  exit 1
fi

# 기존 ngrok 컨테이너가 있으면 정리
docker rm -f ngrok-postgres 2>/dev/null || true

echo "🚀 ngrok PostgreSQL 터널을 시작합니다..."
docker run -d --name ngrok-postgres \
  --network "${NETWORK_NAME}" \
  -p 127.0.0.1:4040:4040 \
  -e NGROK_AUTHTOKEN="${NGROK_AUTHTOKEN}" \
  ngrok/ngrok:latest tcp postgres:5432 >/dev/null

sleep 3

TUNNEL_INFO=$(curl -s http://127.0.0.1:4040/api/tunnels 2>/dev/null || true)

if [ -n "${TUNNEL_INFO}" ]; then
  node -e "
    try {
      const info = JSON.parse(process.argv[1]);
      const tunnel = info.tunnels && info.tunnels.find(t => t.proto === 'tcp');
      if (tunnel) {
        const url = tunnel.public_url.replace('tcp://', '');
        const [host, port] = url.split(':');
        console.log('==================================================');
        console.log('✅ PostgreSQL ngrok 터널 주소 발급 성공!');
        console.log('--------------------------------------------------');
        console.log('• 전체 주소 : ' + tunnel.public_url);
        console.log('• 호스트 이름: ' + host);
        console.log('• 포트 번호  : ' + port);
        console.log('--------------------------------------------------');
        console.log('📌 Looker Studio 연결 정보');
        console.log('• 호스트     : ' + host);
        console.log('• 포트       : ' + port);
        console.log('• 데이터베이스: pos_scm');
        console.log('• 사용자 이름: looker_reader');
        console.log('• 비밀번호   : looker-demo-reader-2026 (또는 설정한 비밀번호)');
        console.log('==================================================');
      } else {
        console.log('⚠️ 터널 정보를 가져오지 못했습니다. docker logs ngrok-postgres를 확인하세요.');
      }
    } catch(e) {
      console.log('⚠️ 파싱 오류: ' + e.message);
    }
  " "${TUNNEL_INFO}"
else
  echo "❌ ngrok 기동 실패. 로그를 확인하세요:"
  docker logs ngrok-postgres
fi
