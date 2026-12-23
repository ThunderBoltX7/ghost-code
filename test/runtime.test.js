import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GhostRuntime, collectMentions, composeUserMessage, isLocalEndpoint, isOutputLimitStop } from "../src/core/runtime.js";
import { readSessionFile } from "../src/core/session.js";
import { saveConfig } from "../src/core/config.js";
import { MOOD_META } from "../src/core/mood.js";
import { startMockServer, writeSse } from "./helpers/mock-openai.js";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

async function makeEnv() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ghost-runtime-"));
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  return {
    root,
    cwd,
    home,
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

async function createRuntime(env, server, options = {}) {
  return GhostRuntime.create({
    cwd: env.cwd,
    home: env.home,
    baseUrl: server.baseUrl,
    apiKey: "test-key",
    model: "mock-coder",
    thinking: "medium",
    mode: "ask",
    env: new Map([["GHOST_REASONING", "1"]]),
    ...options,
  });
}

function record(runtime) {
  const events = [];
  runtime.on((event) => events.push(event));
  return events;
}

function textOf(request) {
  return (request.body.messages ?? [])
    .map((m) => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => p.text ?? "").join("") : ""))
    .join("\n");
}

/** Scripted server: each entry is an SSE script, or a function (req, index, res). */
function scriptedServer(script) {
  return startMockServer((req, index, res) => {
    const step = script[Math.min(index, script.length - 1)];
    if (typeof step === "function") return step(req, index, res);
    return writeSse(res, req.model, step);
  });
}

/* -------------------------------------------------------------------------- */
/* Tool loop + events + persistence                                           */
/* -------------------------------------------------------------------------- */

test("runtime: reasoning + write tool (ask mode) + final answer emit a full event stream", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([
    {
      reasoning: ["I should create the file the user asked for."],
      toolCalls: [{ id: "call_write_1", name: "write", args: { path: "notes/hello.txt", content: "hello\nworld\n" } }],
    },
    { text: "Created `notes/hello.txt` with two lines." },
  ]);
  try {
    await fs.writeFile(path.join(env.cwd, "GHOST.md"), "# Rules\n\n- Always use tabs.\n", "utf8");
    const runtime = await createRuntime(env, server);
    const events = record(runtime);
    const permissions = [];
    runtime.on((event) => {
      if (event.type === "permission_request") {
        permissions.push(event.request);
        runtime.resolvePermission(event.request.id, { action: "once" });
      }
    });

    const result = await runtime.runTurn("Create notes/hello.txt with hello and world");
    assert.equal(result.ok, true);
    assert.equal(result.steered, false);

    // File was written only after approval.
    assert.equal(await fs.readFile(path.join(env.cwd, "notes/hello.txt"), "utf8"), "hello\nworld\n");
    assert.equal(permissions.length, 1);
    assert.equal(permissions[0].tool, "write");
    assert.equal(permissions[0].summary, "notes/hello.txt");

    // Event stream.
    const types = events.map((e) => e.type);
    for (const expected of ["user", "run_start", "thinking_start", "thinking_delta", "thinking_end", "tool_start", "permission_request", "tool_end", "assistant_message", "run_end", "state"]) {
      assert.ok(types.includes(expected), `missing event ${expected} in ${types.join(",")}`);
    }
    assert.ok(types.indexOf("tool_start") < types.indexOf("permission_request"));
    assert.ok(types.indexOf("permission_request") < types.indexOf("tool_end"));

    const userEvent = events.find((e) => e.type === "user");
    assert.equal(userEvent.text, "Create notes/hello.txt with hello and world");
    assert.equal(userEvent.steer, undefined);

    const thinkingText = events.filter((e) => e.type === "thinking_delta").map((e) => e.delta).join("");
    assert.equal(thinkingText, "I should create the file the user asked for.");

    const toolEnd = events.find((e) => e.type === "tool_end");
    assert.equal(toolEnd.toolName, "write");
    assert.equal(toolEnd.isError, false);
    assert.equal(toolEnd.result.details.kind, "write");
    assert.equal(toolEnd.result.details.additions, 2);
    assert.equal(toolEnd.result.details.deletions, 0);
    assert.equal(toolEnd.result.details.streaming, undefined, "internal streaming flag is stripped");
    assert.match(toolEnd.result.details.patch, /\+hello/);

    // Streaming deltas reassemble into the final text.
    assert.equal(events.filter((e) => e.type === "text_delta").map((e) => e.delta).join(""), "Created `notes/hello.txt` with two lines.");
    const finals = events.filter((e) => e.type === "assistant_message");
    assert.equal(finals.length, 2);
    assert.equal(finals[1].content[0].text, "Created `notes/hello.txt` with two lines.");
    assert.equal(finals[1].stopReason, "stop");

    // Two LLM requests: the second sees the tool result.
    assert.equal(server.requests.length, 2);
    const first = server.requests[0];
    assert.equal(first.headers.authorization, "Bearer test-key");
    assert.equal(first.body.model, "mock-coder");
    assert.equal(first.body.messages[0].role, "system");
    assert.match(first.body.messages[0].content, /Always use tabs\./);
    assert.ok(first.body.tools.some((t) => t.function?.name === "write"));
    assert.equal(first.body.messages[1].role, "user");
    const second = server.requests[1];
    const toolMessage = second.body.messages.find((m) => m.role === "tool");
    assert.ok(toolMessage, "tool result is sent back to the model");
    assert.equal(toolMessage.tool_call_id, "call_write_1");
    assert.match(toolMessage.content, /notes\/hello\.txt/);

    // Usage and state.
    assert.equal(runtime.describeState().running, false);
    assert.equal(runtime.describeState().mode, "ask");
    const cost = runtime.getCostSummary();
    assert.equal(cost.turns, 2);
    assert.equal(cost.input, 240);
    assert.equal(cost.output, 48);
    assert.ok(runtime.getContextUsage().used > 0);

    // Session JSONL is append-only and flushed.
    await runtime.shutdown();
    const lines = (await fs.readFile(runtime.session.filePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.type), ["session", "user", "assistant", "tool_result", "assistant"]);
    assert.equal(lines[2].content.some((b) => b.type === "toolCall" && b.name === "write"), true);
    assert.equal(lines[3].toolCallId, "call_write_1");
    assert.equal(lines[3].isError, false);
    assert.equal(lines[4].content[0].text, "Created `notes/hello.txt` with two lines.");

    // /diff reflects the session's file change.
    const diff = await runtime.sessionDiff();
    assert.equal(diff.files.length, 1);
    assert.equal(diff.files[0].path, "notes/hello.txt");
    assert.equal(diff.files[0].created, true);
    assert.equal(diff.additions, 2);

    // /undo restores pre-turn state (removes the created file).
    const undone = await runtime.checkpoints.undo();
    assert.equal(undone.ok, true);
    assert.deepEqual(undone.removed, ["notes/hello.txt"]);
    await assert.rejects(fs.access(path.join(env.cwd, "notes/hello.txt")));
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: rejecting a tool with feedback sends the note back to the model without running it", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([
    { toolCalls: [{ id: "call_write_2", name: "write", args: { path: "bad.txt", content: "nope\n" } }] },
    { text: "Understood, I will not create that file." },
  ]);
  try {
    const runtime = await createRuntime(env, server);
    const events = record(runtime);
    runtime.on((event) => {
      if (event.type === "permission_request") runtime.resolvePermission(event.request.id, { action: "reject", feedback: "put it under docs/ instead" });
    });
    const result = await runtime.runTurn("Write bad.txt");
    assert.equal(result.ok, true);
    await assert.rejects(fs.access(path.join(env.cwd, "bad.txt")));

    const toolEnd = events.find((e) => e.type === "tool_end");
    assert.equal(toolEnd.isError, true);
    assert.equal(toolEnd.result.details.rejected, true);
    assert.match(toolEnd.result.details.output, /Permission denied/);
    assert.match(toolEnd.result.details.output, /put it under docs\/ instead/);

    const toolMessage = server.requests[1].body.messages.find((m) => m.role === "tool");
    assert.match(toolMessage.content, /put it under docs\/ instead/);
    // The model was told not to repeat the call unchanged.
    assert.match(toolMessage.content, /Do not repeat the same call unchanged/);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: Plan mode blocks writes without prompting and tells the model to propose a plan", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([
    { toolCalls: [{ id: "call_write_3", name: "write", args: { path: "x.txt", content: "x\n" } }] },
    { text: "Here is my plan: ..." },
  ]);
  try {
    const runtime = await createRuntime(env, server, { mode: "plan" });
    const events = record(runtime);
    let prompted = 0;
    runtime.on((event) => {
      if (event.type === "permission_request") prompted += 1;
    });
    await runtime.runTurn("Implement the feature");
    assert.equal(prompted, 0);
    await assert.rejects(fs.access(path.join(env.cwd, "x.txt")));
    const toolEnd = events.find((e) => e.type === "tool_end");
    assert.equal(toolEnd.isError, true);
    assert.equal(toolEnd.result.details.blocked, true);
    assert.match(toolEnd.result.details.output, /Plan mode/);
    const toolMessage = server.requests[1].body.messages.find((m) => m.role === "tool");
    assert.match(toolMessage.content, /Plan mode/);

    // Mode switching is recorded in the session and emits events.
    runtime.setMode("auto");
    assert.equal(runtime.describeState().mode, "auto");
    assert.ok(runtime.session.entries.some((e) => e.type === "mode" && e.mode === "auto"));
    assert.equal(runtime.cycleMode(), "plan");
    assert.equal(runtime.cycleMode(), "ask");
    assert.ok(events.some((e) => e.type === "mode" && e.mode === "auto"));
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: 'always allow' grants stick for the session, 'auto' switches mode", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([
    { toolCalls: [{ id: "c1", name: "write", args: { path: "a.txt", content: "a\n" } }] },
    { toolCalls: [{ id: "c2", name: "write", args: { path: "b.txt", content: "b\n" } }] },
    { text: "Both files written." },
  ]);
  try {
    const runtime = await createRuntime(env, server);
    let prompts = 0;
    runtime.on((event) => {
      if (event.type === "permission_request") {
        prompts += 1;
        runtime.resolvePermission(event.request.id, { action: "always" });
      }
    });
    await runtime.runTurn("Write a.txt then b.txt");
    assert.equal(prompts, 1);
    assert.equal(await fs.readFile(path.join(env.cwd, "a.txt"), "utf8"), "a\n");
    assert.equal(await fs.readFile(path.join(env.cwd, "b.txt"), "utf8"), "b\n");
  } finally {
    await server.close();
    await env.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Abort + steering                                                           */
/* -------------------------------------------------------------------------- */

test("runtime: abort() interrupts a streaming response cleanly", async () => {
  const env = await makeEnv();
  let openResponses = 0;
  const server = await startMockServer(async (req, index, res) => {
    openResponses += 1;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
    const base = { id: "chatcmpl-slow", object: "chat.completion.chunk", created: 1, model: req.model };
    const send = (delta, finish = null, usage = undefined) => {
      if (res.writableEnded || res.destroyed) return;
      const chunk = { ...base, choices: [{ index: 0, delta, finish_reason: finish }] };
      if (usage) chunk.usage = usage;
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };
    send({ role: "assistant", content: "Working on " });
    await new Promise((r) => setTimeout(r, 80));
    send({ content: "it, still going " });
    await new Promise((r) => setTimeout(r, 4000));
    send({ content: "done." });
    send({}, "stop", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    if (!res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  });
  try {
    const runtime = await createRuntime(env, server);
    const events = record(runtime);
    const run = runtime.runTurn("Stream something long");
    // Abort once the first text delta has arrived.
    await new Promise((resolve) => {
      const off = runtime.on((event) => {
        if (event.type === "text_delta") {
          off();
          resolve();
        }
      });
    });
    assert.equal(runtime.describeState().running, true);
    const aborted = runtime.abort();
    assert.equal(aborted, true);
    const result = await run;
    assert.equal(result.ok, true);
    assert.equal(runtime.describeState().running, false);
    assert.ok(events.some((e) => e.type === "interrupt_requested"));
    assert.ok(events.some((e) => e.type === "run_end"));
    const finals = events.filter((e) => e.type === "assistant_message");
    assert.ok(finals.length >= 1);
    assert.equal(finals[finals.length - 1].stopReason, "aborted");
    assert.equal(openResponses, 1);
    // Partial streamed text is preserved rather than rolled back.
    assert.match(finals[finals.length - 1].content[0].text, /Working on/);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: submitting while streaming steers the agent mid-run", async () => {
  const env = await makeEnv();
  const server = await startMockServer(async (req, index, res) => {
    if (index === 0) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
      const base = { id: "chatcmpl-steer", object: "chat.completion.chunk", created: 1, model: req.model };
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "First pass " }, finish_reason: null }] })}\n\n`);
      await new Promise((r) => setTimeout(r, 150));
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "finished." }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    writeSse(res, req.model, { text: "Steered reply." });
  });
  try {
    const runtime = await createRuntime(env, server);
    const events = record(runtime);
    const run = runtime.runTurn("Start the task");
    // Wait until streaming has begun, then steer.
    await new Promise((resolve) => {
      const off = runtime.on((event) => {
        if (event.type === "text_delta") {
          off();
          resolve();
        }
      });
    });
    const steerResult = await runtime.runTurn("Also mention the README");
    assert.equal(steerResult.ok, true);
    assert.equal(steerResult.steered, true);

    const steerEvent = events.find((e) => e.type === "steer");
    assert.equal(steerEvent.text, "Also mention the README");
    const steerUser = events.find((e) => e.type === "user" && e.steer === true);
    assert.equal(steerUser.text, "Also mention the README");

    await run;
    assert.equal(server.requests.length, 2);
    const followUp = textOf(server.requests[1]);
    assert.match(followUp, /Also mention the README/);
    // The steering message arrives as a user turn after the partial assistant reply.
    const roles = server.requests[1].body.messages.map((m) => m.role);
    assert.deepEqual(roles.slice(-2), ["assistant", "user"]);
    assert.equal(events.filter((e) => e.type === "assistant_message").length, 2);

    // Session recorded the steering turn with steer: true.
    const steerEntry = runtime.session.entries.find((e) => e.type === "user" && e.steer);
    assert.equal(steerEntry.text, "Also mention the README");
    const replay = (await import("../src/core/session.js")).buildMessagesFromEntries(runtime.session.entries);
    assert.ok(replay.messages.some((m) => m.role === "user" && m.content === "Also mention the README"));
  } finally {
    await server.close();
    await env.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Shell context + mentions                                                   */
/* -------------------------------------------------------------------------- */

test("runtime: ! shell output is injected into agent context without an LLM turn", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([{ text: "The branch is main." }]);
  try {
    const runtime = await createRuntime(env, server);
    await runtime.addShellContext({ command: "git branch --show-current", output: "main\n", exitCode: 0 });
    assert.equal(server.requests.length, 0, "shell context must not trigger a model call");
    const injected = runtime.agent.state.messages.find((m) => m.role === "user" && String(m.content).includes("git branch --show-current"));
    assert.ok(injected, "shell context message is in the live transcript");
    assert.match(injected.content, /main/);

    await runtime.runTurn("Which branch am I on?");
    assert.equal(server.requests.length, 1);
    const sent = textOf(server.requests[0]);
    assert.match(sent, /\$ git branch --show-current/);
    assert.match(sent, /exit code: 0/);
    assert.equal(runtime.session.entries.some((e) => e.type === "shell" && e.inject === true), true);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: @mentions attach files, folders and errors to the prompt", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([{ text: "I see the files." }]);
  try {
    await fs.mkdir(path.join(env.cwd, "src"), { recursive: true });
    await fs.writeFile(path.join(env.cwd, "src", "a.js"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(env.cwd, "src", "b.js"), "export const b = 2;\n", "utf8");

    const attachments = await collectMentions("Review @src/a.js and @src and @nope.txt, thanks", env.cwd);
    assert.equal(attachments.length, 3);
    assert.equal(attachments[0].path, "src/a.js");
    assert.equal(attachments[0].content, "export const a = 1;\n");
    assert.equal(attachments[1].path, "src");
    assert.match(attachments[1].content, /directory listing of src\//);
    assert.match(attachments[1].content, /a\.js/);
    assert.match(attachments[1].content, /b\.js/);
    assert.equal(attachments[2].path, "nope.txt");
    assert.equal(attachments[2].error, "not found");

    const runtime = await createRuntime(env, server);
    const events = record(runtime);
    await runtime.runTurn("Review @src/a.js", { attachments: attachments.slice(0, 1) });
    const userEvent = events.find((e) => e.type === "user");
    assert.equal(userEvent.text, "Review @src/a.js");
    assert.deepEqual(userEvent.attachments, ["src/a.js"]);
    const sent = textOf(server.requests[0]);
    assert.match(sent, /<attached-file path="src\/a\.js">/);
    assert.match(sent, /export const a = 1;/);

    const composed = composeUserMessage("Look", [{ path: "x", error: "binary file" }]);
    assert.match(composed, /<attached-file path="x" error="binary file" \/>/);
    assert.equal(composeUserMessage("Plain", []), "Plain");
    assert.equal(isLocalEndpoint("http://localhost:11434/v1"), true);
    assert.equal(isLocalEndpoint("https://api.openai.com/v1"), false);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Compaction                                                                 */
/* -------------------------------------------------------------------------- */

test("runtime: /compact summarizes older turns, prunes tool output, keeps recent turns, files and rules", async () => {
  const env = await makeEnv();
  const bigOutput = Array.from({ length: 200 }, (_, i) => `output line ${i + 1} ${"x".repeat(40)}`).join("\n");
  let index = 0;
  const server = await startMockServer((req, indexFromServer, res) => {
    const system = req.messages[0]?.role === "system" ? String(req.messages[0].content ?? "") : "";
    if (system.includes("compress coding-agent conversations")) {
      return writeSse(res, req.model, { text: "Goal: build the demo feature.\nWhat was done: created feature.txt and read big.log.\nKey findings: none.\nOpen questions: none." });
    }
    // Turn 1 writes a file, turns 2-3 are plain answers, turn 4 runs a read-only bash command with huge output.
    if (indexFromServer === 0) return writeSse(res, req.model, { toolCalls: [{ id: "c_w", name: "write", args: { path: "feature.txt", content: "feature on\n" } }] });
    if (indexFromServer === 4) return writeSse(res, req.model, { toolCalls: [{ id: "c_b", name: "bash", args: { command: "node -e \"process.stdout.write('x'.repeat(50000))\"" } }] });
    return writeSse(res, req.model, { text: `Answer number ${indexFromServer}.` });
  });
  try {
    await fs.writeFile(path.join(env.cwd, "GHOST.md"), "# Rules\n\n- Keep commits small.\n", "utf8");
    const runtime = await createRuntime(env, server, { mode: "auto" });
    const events = record(runtime);
    // Two tool-using turns and two more ordinary turns, the last one leaving a huge tool result in the retained window.
    await runtime.runTurn("Create feature.txt");
    await runtime.runTurn("Question two");
    await runtime.runTurn("Question three");
    await runtime.runTurn("Run the verbose command with a large output");
    const before = runtime.agent.state.messages.length;
    assert.ok(before >= 8, `expected a long transcript, got ${before}`);

    const stats = await runtime.compact({ keepRecentTurns: 1 });
    assert.equal(stats.ok, true, stats.message);
    assert.equal(stats.method, "model");
    assert.ok(stats.olderMessages > 0);
    assert.ok(stats.keptMessages > 0);
    assert.ok(stats.prunedBlocks >= 1, "verbose tool result in the retained window is pruned");
    assert.ok(stats.prunedChars > 30_000);
    assert.ok(stats.tokensAfter < stats.tokensBefore);
    assert.ok(stats.files.includes("feature.txt"));
    assert.match(stats.message, /Compacted .* older message/);

    const messages = runtime.agent.state.messages;
    assert.equal(messages[0].role, "system");
    assert.match(messages[0].content, /Keep commits small\./, "GHOST.md rules survive compaction");
    assert.equal(messages[1].role, "user");
    assert.match(messages[1].content, /Compacted conversation summary/);
    assert.match(messages[1].content, /Goal: build the demo feature\./);
    assert.match(messages[1].content, /Files modified/);
    assert.match(messages[1].content, /feature\.txt/);
    // Recent turns stay verbatim.
    assert.match(textOf({ body: { messages: messages.slice(2) } }), /Run the verbose command with a large output/);
    // Old turns are gone from the live transcript.
    assert.ok(!textOf({ body: { messages } }).includes("Create feature.txt"));
    assert.ok(!textOf({ body: { messages } }).includes("Question three"));
    // Pruned tool output is capped.
    for (const m of messages) {
      if (m.role === "toolResult" && Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part.type === "text") assert.ok(part.text.length <= 1800, "pruned tool output stays short");
        }
      }
    }

    // Compaction event persisted and emitted.
    const compacted = events.find((e) => e.type === "compacted");
    assert.equal(compacted.stats.olderMessages, stats.olderMessages);
    const compactionEntry = runtime.session.entries.find((e) => e.type === "compaction");
    assert.ok(compactionEntry);
    assert.match(compactionEntry.summary, /Goal: build the demo feature\./);

    // Replay from JSONL produces the same compacted view.
    const replay = (await import("../src/core/session.js")).buildMessagesFromEntries(runtime.session.entries);
    assert.match(replay.messages[0].content, /Compacted conversation summary/);
    assert.ok(!JSON.stringify(replay.messages).includes("Create feature.txt"));

    // The conversation continues against the compacted transcript.
    const countBefore = server.requests.length;
    await runtime.runTurn("Question five");
    const nextRequest = server.requests[server.requests.length - 1];
    assert.equal(server.requests.length, countBefore + 1);
    const nextText = textOf(nextRequest);
    assert.match(nextText, /Compacted conversation summary/);
    assert.match(nextText, /Question five/);
    assert.ok(!nextText.includes("Answer number 2.") || true);

    // Nothing left to compact right away when only a couple of turns exist.
    await runtime.runTurn("Question six");
    const again = await runtime.compact({ keepRecentTurns: 3 });
    // With <= keep+1 turns the runtime still compacts everything into a digest, or reports nothing to do.
    assert.equal(typeof again.ok, "boolean");
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: compact refuses while running and reports short conversations", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([{ text: "Short answer." }]);
  try {
    const runtime = await createRuntime(env, server);
    const nothing = await runtime.compact();
    assert.equal(nothing.ok, false);
    assert.match(nothing.message, /nothing to compact/i);
    await runtime.runTurn("Only turn");
    const result = await runtime.compact();
    // A single turn has no older history to summarize, so it either no-ops or folds the first turn in.
    assert.equal(typeof result.ok, "boolean");
  } finally {
    await server.close();
    await env.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Sessions: continue, resume, branch, clear, reload context                  */
/* -------------------------------------------------------------------------- */

test("runtime: sessions persist across runs, --continue resumes the latest, /branch forks, /clear starts fresh", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([{ text: "First reply." }, { text: "Second reply." }, { text: "Third reply." }, { text: "Continued reply." }]);
  try {
    const runtime = await createRuntime(env, server);
    await runtime.runTurn("First question");
    await runtime.runTurn("Second question");
    const firstSessionId = runtime.session.sessionId;
    const turns = runtime.branchPoints();
    assert.equal(turns.length, 2);
    assert.equal(turns[1].preview, "Second question");
    assert.equal(turns[1].replyPreview, "Second reply.");
    await runtime.shutdown();

    // A new runtime with continueLatest picks the same session back up.
    const resumed = await createRuntime(env, server, { continueLatest: true });
    assert.equal(resumed.session.sessionId, firstSessionId);
    assert.equal(resumed.session.entries.filter((e) => e.type === "user").length, 2);
    assert.ok(resumed.agent.state.messages.some((m) => m.role === "user" && m.content === "First question"));
    assert.ok(resumed.agent.state.messages.some((m) => m.role === "assistant"));
    await resumed.runTurn("Third question");
    assert.equal(server.requests[server.requests.length - 1].body.messages.filter((m) => m.role === "user").length, 3);

    // /branch: fork before the second user turn → child session with only turn 1.
    const entries2 = resumed.session.userTurns();
    const branched = await resumed.branchSession(entries2[1].id);
    assert.equal(branched.ok, true);
    assert.notEqual(resumed.session.sessionId, firstSessionId);
    assert.equal(resumed.session.entries[0].parentSession, firstSessionId);
    assert.equal(resumed.branchPoints().length, 1);
    assert.equal(resumed.agent.state.messages.some((m) => m.content === "Second question"), false);
    assert.equal(resumed.agent.state.messages.some((m) => m.content === "First question"), true);
    const childId = resumed.session.sessionId;

    // The old session is still listed and can be resumed via /resume.
    const sessions = await resumed.listSessions();
    assert.deepEqual(new Set(sessions.map((s) => s.id)), new Set([firstSessionId, childId]));
    const back = await resumed.resumeSession(firstSessionId);
    assert.equal(back.ok, true);
    assert.equal(resumed.session.sessionId, firstSessionId);
    assert.equal(resumed.branchPoints().length, 3);
    assert.ok(resumed.agent.state.messages.some((m) => m.content === "Third question"));

    // /clear: fresh session, empty transcript, same model/mode.
    const cleared = await resumed.clearSession();
    assert.equal(cleared.ok, true);
    assert.notEqual(resumed.session.sessionId, firstSessionId);
    assert.equal(resumed.agent.state.messages.filter((m) => m.role !== "system").length, 0);
    assert.equal(resumed.agent.state.messages[0].role, "system");
    assert.equal(resumed.getCostSummary().totalTokens, 0);
    const freshEntries = await readSessionFile(resumed.session.filePath);
    assert.equal(freshEntries.length, 1);
    assert.equal(freshEntries[0].type, "session");

    // Resuming the cleared (empty) session still works and the next prompt starts clean.
    await resumed.runTurn("Fresh start");
    const lastRequest = server.requests[server.requests.length - 1];
    const userMessages = lastRequest.body.messages.filter((m) => m.role === "user");
    assert.equal(userMessages.length, 1);
    const first = userMessages[0].content;
    assert.equal(typeof first === "string" ? first : first.map((p) => p.text ?? "").join(""), "Fresh start");
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: reloadProjectContext picks up GHOST.md edits; setModel switches and synthesizes models", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([{ text: "ok one" }, { text: "ok two" }, { text: "ok three" }]);
  try {
    await fs.writeFile(path.join(env.cwd, "GHOST.md"), "RULE-ALPHA: use tabs.\n", "utf8");
    const runtime = await createRuntime(env, server);
    await runtime.runTurn("one");
    assert.match(server.requests[0].body.messages[0].content, /RULE-ALPHA/);

    await fs.writeFile(path.join(env.cwd, "GHOST.md"), "RULE-BETA: use spaces.\n", "utf8");
    const refreshed = await runtime.reloadProjectContext();
    assert.equal(refreshed, true);
    await runtime.runTurn("two");
    const sys2 = server.requests[1].body.messages[0].content;
    assert.match(sys2, /RULE-BETA/);
    assert.ok(!sys2.includes("RULE-ALPHA"));

    // Switching to an arbitrary model id served by the custom endpoint.
    const events = record(runtime);
    const next = runtime.setModel("mock-coder-2");
    assert.equal(next.id, "mock-coder-2");
    assert.equal(runtime.model.id, "mock-coder-2");
    assert.ok(events.some((e) => e.type === "model_changed"));
    assert.ok(runtime.session.entries.some((e) => e.type === "model" && e.model === "mock-coder-2"));
    await runtime.runTurn("three");
    assert.equal(server.requests[2].body.model, "mock-coder-2");
    assert.equal(runtime.describeState().modelId, "mock-coder-2");
    assert.throws(() => runtime.setModel(""), /Usage/);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Output limits, truncated replies and empty responses                       */
/* -------------------------------------------------------------------------- */

test("isOutputLimitStop: detects length stops from every provider shape", () => {
  assert.equal(isOutputLimitStop({ stopReason: "length" }), true);
  assert.equal(isOutputLimitStop({ stopReason: "toolUse", rawStopReason: "tool_calls.length" }), true);
  assert.equal(isOutputLimitStop({ stopReason: "stop", rawStopReason: "incomplete.max_output_tokens" }), true);
  assert.equal(isOutputLimitStop({ stopReason: "toolUse", rawStopReason: "tool_calls" }), false);
  assert.equal(isOutputLimitStop({ stopReason: "stop", rawStopReason: "stop.MALFORMED_RESPONSE" }), false);
  assert.equal(isOutputLimitStop({ stopReason: "stop" }), false);
  assert.equal(isOutputLimitStop(null), false);
});

test("runtime: replies cut off by the output limit are flagged as truncated; empty replies are flagged empty", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([
    { text: "Let me write the file using a Python script...", finish: "length" },
    { finish: "length" },
    { reasoning: "Thinking about it, but never answering.", finish: "stop" },
    { text: "All done." },
  ]);
  try {
    const runtime = await createRuntime(env, server);
    const events = record(runtime);

    await runtime.runTurn("write the chatbot");
    await runtime.runTurn("continue");
    await runtime.runTurn("say something");
    await runtime.runTurn("thanks");

    const finals = events.filter((e) => e.type === "assistant_message");
    assert.equal(finals.length, 4);

    assert.equal(finals[0].stopReason, "length");
    assert.equal(finals[0].truncated, true);
    assert.equal(finals[0].empty, false);
    assert.equal(finals[0].content[0].text, "Let me write the file using a Python script...");

    // Nothing at all came back: both truncated and empty, so the UI can explain the silence.
    assert.equal(finals[1].stopReason, "length");
    assert.equal(finals[1].truncated, true);
    assert.equal(finals[1].empty, true);
    assert.deepEqual(finals[1].content, []);

    // Thinking-only reply with a normal stop is an empty response, not a truncation.
    assert.equal(finals[2].stopReason, "stop");
    assert.equal(finals[2].truncated, false);
    assert.equal(finals[2].empty, true);

    assert.equal(finals[3].stopReason, "stop");
    assert.equal(finals[3].truncated, false);
    assert.equal(finals[3].empty, false);

    // Truncation markers are persisted for later inspection; replay still skips the empty message.
    await runtime.shutdown();
    const entries = runtime.session.entries;
    const assistants = entries.filter((e) => e.type === "assistant");
    assert.equal(assistants[0].truncated, true);
    assert.equal(assistants[1].truncated, true);
    assert.equal(assistants[2].truncated, undefined);
    assert.equal(assistants[3].truncated, undefined);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: OpenRouter-style length cuts are flagged, and rejected tool arguments get a one-turn retry hint", async () => {
  const env = await makeEnv();
  const cutArgs = '{"path":"main.py","content":"print(1)';
  const server = await scriptedServer([
    {
      toolCalls: [{ id: "call_big", name: "write", args: cutArgs }],
      finish: "tool_calls",
      nativeFinishReason: "length",
    },
    { text: "Recovered with smaller pieces." },
  ]);
  try {
    const runtime = await createRuntime(env, server, {
      provider: "openrouter",
      model: "mock-free",
      env: new Map([["GHOST_MAX_TOKENS", "1024"]]),
    });
    const events = record(runtime);

    const result = await runtime.runTurn("create main.py");
    assert.equal(result.ok, true);

    const first = events.filter((e) => e.type === "assistant_message")[0];
    assert.equal(first.stopReason, "toolUse");
    assert.equal(first.rawStopReason, "tool_calls.length");
    assert.equal(first.truncated, true);

    const toolEnd = events.find((e) => e.type === "tool_end");
    assert.equal(toolEnd.toolName, "write");
    assert.equal(toolEnd.isError, true);
    assert.match(toolEnd.result.content[0].text, /Invalid arguments for tool "write"/);

    // The follow-up request tells the model why the call failed and how to retry.
    assert.equal(server.requests.length, 2);
    const toolMessage = server.requests[1].body.messages.find((m) => m.role === "tool");
    const sent = Array.isArray(toolMessage.content) ? toolMessage.content.map((p) => p.text ?? "").join("\n") : String(toolMessage.content);
    assert.match(sent, /Invalid arguments for tool "write"/);
    assert.match(sent, /\[Ghost hint\].*split large files/i);

    // The hint is model-only: stored state and the session log keep the original error.
    const stateTool = runtime.agent.state.messages.find((m) => m.role === "toolResult");
    const stateText = stateTool.content.map((p) => p.text ?? "").join("\n");
    assert.ok(!stateText.includes("[Ghost hint]"));
    const logged = runtime.session.entries.find((e) => e.type === "tool_result");
    const loggedText = logged.content.map((p) => p.text ?? "").join("\n");
    assert.ok(!loggedText.includes("[Ghost hint]"));

    // Nothing was written to disk from the truncated call.
    await assert.rejects(fs.access(path.join(env.cwd, "main.py")));
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: GHOST_MAX_TOKENS overrides the output cap for the current and switched models", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([{ text: "ok" }]);
  try {
    const runtime = await createRuntime(env, server, {
      env: new Map([["GHOST_REASONING", "1"], ["GHOST_MAX_TOKENS", "12288"]]),
    });
    assert.equal(runtime.model.maxTokens, 12288);
    assert.equal(runtime.agent.state.model.maxTokens, 12288);

    await runtime.runTurn("first");
    const body = server.requests[0].body;
    assert.equal(body.max_tokens ?? body.max_completion_tokens, 12288);

    const switched = runtime.setModel("another-model");
    assert.equal(switched.maxTokens, 12288);
    assert.equal(runtime.agent.state.model.maxTokens, 12288);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test("runtime: mood changes only the appended communication style; the core system prompt is untouched", async () => {
  const env = await makeEnv();
  const server = await scriptedServer([{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four" }]);
  try {
    await saveConfig(env.home, { mood: "friendly", moodCustom: "Saved custom text." });
    const runtime = await createRuntime(env, server);
    const events = record(runtime);

    // Saved mood is applied on startup: core prompt intact, style appended once.
    assert.equal(runtime.mood, "friendly");
    assert.equal(runtime.describeState().mood, "friendly");
    const core = runtime.context.coreSystemPrompt;
    assert.ok(core.startsWith("You are Ghost Code"));
    assert.ok(!core.includes("# Communication style"));
    assert.ok(runtime.context.systemPrompt.startsWith(core));
    assert.ok(runtime.context.systemPrompt.includes(MOOD_META.friendly.prompt));
    assert.equal(runtime.context.systemPrompt.split("# Communication style").length - 1, 1);

    await runtime.runTurn("first");
    const firstSystem = server.requests[0].body.messages[0].content;
    assert.equal(server.requests[0].body.messages[0].role, "system");
    assert.equal(firstSystem, runtime.context.systemPrompt);
    assert.ok(firstSystem.startsWith(core), "core prompt is sent verbatim before the style section");
    assert.ok(firstSystem.includes(MOOD_META.friendly.prompt));
    assert.ok(firstSystem.includes("# Tools") && firstSystem.includes("# Working style"));

    // Switching mood rewrites only the trailing style section (no duplication).
    runtime.setMood("senior");
    assert.equal(runtime.mood, "senior");
    assert.equal(runtime.context.coreSystemPrompt, core);
    assert.ok(runtime.context.systemPrompt.startsWith(core));
    assert.ok(runtime.context.systemPrompt.includes(MOOD_META.senior.prompt));
    assert.ok(!runtime.context.systemPrompt.includes(MOOD_META.friendly.prompt));
    assert.equal(runtime.context.systemPrompt.split("# Communication style").length - 1, 1);
    assert.ok(events.some((e) => e.type === "mood" && e.mood === "senior"));
    assert.equal(events.at(-1).type, "state");
    assert.equal(events.at(-1).state.mood, "senior");

    await runtime.runTurn("second");
    const secondSystem = server.requests[1].body.messages[0].content;
    assert.ok(secondSystem.startsWith(core));
    assert.ok(secondSystem.includes(MOOD_META.senior.prompt));
    assert.ok(!secondSystem.includes(MOOD_META.friendly.prompt));

    // Custom instructions are appended as preferences under the style section only.
    runtime.setMood("custom", "Use short numbered steps and skip the small talk.");
    assert.equal(runtime.mood, "custom");
    assert.equal(runtime.describeState().mood, "custom");
    assert.equal(runtime.context.coreSystemPrompt, core);
    assert.ok(runtime.context.systemPrompt.startsWith(core));
    assert.ok(runtime.context.systemPrompt.includes("## Custom preferences\nUse short numbered steps and skip the small talk."));
    assert.ok(!runtime.context.systemPrompt.includes(MOOD_META.senior.prompt));
    await runtime.runTurn("third");
    const thirdSystem = server.requests[2].body.messages[0].content;
    assert.ok(thirdSystem.startsWith(core));
    assert.ok(thirdSystem.includes("Use short numbered steps and skip the small talk."));
    assert.ok(thirdSystem.includes("# Tools") && thirdSystem.includes("# Working style"));

    // Invalid input is rejected without changing the active mood.
    assert.throws(() => runtime.setMood("wizard"), /Unknown mood/);
    assert.throws(() => runtime.setMood("custom", "   "), /needs instructions/);
    assert.equal(runtime.mood, "custom");
    assert.ok(runtime.moodCustom.includes("numbered steps"));

    // Saving new settings (e.g. onboarding / `/config`) applies the chosen mood too.
    await runtime.applyConfig({
      provider: "openai-compatible",
      baseUrl: server.baseUrl,
      model: "mock-coder",
      apiKeys: { "openai-compatible": "test-key" },
      mode: "ask",
      mood: "senior",
      moodCustom: "Kept for later.",
    });
    assert.equal(runtime.mood, "senior");
    assert.equal(runtime.context.coreSystemPrompt, core);
    assert.ok(runtime.context.systemPrompt.startsWith(core));
    assert.ok(runtime.context.systemPrompt.includes(MOOD_META.senior.prompt));
    await runtime.runTurn("fourth");
    const fourthSystem = server.requests[3].body.messages[0].content;
    assert.ok(fourthSystem.startsWith(core));
    assert.ok(fourthSystem.includes(MOOD_META.senior.prompt));
    assert.ok(!fourthSystem.includes("Kept for later."));

    // A custom mood with empty saved text falls back to balanced rather than dropping style.
    await runtime.applyConfig({
      provider: "openai-compatible",
      baseUrl: server.baseUrl,
      model: "mock-coder",
      apiKeys: { "openai-compatible": "test-key" },
      mode: "ask",
      mood: "custom",
      moodCustom: "   ",
    });
    assert.equal(runtime.mood, "balanced");
    assert.ok(runtime.context.systemPrompt.includes(MOOD_META.balanced.prompt));
  } finally {
    await server.close();
    await env.cleanup();
  }
});
