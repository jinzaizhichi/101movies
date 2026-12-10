#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TMDB_KEY=$(pass show tmdb/api-key | head -n 1 | tr -d '\r\n')
VOD_COMPACT=$(pass show 101movies/VOD_SITES_JSON | python3 -c 'import sys, json; print(json.dumps(json.load(sys.stdin), ensure_ascii=False, separators=(",", ":")))')

if [ -z "$TMDB_KEY" ] || [ -z "$VOD_COMPACT" ]; then
  echo "❌ 从 pass 读取 tmdb/api-key 或 101movies/VOD_SITES_JSON 失败" >&2
  exit 1
fi

cat << ENVEOF > .env.local
TMDB_API_KEY=${TMDB_KEY}
VOD_SITES_JSON='${VOD_COMPACT}'
ENVEOF

cp .env.local .dev.vars

if [ -f .gitignore ]; then
  grep -qxE '\.env\.local|\.env\*' .gitignore || printf '\n.env.local\n' >> .gitignore
  grep -qxF '.dev.vars' .gitignore || printf '.dev.vars\n' >> .gitignore
fi

echo "✅ 已从 pass 同步生成 .env.local 与 .dev.vars（包含键：$(cut -d= -f1 .env.local | paste -sd ', ' -)）"
