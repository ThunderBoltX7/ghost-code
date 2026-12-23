import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToString } from "ink";
import { html, GLYPH, formatDuration, formatSeconds, formatTokens, formatCount, clip, wrapPlain, spinnerFrame, SPINNER_FRAMES } from "../src/ui/html.js";
import { ThinkingBlock } from "../src/ui/ThinkingBlock.js";
import { MessageBlock, UserMessage, Notice, ShellBlock } from "../src/ui/MessageBlock.js";
import { ToolCard, DiffView, parseDiffLines, summarizeToolHeader, buildBodyItems, isInvalidArgsError, summarizeArgsError } from "../src/ui/ToolCard.js";
import { StatusBar, formatGitLabel } from "../src/ui/StatusBar.js";
import { PromptBox, SLASH_COMMANDS, filterCommands, rankMentions, scoreMention, resolveSlashEnter } from "../src/ui/PromptBox.js";
import { uiReducer, replayEntriesToItems, createUiState, assistantOutcomeNotice } from "../src/ui/App.js";

const render = (node, width = 90) => renderToString(node, { columns: width });
const lines = (text) => text.split("\n");

/* -------------------------------------------------------------------------- */
/* html helpers                                                               */
/* -------------------------------------------------------------------------- */

test("format helpers: durations, tokens, clips, wrapping, spinner", () => {
  assert.equal(formatDuration(420), "420ms");
  assert.equal(formatDuration(2400), "2.4s");
  assert.equal(formatDuration(65000), "1m 05s");
  assert.equal(formatSeconds(2400), "2.4s");
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(12400), "12.4k");
  assert.equal(formatTokens(128000), "128k");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(1_250_000), "1.3M");
  assert.equal(formatCount(1234567), "1,234,567");
  assert.equal(clip("abcdefghij", 5), "abcd…");
  assert.equal(clip("abc", 5), "abc");
  assert.deepEqual(wrapPlain("one two three four", 8), ["one two", "three", "four"]);
  assert.equal(spinnerFrame(0), SPINNER_FRAMES[0]);
  assert.equal(spinnerFrame(SPINNER_FRAMES.length), SPINNER_FRAMES[0]);
});

/* -------------------------------------------------------------------------- */
/* StatusBar                                                                  */
/* -------------------------------------------------------------------------- */

test("StatusBar: single line with product, mode, git state, model and context usage", () => {
  const text = render(
    html`<${StatusBar}
      info=${{ mode: "ask", modelId: "gpt-4o", context: { used: 12400, max: 128000, percent: 10 } }}
      git=${{ isRepo: true, branch: "main", dirty: true }}
      width=${90}
    />`,
    90,
  );
  const all = lines(text);
  assert.equal(all.length, 1);
  assert.equal(all[0].length, 90);
  assert.match(all[0], /^Ghost Code · ask mode\s+git:\(main\*\) · gpt-4o · 12\.4k \/ 128k tok \(10%\)$/);

  const auto = render(
    html`<${StatusBar} info=${{ mode: "auto", modelId: "m", context: { used: 0, max: 1000, percent: 0 } }} git=${{ isRepo: false }} width=${60} />`,
    60,
  );
  assert.match(auto, /Ghost Code · auto-accept/);
  assert.ok(!auto.includes("git:("));
  assert.equal(auto.length, 60);

  const plan = render(
    html`<${StatusBar} info=${{ mode: "plan", modelId: "m", context: { used: 128000, max: 128000, percent: 100 } }} git=${{ isRepo: true, branch: "dev", dirty: false }} width=${70} />`,
    70,
  );
  assert.match(plan, /plan mode/);
  assert.match(plan, /git:\(dev\)/);
  assert.match(plan, /\(100%\)/);

  const friendly = render(
    html`<${StatusBar} info=${{ mode: "ask", mood: "friendly", modelId: "m", context: { used: 12400, max: 128000, percent: 10 } }} git=${{ isRepo: true, branch: "main", dirty: false }} width=${90} />`,
    90,
  );
  assert.match(lines(friendly)[0], /^Ghost Code · ask mode · friendly\s+git:\(main\) · m · 12\.4k \/ 128k tok \(10%\)$/);
  assert.equal(lines(friendly)[0].length, 90);

  const custom = render(html`<${StatusBar} info=${{ mode: "plan", mood: "custom", modelId: "m", context: { used: 0, max: 1000, percent: 0 } }} git=${{ isRepo: false }} width=${70} />`, 70);
  assert.match(custom, /plan mode · custom/);
  assert.match(custom, /custom/);

  assert.equal(formatGitLabel({ isRepo: false }), null);
  assert.equal(formatGitLabel({ isRepo: true, branch: "main", dirty: false }), "git:(main)");
  assert.equal(formatGitLabel({ isRepo: true, branch: "main", dirty: true }), "git:(main*)");
});

/* -------------------------------------------------------------------------- */
/* ThinkingBlock                                                              */
/* -------------------------------------------------------------------------- */

test("ThinkingBlock: live spinner with preview, collapsed summary, expanded trace", () => {
  const longThought = Array.from({ length: 8 }, (_, i) => `thought line ${i + 1}`).join("\n");
  const liveOut = render(html`<${ThinkingBlock} text=${longThought} live=${true} durationMs=${2400} width=${90} tick=${0} />`);
  const liveLines = lines(liveOut);
  assert.match(liveLines[0], /^⠋ Thinking\.\.\. 2\.4s$/);
  assert.ok(liveLines.length <= 5, "live preview is capped at 4 lines + header");
  assert.match(liveLines[0], /^⠋ Thinking\.\.\. 2\.4s$/);
  assert.match(liveOut, /thought line 8/);
  assert.ok(!liveOut.includes("thought line 1\n"));

  const collapsed = render(html`<${ThinkingBlock} text=${longThought} durationMs=${2400} width=${90} />`);
  assert.equal(collapsed, "  ▸ Thought for 2.4s");

  const expanded = render(html`<${ThinkingBlock} text=${longThought} durationMs=${2400} expanded=${true} width=${90} />`);
  assert.match(expanded, /▾ Thought for 2\.4s/);
  assert.match(expanded, /thought line 1/);
  assert.match(expanded, /thought line 8/);
});

/* -------------------------------------------------------------------------- */
/* MessageBlock / UserMessage / Notice / ShellBlock                           */
/* -------------------------------------------------------------------------- */

test("MessageBlock: markdown headings, lists, inline styles and code fences", () => {
  const md = [
    "# Title",
    "",
    "Some **bold** and `inline` text.",
    "",
    "- item one",
    "- item two",
    "",
    "1. first",
    "2. second",
    "",
    "```js",
    "const x = 1;",
    "```",
  ].join("\n");
  const out = render(html`<${MessageBlock} text=${md} width=${80} />`, 80);
  assert.match(out, /^# Title$/m);
  assert.match(out, /^Some bold and inline text\.$/m);
  assert.match(out, /^  • item one$/m);
  assert.match(out, /^  1\. first$/m);
  assert.match(out, /^  const x = 1;$/m);
  assert.ok(!out.includes("```"));
});

test("UserMessage / Notice / ShellBlock render compact, low-chrome rows", () => {
  const userOut = render(html`<${UserMessage} text="Fix the bug in @src/app.js" attachments=${["src/app.js", "src/util.js"]} />`);
  assert.match(userOut, /^> Fix the bug in @src\/app\.js$/m);
  assert.match(userOut, /2 files attached: src\/app\.js, src\/util\.js/);

  const steerOut = render(html`<${UserMessage} text="also update docs" steer=${true} />`);
  assert.match(steerOut, /↳ also update docs/);

  const noticeOut = render(html`<${Notice} tone="success" text="Created GHOST.md" width=${80} />`);
  assert.match(noticeOut, /✓ Created GHOST\.md/);
  const errorOut = render(html`<${Notice} tone="error" text="Something broke" width=${80} />`);
  assert.match(errorOut, /✗ Something broke/);

  const shellOut = render(
    html`<${ShellBlock} command="git status --short" output=${"M a.js\n?? b.js"} exitCode=${0} durationMs=${320} width=${80} />`,
  );
  const shellLines = lines(shellOut);
  assert.match(shellLines[0], /^✓ \$ git status --short \(exit 0 · 320ms\)$/);
  assert.match(shellOut, / M a\.js/);
  assert.match(shellOut, /\?\? b\.js/);

  const failing = render(html`<${ShellBlock} command="npm test" output=${Array.from({ length: 9 }, (_, i) => `out ${i + 1}`).join("\n")} exitCode=${1} durationMs=${1500} width=${80} />`);
  assert.match(failing, /^✗ \$ npm test \(exit 1 · 1\.5s\)$/m);
  assert.match(failing, /out 4/);
  assert.ok(!failing.includes("out 5"));
  assert.match(failing, /… \+5 more lines \(Ctrl\+O to expand\)/);

  const empty = render(html`<${ShellBlock} command="true" output="" exitCode=${0} durationMs=${5} width=${80} />`);
  assert.match(empty, /\(no output\)/);
});

/* -------------------------------------------------------------------------- */
/* ToolCard                                                                   */
/* -------------------------------------------------------------------------- */

test("summarizeToolHeader: running / done / error formats", () => {
  assert.equal(
    summarizeToolHeader({ toolName: "read", args: { path: "src/core/runtime.js" }, status: "running" }).text,
    "● read src/core/runtime.js",
  );
  assert.equal(
    summarizeToolHeader({
      toolName: "edit",
      args: { path: "src/ui/App.js" },
      status: "done",
      result: { details: { kind: "edit", path: "src/ui/App.js", additions: 14, deletions: 3 } },
    }).text,
    "✓ edit src/ui/App.js (+14 -3)",
  );
  assert.equal(
    summarizeToolHeader({
      toolName: "bash",
      args: { command: "npm test" },
      status: "error",
      result: { content: [{ type: "text", text: "tests failed" }], details: { kind: "bash", command: "npm test", exitCode: 1, output: "tests failed" }, isError: true },
    }).text,
    "✗ bash npm test (exit 1)",
  );
  assert.equal(
    summarizeToolHeader({
      toolName: "write",
      args: { path: "a.js" },
      status: "error",
      result: { content: [{ type: "text", text: "Permission denied" }], details: { kind: "write", path: "a.js", rejected: true }, isError: true },
    }).text,
    "✗ write a.js (rejected)",
  );
  assert.equal(
    summarizeToolHeader({
      toolName: "write",
      args: { path: "a.js" },
      status: "error",
      result: { content: [], details: { kind: "write", path: "a.js", blocked: true }, isError: true },
    }).text,
    "✗ write a.js (blocked by plan mode)",
  );
  assert.equal(
    summarizeToolHeader({
      toolName: "read",
      args: { path: "a.js" },
      status: "done",
      result: { details: { kind: "read", path: "a.js", offset: 1, endLine: 20, totalLines: 50 } },
    }).text,
    "✓ read a.js (lines 1-20 of 50)",
  );
});

test("ToolCard: read output is collapsed to 4 lines with an expand hint, Ctrl+O expands", () => {
  const output = Array.from({ length: 9 }, (_, i) => `${String(i + 1).padStart(3)}| const v${i + 1} = ${i + 1};`).join("\n");
  const result = { content: [], details: { kind: "read", path: "a.js", offset: 1, endLine: 9, totalLines: 9, output }, isError: false };
  const collapsed = render(html`<${ToolCard} toolCallId="t" toolName="read" args=${{ path: "a.js" }} status="done" result=${result} width=${90} />`);
  const rows = lines(collapsed);
  assert.equal(rows[0], "✓ read a.js (lines 1-9 of 9)");
  assert.match(rows[1], /1\s+│ const v1 = 1;/);
  assert.match(collapsed, /const v4 = 4;/);
  assert.ok(!collapsed.includes("const v5 = 5;"));
  assert.match(collapsed, /… \+5 more lines \(Ctrl\+O to expand\)/);

  const expanded = render(html`<${ToolCard} toolCallId="t" toolName="read" args=${{ path: "a.js" }} status="done" result=${result} expanded=${true} width=${90} />`);
  assert.match(expanded, /const v9 = 9;/);
  assert.ok(!expanded.includes("Ctrl+O"));
});

test("DiffView: parses unified diffs into hunk/add/del/ctx lines with line numbers", () => {
  const patch = [
    "--- a/x.js",
    "+++ b/x.js",
    "@@ -10,3 +10,4 @@",
    " keep();",
    "-old();",
    "+new();",
    "+extra();",
    " tail();",
  ].join("\n");
  const parsed = parseDiffLines(patch);
  assert.deepEqual(parsed.map((l) => l.kind), ["hunk", "ctx", "del", "add", "add", "ctx"]);
  assert.deepEqual(parsed[1], { kind: "ctx", oldNo: 10, newNo: 10, text: "keep();" });
  assert.deepEqual(parsed[2], { kind: "del", oldNo: 11, newNo: null, text: "old();" });
  assert.deepEqual(parsed[3], { kind: "add", oldNo: null, newNo: 11, text: "new();" });
  assert.deepEqual(parsed[5], { kind: "ctx", oldNo: 12, newNo: 13, text: "tail();" });

  const out = render(html`<${DiffView} patch=${patch} expanded=${true} width=${80} />`, 80);
  assert.match(out, /@@ -10,3 \+10,4 @@/);
  assert.match(out, /10\s+10\s+ keep\(\);/);
  assert.match(out, /11\s+-\sold\(\);/);
  assert.match(out, /\s+11 \+ new\(\);/);
  assert.match(out, /\s+12 \+ extra\(\);/);
});

test("ToolCard: edit diff, permission bar with [y] [a] [s] [n], and plan-mode blocked error", () => {
  const patch = ["--- a/a.js", "+++ b/a.js", "@@ -1,2 +1,3 @@", " one", "-two", "+TWO", "+three"].join("\n");
  const done = render(
    html`<${ToolCard} toolCallId="e1" toolName="edit" args=${{ path: "src/a.js" }} status="done" durationMs=${4} result=${{ content: [], details: { kind: "edit", path: "src/a.js", patch, additions: 2, deletions: 1 }, isError: false }} width=${90} />`,
  );
  assert.match(lines(done)[0], /^✓ edit src\/a\.js \(\+2 -1\)$/);
  assert.match(done, /\+ TWO/);
  assert.match(done, /- two/);
  assert.match(done, /… \+1 more line \(Ctrl\+O to expand\)/);

  const pending = render(
    html`<${ToolCard}
      toolCallId="w1"
      toolName="write"
      args=${{ path: "src/new.js" }}
      status="running"
      permission=${{ id: "w1", tool: "write", summary: "src/new.js", preview: { kind: "diff", patch, additions: 2, deletions: 1 } }}
      startedAt=${Date.now() - 400}
      width=${110}
      tick=${0}
    />`,
    110,
  );
  assert.match(lines(pending)[0], /^● write src\/new\.js \(awaiting approval\)$/);
  assert.match(pending, /⚠ Allow write src\/new\.js/);
  assert.match(pending, /\(\+2 -1\)\?/);
  assert.match(pending, /\[y\] Allow once/);
  assert.match(pending, /\[a\] Always allow write this session/);
  assert.match(pending, /\[s\] Switch to Auto-Accept/);
  assert.match(pending, /\[n\] Reject/);

  const rejected = render(
    html`<${ToolCard} toolCallId="w2" toolName="write" args=${{ path: "src/new.js" }} status="error" result=${{ content: [{ type: "text", text: "Permission denied" }], details: { kind: "write", path: "src/new.js", rejected: true, output: "Permission denied" }, isError: true }} width=${90} />`,
  );
  assert.match(lines(rejected)[0], /^✗ write src\/new\.js \(rejected\)$/);
});

test("ToolCard: bash streaming tail, grep and ls bodies", () => {
  const running = render(
    html`<${ToolCard} toolCallId="b1" toolName="bash" args=${{ command: "npm test" }} status="running" liveOutput=${"a\nb\nc\nd\ne\nf"} startedAt=${Date.now() - 1200} width=${90} tick=${0} />`,
  );
  assert.match(running, /^● bash npm test \(\d+\.\ds\)$/m);
  assert.ok(!running.includes("\n  a\n"));
  assert.match(running, /\n  f/);

  const grep = render(
    html`<${ToolCard} toolCallId="g1" toolName="grep" args=${{ pattern: "TODO", path: "src" }} status="done" result=${{ content: [], details: { kind: "grep", pattern: "TODO", path: "src", matches: 2, files: 1, output: "src/a.js:3: // TODO one\nsrc/a.js:9: // TODO two\n\n2 matches in 1 file." }, isError: false }} width=${90} />`,
  );
  assert.match(lines(grep)[0], /^✓ grep "TODO" in src \(2 matches in 1 file\)$/);
  assert.match(grep, /src\/a\.js:3: \/\/ TODO one/);
  assert.match(grep, /src\/a\.js:9: \/\/ TODO two/);
  assert.ok(!grep.includes("2 matches in 1 file."));

  const ls = render(
    html`<${ToolCard} toolCallId="l1" toolName="ls" args=${{ path: "." }} status="done" result=${{ content: [], details: { kind: "ls", path: ".", entries: ["src/", "package.json", "README.md"], output: "" }, isError: false }} width=${90} />`,
  );
  assert.match(lines(ls)[0], /^✓ ls \. \(3 entries\)$/);
  assert.match(ls, /\n  src\/\n  package\.json\n  README\.md/);

  const items = buildBodyItems({ toolName: "ls", result: { details: { kind: "ls", entries: [{ name: "lib", dir: true }, { name: "a.txt", dir: false }] } }, liveOutput: "", permission: null, status: "done" });
  assert.deepEqual(items, [
    { kind: "ls", text: "lib/", dir: true },
    { kind: "ls", text: "a.txt", dir: false },
  ]);
});

/* -------------------------------------------------------------------------- */
/* PromptBox (static render + fuzzy helpers)                                  */
/* -------------------------------------------------------------------------- */

test("PromptBox: hairlines, prompt prefix, placeholder and hint line", () => {
  const out = render(html`<${PromptBox} cwd=${process.cwd()} width=${70} />`, 70);
  const rows = lines(out);
  assert.equal(rows[0], GLYPH.hairline.repeat(70));
  assert.equal(rows[rows.length - 1], GLYPH.hairline.repeat(70));
  assert.match(rows[1], /^> /);
  assert.match(out, /Ask Ghost Code to build something/);

  const hint = render(html`<${PromptBox} cwd=${process.cwd()} width=${70} hint="Press Ctrl+C again to quit" />`, 70);
  assert.match(hint, /Press Ctrl\+C again to quit/);

  const steering = render(html`<${PromptBox} cwd=${process.cwd()} width=${70} busy=${true} />`, 70);
  assert.match(steering, /Steer the running agent/);
});

test("PromptBox helpers: slash filtering covers every command, mention ranking prefers basenames", () => {
  assert.equal(SLASH_COMMANDS.length, 13);
  for (const name of ["help", "model", "mode", "mood", "undo", "diff", "compact", "init", "resume", "branch", "cost", "clear"]) {
    assert.ok(SLASH_COMMANDS.some((c) => c.name === name), `missing slash command ${name}`);
  }
  assert.deepEqual(filterCommands("co").map((c) => c.name), ["config","compact", "cost"]);
  assert.equal(filterCommands("mod")[0].name, "model");
  // An exact name beats a longer command that merely starts with the query.
  assert.equal(filterCommands("mode")[0].name, "mode");
  assert.equal(filterCommands("mood")[0].name, "mood");
  assert.equal(filterCommands("model")[0].name, "model");
  assert.equal(resolveSlashEnter("/mood", SLASH_COMMANDS.find((c) => c.name === "mood")), "submit");
  assert.equal(resolveSlashEnter("/moo", SLASH_COMMANDS.find((c) => c.name === "mood")), "complete");
  assert.equal(filterCommands("clear")[0].name, "clear");
  assert.equal(filterCommands("plan").length, 0);
  assert.equal(filterCommands("zzzz").length, 0);
  assert.ok(scoreMention("src/ui/App.js", "app") < scoreMention("src/ui/App.js", "zzz"));
  assert.equal(scoreMention("src/ui/App.js", "zzz"), Infinity);
  const ranked = rankMentions(["docs/readme.md", "src/ui/App.js", "src/app.js", "README.md", "src/core/app-loader.js"], "app");
  assert.equal(ranked.length, 3);
  assert.ok(ranked.includes("src/ui/App.js"));
  assert.ok(ranked.every((f) => /app/i.test(f)));
  assert.deepEqual(rankMentions(["README.md"], "app"), []);
});

/* -------------------------------------------------------------------------- */
/* Reducer                                                                    */
/* -------------------------------------------------------------------------- */

function baseState() {
  return { items: [{ id: "i0", type: "header", cwd: "/x", model: "m" }], active: [], activeShell: null, seq: 0, epoch: 0, expanded: false };
}

test("uiReducer: streams thinking and text, finalizes them into scrollback", () => {
  let state = baseState();
  state = uiReducer(state, { type: "thinking_start", at: 1000 });
  state = uiReducer(state, { type: "thinking_delta", delta: "Let me " });
  state = uiReducer(state, { type: "thinking_delta", delta: "think." });
  assert.equal(state.active.length, 1);
  assert.equal(state.active[0].text, "Let me think.");
  state = uiReducer(state, { type: "thinking_end", content: "Let me think.", at: 3400 });
  assert.equal(state.active.length, 0);
  assert.deepEqual(state.items[1], { id: state.items[1].id, type: "thinking", text: "Let me think.", durationMs: 2400 });

  state = uiReducer(state, { type: "text_start", at: 3500 });
  state = uiReducer(state, { type: "text_delta", delta: "Hello " });
  state = uiReducer(state, { type: "text_delta", delta: "world" });
  assert.equal(state.active[0].text, "Hello world");
  state = uiReducer(state, { type: "text_end", content: "Hello world", at: 3600 });
  assert.equal(state.active.length, 0);
  assert.equal(state.items[2].type, "text");
  assert.equal(state.items[2].text, "Hello world");

  // Whitespace-only blocks are discarded.
  state = uiReducer(state, { type: "thinking_start", at: 4000 });
  state = uiReducer(state, { type: "thinking_delta", delta: "  \n" });
  state = uiReducer(state, { type: "thinking_end", content: "  \n", at: 4100 });
  assert.equal(state.items.length, 3);

  // Deltas arriving without an explicit start create the block lazily.
  state = uiReducer(state, { type: "text_delta", delta: "streamed later" });
  assert.equal(state.active[0].type, "text");
  state = uiReducer(state, { type: "finalize_live", at: 5000 });
  assert.equal(state.active.length, 0);
  assert.equal(state.items[state.items.length - 1].text, "streamed later");
});

test("uiReducer: tool lifecycle, permission attach/resolve and error status", () => {
  let state = baseState();
  state = uiReducer(state, { type: "tool_start", toolCallId: "t1", toolName: "write", args: { path: "a.js" }, at: 1000 });
  assert.equal(state.active[0].status, "running");
  state = uiReducer(state, { type: "permission_request", request: { id: "t1", tool: "write", summary: "a.js" } });
  assert.equal(state.active[0].permission.summary, "a.js");
  state = uiReducer(state, { type: "permission_resolved", requestId: "t1", action: "once" });
  assert.equal(state.active[0].permission.resolved, "once");
  state = uiReducer(state, { type: "tool_update", toolCallId: "t1", output: "partial" });
  assert.equal(state.active[0].output, "partial");
  state = uiReducer(state, { type: "tool_end", toolCallId: "t1", toolName: "write", result: { content: [], details: { kind: "write", additions: 2, deletions: 0 }, isError: false }, isError: false, durationMs: 120, at: 1120 });
  assert.equal(state.active.length, 0);
  const done = state.items[state.items.length - 1];
  assert.equal(done.type, "tool");
  assert.equal(done.status, "done");
  assert.equal(done.durationMs, 120);
  assert.equal(done.result.details.additions, 2);

  // Tool end without a start (e.g. after replay) still lands in scrollback.
  state = uiReducer(state, { type: "tool_end", toolCallId: "t2", toolName: "bash", result: { content: [], details: { exitCode: 1 }, isError: true }, isError: true, durationMs: 30, at: 2000 });
  const err = state.items[state.items.length - 1];
  assert.equal(err.status, "error");
  assert.equal(err.isError, true);

  state = uiReducer(state, { type: "push", item: { type: "notice", tone: "info", text: "note" } });
  assert.equal(state.items[state.items.length - 1].text, "note");
});

test("uiReducer: shell passthrough, expand toggle and history replacement", () => {
  let state = baseState();
  state = uiReducer(state, { type: "shell_start", id: "sh1", command: "ls", at: 100 });
  assert.equal(state.activeShell.command, "ls");
  state = uiReducer(state, { type: "shell_update", id: "sh1", output: "a\nb" });
  assert.equal(state.activeShell.output, "a\nb");
  state = uiReducer(state, { type: "shell_end", id: "sh1", result: { output: "a\nb\n", exitCode: 0, durationMs: 50 }, at: 150 });
  assert.equal(state.activeShell, null);
  assert.equal(state.items[1].type, "shell");
  assert.equal(state.items[1].output, "a\nb\n");

  const before = state.epoch;
  state = uiReducer(state, { type: "toggle_expand" });
  assert.equal(state.expanded, true);
  assert.equal(state.epoch, before + 1);
  state = uiReducer(state, { type: "toggle_expand" });
  assert.equal(state.expanded, false);

  state = uiReducer(state, { type: "replace_history", items: [{ type: "header", cwd: "/x", model: "m" }, { type: "text", text: "hi" }] });
  assert.equal(state.items.length, 2);
  assert.ok(state.items.every((item) => item.id));
  assert.equal(state.active.length, 0);
  assert.equal(state.activeShell, null);
});

/* -------------------------------------------------------------------------- */
/* Session replay                                                             */
/* -------------------------------------------------------------------------- */

test("replayEntriesToItems: rebuilds user, thinking, text, paired tools and compaction marker", () => {
  const entries = [
    { type: "session", id: "s1" },
    { type: "user", id: "u0", text: "old question" },
    { type: "assistant", id: "a0", content: [{ type: "text", text: "old answer" }] },
    { type: "compaction", id: "c1", summary: "Summary of old turn.", olderMessages: 2 },
    { type: "user", id: "u1", text: "new question", attachments: ["a.js"] },
    {
      type: "assistant",
      id: "a1",
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.js" } },
        { type: "toolCall", id: "call_missing", name: "bash", arguments: { command: "ls" } },
      ],
    },
    { type: "tool_result", id: "r1", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "1| x" }], details: { kind: "read", path: "a.js", output: "1| x" }, isError: false, durationMs: 12 },
    { type: "assistant", id: "a2", content: [{ type: "text", text: "Final answer." }], stopReason: "stop" },
    { type: "shell", id: "sh1", command: "git status", output: "clean", exitCode: 0, inject: true },
  ];
  const items = replayEntriesToItems(entries);
  assert.deepEqual(items.map((i) => i.type), ["compaction", "user", "thinking", "tool", "text", "shell"]);
  assert.equal(items[0].summary, "Summary of old turn.");
  assert.equal(items[1].text, "new question");
  assert.deepEqual(items[1].attachments, ["a.js"]);
  assert.equal(items[2].text, "hmm");
  assert.equal(items[3].toolCallId, "call_1");
  assert.equal(items[3].toolName, "read");
  assert.equal(items[3].status, "done");
  assert.equal(items[3].durationMs, 12);
  assert.equal(items[4].text, "Final answer.");
  assert.equal(items[5].command, "git status");
  // The dangling tool call and pre-compaction turns never surface.
  assert.ok(!JSON.stringify(items).includes("call_missing"));
  assert.ok(!JSON.stringify(items).includes("old answer"));
});

test("createUiState: header first, replay of existing entries, resumed notice", () => {
  const runtime = {
    cwd: "/workspace",
    model: { id: "mock-model" },
    session: {
      sessionId: "s-1",
      entries: [
        { type: "session", id: "s-1" },
        { type: "user", id: "u1", text: "hello" },
        { type: "assistant", id: "a1", content: [{ type: "text", text: "hi" }] },
      ],
      userTurns: () => [{ id: "u1" }],
    },
  };
  const state = createUiState({ runtime, cwd: "/workspace" });
  assert.deepEqual(state.items.map((i) => i.type), ["header", "user", "text", "notice"]);
  assert.match(state.items[3].text, /Resumed session s-1 · 1 turn in history/);
  assert.equal(state.active.length, 0);
  assert.equal(state.epoch, 0);

  const fresh = createUiState({ runtime: { ...runtime, session: { ...runtime.session, entries: [{ type: "session", id: "s-2" }] } }, cwd: "/workspace" });
  assert.deepEqual(fresh.items.map((i) => i.type), ["header"]);
});

test("assistantOutcomeNotice: explains cut-off and empty replies, stays quiet otherwise", () => {
  const model = { maxTokens: 4096 };
  const cut = assistantOutcomeNotice({ stopReason: "length", truncated: true, empty: false }, model);
  assert.equal(cut.tone, "warn");
  assert.match(cut.text, /Response cut off at the model's output limit \(4\.1k tokens\)/);
  assert.match(cut.text, /continue/);

  const cutEmpty = assistantOutcomeNotice({ stopReason: "length", truncated: true, empty: true }, model);
  assert.match(cutEmpty.text, /hit its output limit \(4\.1k tokens\) before writing an answer/);

  const empty = assistantOutcomeNotice({ stopReason: "stop", truncated: false, empty: true }, model);
  assert.match(empty.text, /returned an empty response/);

  assert.equal(assistantOutcomeNotice({ stopReason: "stop", truncated: false, empty: false }, model), null);
  // Errors and interrupts already have their own notices.
  assert.equal(assistantOutcomeNotice({ stopReason: "error", errorMessage: "boom", empty: true }, model), null);
  assert.equal(assistantOutcomeNotice({ stopReason: "aborted", empty: true }, model), null);
  assert.equal(assistantOutcomeNotice({ stopReason: "stop", errorMessage: "oops", empty: true }, model), null);

  // Without a known model limit the notice still appears without a made-up cap.
  const noModel = assistantOutcomeNotice({ stopReason: "length", truncated: true, empty: false }, null);
  assert.match(noModel.text, /output limit\. Type "continue"/);
  assert.ok(!/tokens\)/.test(noModel.text));
});

test("ToolCard: invalid tool-call arguments show a friendly explanation, not the raw payload", () => {
  const raw = `Invalid arguments for tool "write": Unterminated string in JSON at position 14196 (line 1 column 14197)\n\nReceived arguments:\n{"path":"main.py","content":"${"x".repeat(500)}"}`;
  const result = { content: [{ type: "text", text: raw }], details: {}, isError: true };
  assert.equal(isInvalidArgsError(raw), true);
  assert.equal(isInvalidArgsError("Permission denied"), false);
  assert.equal(
    summarizeArgsError(raw),
    'Invalid arguments for tool "write": Unterminated string in JSON at position 14196 (line 1 column 14197)',
  );

  assert.equal(summarizeToolHeader({ toolName: "write", args: {}, status: "error", result }).text, "✗ write … (invalid arguments, not executed)");

  const out = render(html`<${ToolCard} toolCallId="t" toolName="write" args=${{}} status="error" result=${result} width=${100} />`);
  assert.match(out, /✗ write … \(invalid arguments, not executed\)/);
  assert.match(out, /arguments were invalid or incomplete, so this call did not run/);
  assert.match(out, /Unterminated string in JSON at position 14196/);
  assert.match(out, /usually happens when a reply is cut off at the model's output limit/);
  assert.ok(!out.includes("Received arguments:"));
  assert.ok(!out.includes("xxxxxxxxxx"));

  const validation = 'Validation failed for tool "write":\n  - content: missing\n\nReceived arguments:\n{\n  "path": "main.py"\n}';
  const body = buildBodyItems({
    toolName: "write",
    status: "error",
    result: { content: [{ type: "text", text: validation }], details: {}, isError: true },
  });
  assert.equal(body[0].kind, "hint");
  assert.equal(body[1].kind, "argerr");
  assert.equal(body[1].text, 'Validation failed for tool "write": · - content: missing');
  assert.ok(!body.some((item) => item.text?.includes("main.py")));
});

test("resolveSlashEnter: an exactly typed command runs on Enter; partial prefixes complete for arguments", () => {
  const mode = SLASH_COMMANDS.find((c) => c.name === "mode");
  const model = SLASH_COMMANDS.find((c) => c.name === "model");
  const help = SLASH_COMMANDS.find((c) => c.name === "help");
  assert.equal(resolveSlashEnter("/mode", mode), "submit");
  assert.equal(resolveSlashEnter("/MODE", mode), "submit");
  assert.equal(resolveSlashEnter("/mod", mode), "complete");
  assert.equal(resolveSlashEnter("/model", model), "submit");
  assert.equal(resolveSlashEnter("/mo", model), "complete");
  assert.equal(resolveSlashEnter("/help", help), "submit");
  assert.equal(resolveSlashEnter("/hel", help), "submit");
  assert.equal(resolveSlashEnter("/", mode), "complete");
  assert.equal(resolveSlashEnter("", null), "submit");
});
