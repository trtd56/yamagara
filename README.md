# Yamagara

> A local-first macOS meeting assistant and structured meeting knowledge base. It watches live meetings for your name and keywords, structures topics, summaries, decisions, and next actions on your Mac, and exposes them to AI clients over a read-only local MCP server.

会議の音声をその場で書き起こし、**会議中の注意を肩代わり**しつつ、会議の記録を構造化して手元に蓄えるローカル完結の macOS 向け会議アシスタントです。名前の由来は木の実を隠した場所を覚えておく鳥「ヤマガラ」から。音声・書き起こし・埋め込み・推論はすべて手元の Mac で処理し、外部サーバーは使いません（初回のみ設定・モデル取得でダウンロードを行います）。

## できること

- **会議中のリアルタイム支援** — 自分の名前や見張りキーワードが出た瞬間をその場で記録・通知し、依頼らしき発言やミュートの可能性を知らせます。埋め込み（`ruri-v3`）で話題の切れ目を判定し、ローカル LLM でリアルタイムに見出しを付けます。
- **会議後の自動構造化** — 自分の席から見た会議として、呼ばれた瞬間と話題の移り変わりを並べ、話題の塊ごとの要約・決定事項・Next Action（本人の担当判定付き）を自動で整理します。文字起こし全文の閲覧や Markdown コピー・フォルダへの自動保存（`index.md` 更新）にも対応しています。
- **会議をまたぐ蓄積と AI 連携** — 会議同士の話題の近さをたどる「つながり」グラフ、他ツール（WebVTT / SRT / Google Meet などの書き起こしテキスト）や Yamagara 形式ファイルの取り込み、Claude Desktop などから構造化記録を引ける読み取り専用 MCP サーバー・エージェント共有フォルダを備えています。

ほかに、Zoom / Teams / Meet などがマイクを使い始めたことによる会議の自動検知、マイク（自分）とシステム音声（相手）の分離録音に対応しています。相手側の話者分離（相手を声で話者B・話者C…に分ける）は既定でオフで、「設定 › 会議の検知と記録 › 相手の声の区別」でオンにできます。

## 必要な環境

- macOS 26 以降（書き起こしに Apple SpeechAnalyzer、システム音声の取得に Core Audio Process Tap を使用）、Apple Silicon 推奨
  - 日本語の音声認識モデルは初回の書き起こし時に OS が自動でダウンロードします
- Node.js と pnpm
- Xcode Command Line Tools（Swift 製の録音・話者分離・書き起こしヘルパーのビルドに使用）
- Rust（Tauri でデスクトップアプリとして動かす場合）
- [llama.cpp](https://github.com/ggml-org/llama.cpp) の `llama-server` と LLM [Gemma 4 E2B](https://huggingface.co/google/gemma-4-E2B-it)（Q4_K_M の GGUF、約 3GB）
  - `llama-server` は `pnpm llama` で公式のビルド済み（版を固定）を `native/llama/` に取得します。モデルは初回起動時に画面の「ダウンロード」から Hugging Face で取得します。
  - 要約・見出し付け・Next Action 抽出をこの 1 モデルで動かします。外部の API（OpenAI / Anthropic / OpenAI 互換）を設定画面から用途ごとに選ぶこともできます（その用途では書き起こしが外部に送られます）。
- 話題の区切り・関連会議グラフに使う埋め込みモデル [ruri-v3-310m](https://huggingface.co/cl-nagoya/ruri-v3-310m)（初回起動・初回利用時に Hugging Face から約 1.2GB を自動で取得）

## セットアップと起動

```bash
git clone https://github.com/trtd56/yamagara.git
cd yamagara
cp .env.example .env   # 必要に応じて編集
pnpm install
pnpm native            # 録音・話者分離・書き起こしヘルパー(Swift)をビルド → native/bin/
pnpm llama             # llama.cpp の llama-server を取得 → native/llama/
```

起動方法は 2 通りです。

```bash
pnpm dev               # サーバー + Web UI。ブラウザで http://localhost:5173
pnpm app:dev           # Tauri のデスクトップアプリとして起動（メニューバー常駐）
pnpm app:build         # .app をビルド → src-tauri/target/release/bundle/macos/
```

初回起動時に、画面の案内から LLM（Gemma 4 E2B）と埋め込みモデル（ruri-v3）をダウンロードしてください。初回の録音時に「マイク」と「画面収録とシステムオーディオ録音」の許可を求められます（システム設定 › プライバシーとセキュリティ）。

> **録音の前に**：会議を録音・書き起こしするときは、参加者に伝えて同意を得てください。録音や個人情報の扱いは、所属組織の規程や地域の法令に従ってください。

### 主な設定（`.env`）

| 変数 | 既定値 | 説明 |
|---|---|---|
| `LLAMA_SERVER_BIN` / `LLAMA_PORT` | `native/llama/llama-server` / `8788` | 手元で起動する llama-server と、待ち受けるポート |
| `LLAMA_GGUF_REPO` / `LLAMA_GGUF_FILE` | `unsloth/gemma-4-E2B-it-GGUF` / `gemma-4-E2B-it-Q4_K_M.gguf` | 初回に取得する GGUF |
| `LLM_BASE_URL` / `LLM_MODEL` | 空 / `gemma-4-e2b` | 別に起動した OpenAI 互換サーバーを使うときだけ指定（指定すると llama-server を起動しない） |
| `STT_LOCALE` / `STT_VOCAB` | `ja-JP` / 空 | 文字起こしの言語と、認識させたい固有名詞（カンマ区切り） |
| `MY_NAMES` | 空 | 初回起動時に「設定 › 名前・見張りキーワード」の名前へ取り込む初期値（カンマ区切り）。以降は画面で編集する |
| `RECORDS_DIR` / `RECORDS_TEMPLATE` | `data/records` / `{yyyy}/{mm}/{yyyy}-{mm}-{dd}-{title}.md` | 会議の記録の保存先フォルダの既定値とファイル名。会議の終了時（と、話者名・Next Action などが変わったとき）に自動で保存し、フォルダ直下の `index.md` に 1 会議 1 行で載せる。保存先は画面の「記録の保存先」でも変えられ、そちらが優先される。変数は `{yyyy}` `{mm}` `{dd}` `{HH}` `{MM}` `{title}` |

全項目は [`.env.example`](.env.example) を参照してください。

## 構成

```
native/audiocap   Swift: マイク + システム音声の取得、会議アプリのマイク使用の監視
native/diarize    Swift (FluidAudio): 相手側音声の話者分離（設定でオンにしたときだけ使う）
native/apple      Swift: SpeechAnalyzer による書き起こし（speechtx）と評価用ツール（fmserver）
server/src        Node.js (Hono + SQLite/better-sqlite3)
                  capture.ts → 無音区間で区切って SpeechAnalyzer で書き起こし
                  recap.ts / strip.ts / alerts.ts → 今の話題と呼びかけ・ミュート検知、通知
                  topics.ts / topicSegment.ts / embed.ts → 埋め込み（ruri-v3）で話題の塊を区切り、見出しを付ける
                  keywords.ts → 見張るキーワードと推薦
                  nextActions.ts → Next Action と本人の担当か
                  summaries.ts → 話題の塊ごとの要点・決定事項と会議全体の要約
                  meetingGraph.ts → 会議同士のつながり計算
                  meetingRecord.ts / recordFolder.ts → Markdown 書き出しと保存先への保存・index.md
                  mcp/ → 構造化された会議記録を読む専用の MCP サーバー（stdio）
web/src           Vite + React の UI
src-tauri         Tauri: ウィンドウ、キーチェーン連携、メニューバー常駐
```

処理の流れ: 録音（`audiocap`）→ 書き起こし（`SpeechAnalyzer`）→ SQLite（`yamagara.db`）に保存 → 録音中は埋め込みで話題の区切りを判定し、確定した塊にローカル LLM で見出しを付け、名前・キーワード・依頼・ミュートを照合 → 会議後に要約・決定事項・Next Action を生成して記録・MCP に反映。

## 関連ドキュメント

- [MCP で会議の記録に質問する（docs/mcp.md）](docs/mcp.md)
- [構造化した記録（MCP）と全文検索の比較（docs/mcp-comparison.md）](docs/mcp-comparison.md)
- [エージェント共有フォルダの使い方（docs/agent-folder.md）](docs/agent-folder.md)

## 開発

```bash
pnpm typecheck
pnpm test
```

## サポート

質問・不具合報告・要望は [GitHub Issues](https://github.com/trtd56/yamagara/issues) へお願いします。

## License

Yamagara 本体は MIT License です（[LICENSE](LICENSE)）。

使うモデルとソフトウェアはそれぞれのライセンスに従います。モデルの重みはリポジトリにも配布アプリにも含めず、初回に各配布元から取得します。

| モデル | ライセンス |
|---|---|
| [Gemma 4 E2B](https://huggingface.co/google/gemma-4-E2B-it)（GGUF: [unsloth/gemma-4-E2B-it-GGUF](https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF)） | Apache 2.0 |
| [ruri-v3-310m](https://huggingface.co/cl-nagoya/ruri-v3-310m) | Apache 2.0 |
| [話者分離モデル（pyannote Community-1 の Core ML 版）](https://huggingface.co/FluidInference/speaker-diarization-coreml)※既定でオフ | CC BY 4.0 |

llama.cpp（MIT）、FluidAudio（Apache 2.0）、Tauri（MIT / Apache 2.0）ほかの一覧は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
