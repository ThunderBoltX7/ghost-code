import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SessionStore,
  buildMessagesFromEntries,
  listSessions,
  readSessionFile,
  sessionsRoot,
  projectHash,
  previewText,
  emptyUsage,
  addUsage,
  shellContextText,
} from "../src/core/session.js";

async function tempDir(prefix = "ghost-session-") {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function sampleAssistant(overrides = {}) {
  return {
    type: "assistant",
    content: [{ type: "text", text: "Hello there." }],
    usage: { ...emptyUsage(), input: 10, output: 5, totalTokens: 15 },
    api: "openai-completions",
    provider: "mock",
    model: "mock-model",
    stopReason: "stop",
    ...overrides,
  };
}

test("SessionStore: append-only JSONL with parent chain, survives reload", async () => {
  const home = await tempDir();
  try {
    const store = new SessionStore({ cwd: path.join(home, "project"), home });
    assert.equal(store.dir, sessionsRoot({ cwd: path.join(home, "project"), home }));
    await store.create({ title: "first chat", model: "mock-model" });
    const user = store.append("user", { text: "hi", fullText: "hi", attachments: [] });
    const assistant = store.append("assistant", { content: [{ type: "text", text: "Hello!" }], usage: emptyUsage(), stopReason: "stop" });
    await store.flush();

    const raw = await fs.readFile(store.filePath, "utf8");
    const lines = raw.trim().split("\n");
    assert.equal(lines.length, 3);
    const header = JSON.parse(lines[0]);
    assert.equal(header.type, "session");
    assert.equal(header.id, store.sessionId);
    assert.equal(header.parentId, null);
    assert.equal(header.version, 1);
    assert.equal(assistant.parentId, user.id);

    const reloaded = new SessionStore({ cwd: path.join(home, "project"), home });
    await reloaded.load(store.sessionId);
    assert.equal(reloaded.entries.length, 3);
    assert.equal(reloaded.sessionId, store.sessionId);
    assert.equal(previewText(reloaded.entries[1].text), "hi");

    const listed = await listSessions({ cwd: path.join(home, "project"), home });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, store.sessionId);
    assert.equal(listed[0].title, "first chat");
    assert.equal(listed[0].turns, 1);
    assert.equal(listed[0].model, "mock-model");

    // Tolerates a truncated trailing line.
    await fs.appendFile(store.filePath, '{"type":"user","text":"partial', "utf8");
    const partial = await readSessionFile(store.filePath);
    assert.equal(partial.length, 3);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("buildMessagesFromEntries: pairs tool calls/results, drops dangling calls, restores usage", () => {
  const entries = [
    { type: "session", id: "h" },
    { type: "user", text: "edit the file" },
    sampleAssistant({
      content: [
        { type: "thinking", thinking: "I should read it first." },
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.js" } },
      ],
      stopReason: "toolUse",
      usage: { ...emptyUsage(), input: 100, output: 20, totalTokens: 120 },
    }),
    { type: "tool_result", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "1| x" }], details: { output: "1| x" }, isError: false },
    sampleAssistant({
      content: [
        { type: "text", text: "Done." },
        { type: "toolCall", id: "call_dangling", name: "bash", arguments: { command: "ls" } },
      ],
      usage: { ...emptyUsage(), input: 50, output: 10, totalTokens: 60 },
    }),
    { type: "user", text: "thanks", steer: false },
  ];
  const replay = buildMessagesFromEntries(entries);
  assert.deepEqual(replay.messages.map((m) => m.role), ["user", "assistant", "toolResult", "assistant", "user"]);
  const second = replay.messages[3];
  assert.equal(second.content.some((b) => b.type === "toolCall"), false, "dangling tool call must be dropped");
  assert.deepEqual(second.content, [{ type: "text", text: "Done." }]);
  assert.equal(second.stopReason, "stop");
  assert.equal(replay.usageTotals.input, 150);
  assert.equal(replay.usageTotals.output, 30);
  assert.equal(replay.usageTotals.totalTokens, 180);
  const toolResult = replay.messages[2];
  assert.equal(toolResult.role, "toolResult");
  assert.equal(toolResult.toolCallId, "call_1");
  assert.equal(toolResult.toolName, "read");
});

test("buildMessagesFromEntries: honors compaction and injects shell context", () => {
  const entries = [
    { type: "session", id: "h" },
    { type: "user", text: "old turn" },
    sampleAssistant({ content: [{ type: "text", text: "old answer" }] }),
    { type: "compaction", summary: "We discussed old things.", cutBeforeEntryId: "x" },
    { type: "user", text: "new turn" },
    { type: "shell", command: "git status", output: "clean", exitCode: 0, inject: true },
    sampleAssistant({ content: [{ type: "text", text: "new answer" }] }),
  ];
  const replay = buildMessagesFromEntries(entries);
  assert.equal(replay.messages.length, 4);
  assert.equal(replay.messages[0].role, "user");
  assert.match(replay.messages[0].content, /Compacted conversation summary/);
  assert.match(replay.messages[0].content, /We discussed old things\./);
  assert.equal(replay.messages[1].content, "new turn");
  assert.match(replay.messages[2].content, /\$ git status/);
  assert.match(replay.messages[2].content, /clean/);
  assert.equal(replay.messages[2].content, shellContextText({ command: "git status", output: "clean", exitCode: 0 }));
  assert.equal(replay.messages[3].content[0].text, "new answer");
  assert.ok(!JSON.stringify(replay.messages).includes("old answer"));
});

test("SessionStore: forkBefore copies history before a turn into a new session", async () => {
  const home = await tempDir();
  try {
    const cwd = path.join(home, "project");
    const store = new SessionStore({ cwd, home });
    await store.create({ model: "mock-model" });
    store.append("user", { text: "turn one" });
    store.append("assistant", { ...sampleAssistant({ content: [{ type: "text", text: "answer one" }] }) });
    store.append("user", { text: "turn two" });
    store.append("assistant", { ...sampleAssistant({ content: [{ type: "text", text: "answer two" }] }) });
    store.append("user", { text: "turn three" });
    await store.flush();

    const turns = store.userTurns();
    assert.equal(turns.length, 3);
    assert.equal(turns[1].preview, "turn two");
    assert.equal(turns[1].replyPreview, "answer two");

    const child = await store.forkBefore(turns[2].id);
    assert.notEqual(child.sessionId, store.sessionId);
    const header = child.entries[0];
    assert.equal(header.parentSession, store.sessionId);
    assert.equal(header.forkPoint, turns[2].id);
    const childTexts = child.entries.slice(1).map((e) => e.text ?? e.content?.[0]?.text);
    assert.deepEqual(childTexts, ["turn one", "answer one", "turn two", "answer two"]);

    // Original stays untouched; both files are listed.
    assert.equal(store.entries.length, 6);
    const listed = await listSessions({ cwd, home });
    assert.equal(listed.length, 2);
    const childListed = listed.find((s) => s.id === child.sessionId);
    assert.equal(childListed.turns, 2);
    assert.equal(childListed.parentSession, store.sessionId);

    // Forking at the first turn yields a session with no turns.
    const empty = await store.forkBefore(turns[0].id);
    assert.equal(empty.entries.length, 1);
    assert.deepEqual(buildMessagesFromEntries(empty.entries).messages, []);

    await assert.rejects(() => store.forkBefore("missing-id"), /no longer exists/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("SessionStore: fresh session, addUsage and projectHash", async () => {
  const home = await tempDir();
  try {
    const cwd = path.join(home, "project");
    const store = new SessionStore({ cwd, home });
    await store.create({ model: "m" });
    store.append("user", { text: "hello" });
    await store.flush();
    const fresh = await store.fresh({ model: "m2" });
    assert.notEqual(fresh.sessionId, store.sessionId);
    assert.equal(fresh.entries.length, 1);
    assert.equal(fresh.entries[0].model, "m2");
    assert.notEqual(fresh.filePath, store.filePath);

    const totals = emptyUsage();
    addUsage(totals, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } });
    addUsage(totals, { input: 5, output: 6, totalTokens: 11 });
    assert.equal(totals.input, 6);
    assert.equal(totals.totalTokens, 21);
    assert.ok(Math.abs(totals.cost.total - 0.3) < 1e-9);

    assert.equal(projectHash(cwd), projectHash(cwd + path.sep));
    assert.equal(projectHash(cwd).length, 12);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
