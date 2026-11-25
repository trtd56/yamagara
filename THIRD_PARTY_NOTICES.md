# Third-Party Notices

Yamagara 本体は [MIT License](LICENSE) です。Yamagara が使うモデル・ソフトウェアは、それぞれのライセンスに従います。

## 実行時にダウンロードするモデル（リポジトリ・配布アプリには含めない）

| モデル | 用途 | ライセンス | 取得元 |
|---|---|---|---|
| Gemma 4 E2B（GGUF, Q4_K_M） | 要約・見出し付け・Next Action 抽出など | Apache License 2.0 | [unsloth/gemma-4-E2B-it-GGUF](https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF)（元: [google/gemma-4-E2B-it](https://huggingface.co/google/gemma-4-E2B-it)） |
| ruri-v3-310m | 話題の区切り・会議同士のつながり（埋め込み） | Apache License 2.0 | [cl-nagoya/ruri-v3-310m](https://huggingface.co/cl-nagoya/ruri-v3-310m)、ONNX 版 [onnx-community/ruri-v3-310m-ONNX](https://huggingface.co/onnx-community/ruri-v3-310m-ONNX) |
| Speaker Diarization Core ML（pyannote Community-1） | 相手側音声の話者分離（既定でオフ。オンにしたときだけ取得） | CC BY 4.0（範囲は NOTICE を参照） | [FluidInference/speaker-diarization-coreml](https://huggingface.co/FluidInference/speaker-diarization-coreml)（元: [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1)） |

日本語の音声認識は macOS の SpeechAnalyzer を使います。モデルは OS が管理し、Yamagara は再配布しません。

## 同梱・依存するソフトウェア

| ソフトウェア | ライセンス | 備考 |
|---|---|---|
| [llama.cpp](https://github.com/ggml-org/llama.cpp)（llama-server） | MIT | `pnpm llama` で取得、配布アプリに同梱（LICENSE も同梱） |
| [Node.js](https://nodejs.org/) | MIT ほか | 配布アプリに同梱（LICENSE も同梱） |
| [FluidAudio](https://github.com/FluidInference/FluidAudio) | Apache License 2.0 | 話者分離ヘルパー（`native/diarize`） |
| [Tauri](https://tauri.app/) | MIT OR Apache-2.0 | デスクトップアプリ |
| [Transformers.js](https://github.com/huggingface/transformers.js) / ONNX Runtime | Apache-2.0 / MIT | 埋め込みの推論 |
| [sharp](https://github.com/lovell/sharp) / libvips | Apache-2.0 / LGPL-3.0-or-later | Transformers.js の依存。libvips は動的リンクの共有ライブラリとして同梱 |
| Hono, better-sqlite3, React, react-markdown, remark-gfm ほか | MIT | |
| openai (Node SDK) | Apache-2.0 | OpenAI 互換 API の呼び出し |

npm 依存の一覧とライセンスは `pnpm licenses list --prod` で確認できます。配布アプリでは各パッケージの LICENSE ファイルを `node_modules` ごと同梱しています。
