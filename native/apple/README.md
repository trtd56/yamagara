# native/apple

Apple標準のオンデバイスAPIを使うツール。`speechtx` は本番の書き起こしに使う（`pnpm native` で `native/bin/` にコピー）。`fmserver` は FoundationModels を手元の Gemma（llama.cpp）と比べるための評価用。

```sh
swift build -c release --package-path native/apple
# 音声認識: {from,to,text} のJSONを stdout に出す
native/apple/.build/release/speechtx meeting.wav ja-JP > apple.json
# LLM: OpenAI互換サーバー（Apple Intelligence を有効にしておく）
native/apple/.build/release/fmserver 11500 &
RECAP_BASE_URL=http://127.0.0.1:11500/v1 pnpm eval:recap --meeting <id> --models apple-foundation
```
