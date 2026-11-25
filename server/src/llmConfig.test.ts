// LLM の呼び先の設定（#159）。ネットワークには触れない
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, mock } from "node:test";
import { Completions } from "openai/resources/chat/completions";

const dir = mkdtempSync(join(tmpdir(), "llm-config-"));
Object.assign(process.env, { DATA_DIR: dir, YAMAGARA_SKIP_ENV_FILE: "1", LLAMA_SERVER_BIN: join(dir, "no-llama-server"), LLM_MODEL: "local-gemma" });
const { db } = await import("./db.js");
const { resolveTarget, roleConfig } = await import("./llmConfig.js");
const { meetingTitle, recapRecent } = await import("./llm.js");
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const set = (role: string, v: object) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(`llm_${role}`, JSON.stringify(v));

test("既定は手元（.env）のまま", () => {
  assert.deepEqual(roleConfig("live"), { provider: "local", model: "local-gemma", baseURL: "http://127.0.0.1:8788/v1" });
  assert.equal(resolveTarget("after").local, true);
  assert.equal(resolveTarget("after").engine, "llamacpp");
  assert.equal(resolveTarget("after").model, "local-gemma");
});

test("会議の後だけ外部にすると、会議中は手元のまま", () => {
  set("after", { provider: "openai", model: "gpt-x", baseURL: "http://evil.example" });
  assert.equal(resolveTarget("live").local, true);
  const t = resolveTarget("after");
  assert.equal(t.local, false);
  assert.equal(t.model, "gpt-x");
  // OpenAI・Anthropic の URL は固定（保存された値は使わない）
  assert.equal(roleConfig("after").baseURL, "https://api.openai.com/v1");
  set("after", { provider: "nope" });
  assert.equal(roleConfig("after").provider, "local");
  // 以前の版で保存した Ollama の設定は手元（llama.cpp）に戻す
  set("after", { provider: "ollama", model: "gemma4:e2b", baseURL: "http://localhost:11434/v1" });
  assert.deepEqual(roleConfig("after"), { provider: "local", model: "local-gemma", baseURL: "http://127.0.0.1:8788/v1" });
});

test("外部の API には llama.cpp 向けの指定（思考を切る）を送らず、Anthropic には JSON の形式指定も送らない", async () => {
  const bodies: Record<string, unknown>[] = [];
  const stub = mock.method(Completions.prototype, "create", ((body: Record<string, unknown>) => {
    bodies.push(body);
    return Promise.resolve({ choices: [{ message: { content: '{"title": "定例", "now": "", "flow": [], "outcome": ""}' } }] });
  }) as unknown as Completions["create"]);
  try {
    set("live", { provider: "local" });
    set("after", { provider: "anthropic", model: "claude-x" });
    await recapRecent("[00:01] A: こんにちは");
    await meetingTitle(["見出し"], []);
    assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: false });
    assert.deepEqual(bodies[0].response_format, { type: "json_object" });
    assert.equal(bodies[1].model, "claude-x");
    assert.equal(bodies[1].chat_template_kwargs, undefined);
    assert.equal(bodies[1].response_format, undefined);
  } finally {
    stub.mock.restore();
  }
});

test("キーは引数に載せず、標準入力でアプリに渡す", async () => {
  const { writeFileSync, chmodSync, readFileSync } = await import("node:fs");
  const fake = join(dir, "fake-helper.sh");
  const log = join(dir, "helper.log");
  // 偽のアプリ: 引数と標準入力を記録し、get には記録したキーを返す
  writeFileSync(fake, `#!/bin/sh\necho "ARGS $*" >> "${log}"\nif [ "$2" = set ]; then cat > "${dir}/key"; fi\nif [ "$2" = get ]; then cat "${dir}/key" 2>/dev/null || exit 1; fi\n`);
  chmodSync(fake, 0o755);
  process.env.YAMAGARA_KEYCHAIN_HELPER = fake;
  const { saveKey, readKey } = await import("./llmConfig.js");
  await saveKey("openai", "sk-secret-123");
  assert.equal(readKey("openai"), "sk-secret-123");
  const args = readFileSync(log, "utf8");
  assert.match(args, /ARGS keychain set openai/);
  assert.doesNotMatch(args, /sk-secret/);
});
