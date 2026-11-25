#!/usr/bin/env bash
# llama.cpp の llama-server（公式のビルド済み・版を固定）を取ってくる。
#   pnpm llama                     → native/llama/ に置く（ソースから動かすとき、サーバーはここを使う）
#   scripts/fetch-llama.sh <dir>   → <dir> に置く（配布用の .app を作るとき）
# llama.cpp は MIT License。LICENSE も一緒に置く。
set -euo pipefail
cd "$(dirname "$0")/.."
LLAMA_BUILD="${LLAMA_BUILD:-b12405}"
ARCH="$(uname -m)"; [ "$ARCH" = "x86_64" ] && ARCH=x64
DEST="${1:-native/llama}"
CACHE="${HOME}/.cache/yamagara-build/llama-${LLAMA_BUILD}"
SRC="$CACHE/llama-${LLAMA_BUILD}"
if [ ! -x "$SRC/llama-server" ]; then
  mkdir -p "$CACHE"
  curl -fL "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/llama-${LLAMA_BUILD}-bin-macos-${ARCH}.tar.gz" | tar -xz -C "$CACHE"
fi
mkdir -p "$DEST"
cp "$SRC/llama-server" "$SRC/LICENSE" "$DEST/"
cp -P "$SRC"/*.dylib "$DEST/"
"$DEST/llama-server" --version >/dev/null 2>&1 || { echo "llama-server が動きません"; exit 1; }
echo "llama-server (${LLAMA_BUILD}) → $DEST"
