#!/bin/sh
# macOS·Linux 설치. 다시 실행하면 의존성과 서비스를 새로 맞춘다. 받은 인자는 aoz install에 넘긴다.
set -eu
cd "$(dirname "$0")"

fail() { printf '%s\n' "$1" >&2; exit 1; }
command -v node >/dev/null 2>&1 || fail 'Node.js 22.18 이상이 필요합니다. https://nodejs.org/ko/download 에서 설치한 뒤 다시 실행하세요.'
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' \
  || fail "Node.js 22.18 이상이 필요합니다. 지금은 $(node --version)입니다. https://nodejs.org/ko/download 에서 새 버전을 설치한 뒤 다시 실행하세요."
command -v npm >/dev/null 2>&1 || fail 'npm이 없습니다. Node.js와 함께 설치한 뒤 다시 실행하세요.'

echo '필요한 패키지를 설치합니다.'
npm ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error
npm link --omit=dev --no-audit --no-fund >/dev/null 2>&1 \
  || echo "aoz 명령은 등록하지 못했습니다(npm 전역 폴더에 쓸 권한이 없음). 대신 node \"$PWD/bin/aoz.mjs\" 로 쓰세요."
exec node bin/aoz.mjs install "$@"
