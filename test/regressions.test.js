import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { classifyCommand, createTools, PermissionGate, runShell } from "../src/core/tools.js";
import { buildMessagesFromEntries } from "../src/core/session.js";
import { inlineSpans, highlightCode } from "../src/ui/MessageBlock.js";

test("plan mode blocks commands that hide a mutation", () => {
  for (const command of ["ls & rm -rf x", 'echo "$(rm x)"', "cat <(rm x)", "sed -ni p f", "npm audit fix", "git diff --output=f"]) {
    assert.equal(classifyCommand(command).mutating, true, command);
  }
  for (const command of ["ls 2>/dev/null", "echo '$(rm x)'", "cat a 2>&1 | grep b"]) {
    assert.equal(classifyCommand(command).mutating, false, command);
  }
});

test("resume keeps compacted turns and orders tool results", () => {
  const compacted = buildMessagesFromEntries([
    { type: "session" },
    { type: "user", id: "u1", text: "old" },
    { type: "user", id: "u2", text: "recent" },
    { type: "compaction", summary: "S", cutBeforeEntryId: "u2" },
  ]);
  assert.equal(compacted.messages.at(-1).content, "recent");
  const steered = buildMessagesFromEntries([
    { type: "session" },
    { type: "assistant", content: [{ type: "toolCall", id: "t", name: "ls" }] },
    { type: "user", text: "steer" },
    { type: "tool_result", toolCallId: "t" },
  ]);
  assert.deepEqual(steered.messages.map((m) => m.role), ["assistant", "toolResult", "user"]);
});

test("edit works on CRLF files", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "g-"));
  await fs.writeFile(path.join(cwd, "a.txt"), "one\r\ntwo\r\n");
  const edit = createTools({ cwd, gate: new PermissionGate({ mode: "auto" }) }).byName.get("edit");
  const result = await edit.execute("1", { path: "a.txt", oldText: "one\ntwo", newText: "1\n2" });
  assert.ok(!result.isError);
  assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "1\r\n2\r\n");
});

test("a background process does not hang the shell tool", { skip: process.platform === "win32" }, async () => {
  const result = await runShell("sleep 5 & echo done", { timeoutMs: 10_000 });
  assert.equal(result.exitCode, 0);
  assert.ok(result.durationMs < 3000);
});

test("markdown keeps dunder names and still highlights code", () => {
  assert.equal(inlineSpans("see __init__.py").join(""), "see __init__.py");
  assert.ok(highlightCode("const a = 1;", "js")[0].some((segment) => segment.color));
});

test("saved settings pick the model and the key stays with its server", async () => {
  const { GhostRuntime } = await import("../src/core/runtime.js");
  const { saveConfig, configPath } = await import("../src/core/config.js");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "g-home-"));
  await saveConfig(home, { provider: "openrouter", model: "vendor/custom-model", apiKeys: { openrouter: "sk-or" }, mode: "plan", name: "Sam" });
  if (process.platform !== "win32") assert.equal((await fs.stat(configPath(home))).mode & 0o777, 0o600);
  const runtime = await GhostRuntime.create({ cwd: home, home });
  assert.equal(runtime.model.id, "vendor/custom-model");
  assert.equal(runtime.gate.mode, "plan");
  assert.match(runtime.context.systemPrompt, /name is Sam/);
  assert.equal(runtime._apiKeyFor(runtime.model), "sk-or");

  await runtime.applyConfig({ provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "local", apiKeys: { "openai-compatible": "k", openrouter: "sk-or" }, mode: "ask" });
  assert.equal(runtime.model.baseUrl, "http://localhost:1234/v1");
  assert.equal(runtime.gate.mode, "ask");
  assert.equal(runtime._apiKeyFor(runtime.model), "k");
  assert.equal(runtime._apiKeyFor({ provider: "openai-compatible", baseUrl: "http://other/v1" }), null);
  await runtime.shutdown();
});
