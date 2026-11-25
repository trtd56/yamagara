#!/usr/bin/env bash
# 配布用の Yamagara.app / .dmg を作る（開発ツールのない人がそのまま入れられる形）。
# 同梱するもの：Node 本体（公式ビルド）、まとめたサーバー、ネイティブ依存（better-sqlite3 / transformers.js）、
# web/dist、Swift ヘルパー（native/bin）。モデル類は同梱せず、初回起動時に画面から取る。
# 署名：SIGN_IDENTITY があればそれで署名、なければアドホック署名（公証はしない。送信もしない）。
set -euo pipefail
cd "$(dirname "$0")/.."
NODE_VERSION="${NODE_VERSION:-22.21.1}"
ARCH="$(uname -m)"; [ "$ARCH" = "x86_64" ] && ARCH=x64
STAGE="dist-runtime"
CACHE="${HOME}/.cache/yamagara-build"

rm -rf "$STAGE"; mkdir -p "$STAGE/server" "$STAGE/native/bin" "$STAGE/web" "$CACHE"

# 1) Node 本体：Homebrew の node は外部の dylib に依存するので、公式の単体ビルドを使う
NODE_DIR="$CACHE/node-v${NODE_VERSION}-darwin-${ARCH}"
if [ ! -x "$NODE_DIR/bin/node" ]; then
  curl -fL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-${ARCH}.tar.gz" | tar -xz -C "$CACHE"
fi
cp "$NODE_DIR/bin/node" "$STAGE/node"

# 1b) llama.cpp（llama-server と dylib）。公式のビルド済みを版を固定して使う
LLAMA_BUILD="${LLAMA_BUILD:-b12405}"
LLAMA_DIR="$CACHE/llama-${LLAMA_BUILD}"
if [ ! -x "$LLAMA_DIR/llama-${LLAMA_BUILD}/llama-server" ]; then
  mkdir -p "$LLAMA_DIR"
  curl -fL "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/llama-${LLAMA_BUILD}-bin-macos-${ARCH}.tar.gz" | tar -xz -C "$LLAMA_DIR"
fi
mkdir -p "$STAGE/llama"
cp "$LLAMA_DIR/llama-${LLAMA_BUILD}/llama-server" "$LLAMA_DIR/llama-${LLAMA_BUILD}/LICENSE" "$STAGE/llama/"
cp -P "$LLAMA_DIR/llama-${LLAMA_BUILD}"/*.dylib "$STAGE/llama/"
"$STAGE/llama/llama-server" --version >/dev/null 2>&1 || { echo "llama-server が動きません"; exit 1; }

# 2) Swift ヘルパーと UI
pnpm build
cp native/bin/audiocap native/bin/diarize native/bin/speechtx "$STAGE/native/bin/"
cp -R web/dist "$STAGE/web/dist"

# 3) サーバー（1 ファイル）と、外に残したネイティブ依存。better-sqlite3 は同梱する Node と同じ版で入れる
node scripts/bundle-server.mjs "$STAGE/server/index.mjs"
node -e '
const p = require("./package.json");
const pick = ["better-sqlite3", "@huggingface/transformers"];
const deps = Object.fromEntries(pick.map((k) => [k, p.dependencies[k]]));
require("fs").writeFileSync(process.argv[1], JSON.stringify({ name: "yamagara-runtime", private: true, type: "module", dependencies: deps, pnpm: { onlyBuiltDependencies: ["better-sqlite3", "onnxruntime-node", "sharp"] } }, null, 2));
' "$STAGE/package.json"
( cd "$STAGE" && PATH="$NODE_DIR/bin:$PATH" pnpm install --prod --config.node-linker=hoisted --ignore-workspace )
"$STAGE/node" -e 'require("'"$PWD/$STAGE"'/node_modules/better-sqlite3")(":memory:").close()' \
  || { echo "better-sqlite3 が同梱の Node で読み込めません"; exit 1; }

# 4) .app と .dmg（Resources/runtime に同梱物を入れる）
pnpm tauri build --config src-tauri/tauri.dist.conf.json

APP="src-tauri/target/release/bundle/macos/Yamagara.app"
# 5) 署名：同梱した実行ファイル・ネイティブモジュールも含めて内側から署名する
ID="${SIGN_IDENTITY:--}"
OPTS=(--force --timestamp=none --sign "$ID")
[ "$ID" != "-" ] && OPTS=(--force --timestamp --options runtime --entitlements src-tauri/entitlements.plist --sign "$ID")
find "$APP/Contents/Resources/runtime" -type f \( -name "*.node" -o -name "*.dylib" -o -perm -u+x \) -print0 \
  | while IFS= read -r -d '' f; do file "$f" | grep -q Mach-O && codesign "${OPTS[@]}" "$f"; done
codesign "${OPTS[@]}" "$APP"
codesign --verify --deep --strict "$APP" && echo "signed: $APP ($ID)"

# 6) .dmg（署名後の .app から作り直す）
VER="$(node -p 'require("./src-tauri/tauri.conf.json").version')"
DMG="src-tauri/target/release/bundle/Yamagara-${VER}-${ARCH}.dmg"
rm -f "$DMG"
hdiutil create -volname Yamagara -srcfolder "$APP" -ov -format UDZO "$DMG"
echo "dmg: $DMG"
