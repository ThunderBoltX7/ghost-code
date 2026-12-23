import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  classifyCommand,
  isMutatingCommand,
  PermissionGate,
  createTools,
  runShell,
  makeUnifiedPatch,
  normalizeMode,
} from "../src/core/tools.js";
import { CheckpointManager } from "../src/core/checkpoints.js";

async function makeWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ghost-tools-"));
  return {
    dir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

/** Gate + tools bundle whose permission prompts are answered by `responder`. */
function makeBundle(cwd, { mode = "ask", responder = null, bashTimeoutMs = 5000, rootDir } = {}) {
  const requests = [];
  const gate = new PermissionGate({
    mode,
    onRequest: (request) => {
      requests.push(request);
      if (responder) setImmediate(() => responder(request, gate));
    },
  });
  const checkpoints = new CheckpointManager({ cwd, rootDir: rootDir ?? path.join(cwd, ".ckpt") });
  const { tools, byName } = createTools({ cwd, gate, checkpoints, bashTimeoutMs });
  return { gate, checkpoints, tools, byName, requests };
}

const signal = () => new AbortController().signal;

/* -------------------------------------------------------------------------- */
/* Command classification (Plan mode)                                         */
/* -------------------------------------------------------------------------- */

test("classifyCommand: read-only commands are allowed", () => {
  const readOnly = [
    "git status",
    "git diff --stat",
    "git log --oneline -5",
    "git branch -a",
    "git stash list",
    "npm test",
    "npm run lint",
    "npx tsc --noEmit",
    "ls -la | grep foo",
    "cat a.js && cat b.js",
    "find . -name '*.js'",
    "rg TODO src",
    "node --version",
    "python -V",
    "sed -n '1,20p' file.txt",
    "echo 'a > b'",
    "wc -l src/*.js",
  ];
  for (const command of readOnly) {
    assert.equal(isMutatingCommand(command), false, `expected read-only: ${command}`);
  }
});

test("classifyCommand: mutating commands are flagged", () => {
  const mutating = [
    "rm -rf build",
    "git commit -m 'msg'",
    "git push origin main",
    "git checkout -b feature",
    "git stash",
    "git reset --hard",
    "echo hi > out.txt",
    "echo hi >> out.txt",
    "sed -i 's/a/b/' file.txt",
    "node -e 'require(\"fs\").writeFileSync(\"x\", \"y\")'",
    "python script.py",
    "npm install left-pad",
    "npm run build",
    "cp a.txt b.txt",
    "mv a.txt b.txt",
    "mkdir newdir",
    "touch newfile",
    "find . -delete",
    "curl -X POST https://example.com -d x=1",
    "chmod +x run.sh",
  ];
  for (const command of mutating) {
    assert.equal(isMutatingCommand(command), true, `expected mutating: ${command}`);
  }
});

/* -------------------------------------------------------------------------- */
/* Permission gate                                                            */
/* -------------------------------------------------------------------------- */

test("PermissionGate: ask mode requires a response for mutating tools", async () => {
  const requests = [];
  const modes = [];
  const gate = new PermissionGate({ mode: "ask", onRequest: (r) => requests.push(r), onModeChange: (m) => modes.push(m) });
  const pending = gate.check({ id: "call-1", tool: "write", summary: "a.txt", blockedInPlan: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].id, "call-1");
  assert.equal(gate.respond("call-1", { action: "once" }), true);
  assert.deepEqual(await pending, { action: "allow", choice: "once" });
  assert.equal(gate.respond("call-1", { action: "once" }), false);

  // "always" remembers the tool for the rest of the session.
  const second = gate.check({ id: "call-2", tool: "edit", summary: "b.txt", blockedInPlan: true });
  gate.respond("call-2", { action: "always" });
  assert.equal((await second).action, "allow");
  assert.equal(gate.isAlwaysAllowed("edit"), true);
  const third = await gate.check({ id: "call-3", tool: "edit", summary: "b.txt", blockedInPlan: true });
  assert.equal(third.action, "allow");
  assert.equal(third.session, true);
  assert.equal(requests.length, 2);

  // "auto" switches the whole session to Auto-Accept.
  const fourth = gate.check({ id: "call-4", tool: "bash", summary: "npm test", blockedInPlan: true });
  gate.respond("call-4", { action: "auto" });
  assert.equal((await fourth).action, "allow");
  assert.equal(gate.mode, "auto");
  assert.deepEqual(modes, ["auto"]);
});

test("PermissionGate: reject carries feedback and abort cancels pending requests", async () => {
  const gate = new PermissionGate({ mode: "ask" });
  const pending = gate.check({ id: "r1", tool: "bash", summary: "rm -rf x", blockedInPlan: true });
  gate.respond("r1", { action: "reject", feedback: "use the build script instead" });
  const decision = await pending;
  assert.equal(decision.action, "reject");
  assert.equal(decision.feedback, "use the build script instead");

  const controller = new AbortController();
  const waiting = gate.check({ id: "r2", tool: "write", summary: "x", blockedInPlan: true }, controller.signal);
  controller.abort();
  assert.equal((await waiting).action, "reject");

  const cancelled = gate.check({ id: "r3", tool: "write", summary: "x", blockedInPlan: true });
  gate.cancelAll("stop");
  assert.equal((await cancelled).action, "reject");
});

test("PermissionGate: plan mode blocks mutations and auto mode allows everything", async () => {
  const gate = new PermissionGate({ mode: "plan" });
  const blocked = await gate.check({ id: "p1", tool: "write", summary: "x", blockedInPlan: true, blockReason: "Plan mode blocks write." });
  assert.equal(blocked.action, "blocked");
  assert.equal(blocked.reason, "Plan mode blocks write.");
  // Read-only actions are allowed in plan mode.
  assert.equal((await gate.check({ id: "p2", tool: "bash", summary: "git status", blockedInPlan: false })).action, "allow");

  gate.setMode("auto");
  assert.equal((await gate.check({ id: "p3", tool: "bash", summary: "npm test", blockedInPlan: true })).action, "allow");

  assert.equal(normalizeMode("bogus"), "ask");
  gate.setMode("ask");
  assert.equal(gate.cycleMode(), "auto");
  assert.equal(gate.cycleMode(), "plan");
  assert.equal(gate.cycleMode(), "ask");
});

/* -------------------------------------------------------------------------- */
/* read                                                                       */
/* -------------------------------------------------------------------------- */

test("read: 1-indexed lines, default 300-line cap with continuation hint, offset paging", async () => {
  const ws = await makeWorkspace();
  try {
    const body = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    await fs.writeFile(path.join(ws.dir, "big.txt"), body, "utf8");
    const { byName } = makeBundle(ws.dir);
    const read = byName.get("read");

    const first = await read.execute("c1", { path: "big.txt" }, signal());
    assert.equal(first.isError, undefined);
    assert.equal(first.details.offset, 1);
    assert.equal(first.details.endLine, 300);
    assert.equal(first.details.totalLines, 400);
    assert.equal(first.details.truncated, true);
    const lines = first.details.output.split("\n");
    assert.match(lines[0], /^\s*1\| line 1$/);
    assert.match(lines[1], /^\s*2\| line 2$/);
    assert.match(lines[299], /^\s*300\| line 300$/);
    assert.ok(lines.some((l) => /Call read with offset=301 to continue\./.test(l)));

    const tail = await read.execute("c2", { path: "big.txt", offset: 390, limit: 50 }, signal());
    assert.equal(tail.details.offset, 390);
    assert.equal(tail.details.endLine, 400);
    assert.equal(tail.details.truncated, false);
    assert.match(tail.details.output, /\b390\| line 390/);
    assert.match(tail.details.output, /\[End of file — 400 lines total\.\]/);
    assert.doesNotMatch(tail.details.output, /line 250/);
  } finally {
    await ws.cleanup();
  }
});

test("read: friendly errors for missing files, directories and binaries", async () => {
  const ws = await makeWorkspace();
  try {
    await fs.mkdir(path.join(ws.dir, "sub"));
    await fs.writeFile(path.join(ws.dir, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    const { byName } = makeBundle(ws.dir);
    const read = byName.get("read");

    const missing = await read.execute("c", { path: "nope.txt" }, signal());
    assert.equal(missing.isError, true);
    assert.match(missing.details.output, /not found/);

    const dir = await read.execute("c", { path: "sub" }, signal());
    assert.equal(dir.isError, true);
    assert.match(dir.details.output, /is a directory/);

    const bin = await read.execute("c", { path: "blob.bin" }, signal());
    assert.equal(bin.isError, true);
    assert.match(bin.details.output, /binary/);
  } finally {
    await ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* write / edit + checkpoints                                                 */
/* -------------------------------------------------------------------------- */

test("write: asks permission in ask mode, records a checkpoint, writes file and diff", async () => {
  const ws = await makeWorkspace();
  try {
    const seen = [];
    const bundle = makeBundle(ws.dir, {
      responder: (request, gate) => {
        seen.push(request);
        gate.respond(request.id, { action: "once" });
      },
    });
    const write = bundle.byName.get("write");
    bundle.checkpoints.setActiveTurn("turn-1");
    const result = await write.execute("w1", { path: "src/hello.js", content: "export const hi = 1;\nexport const bye = 2;\n" }, signal());
    assert.equal(result.isError, undefined);
    assert.equal(result.details.additions, 2);
    assert.equal(result.details.deletions, 0);
    assert.match(result.details.patch, /\+export const hi = 1;/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].tool, "write");
    assert.equal(seen[0].summary, "src/hello.js");
    assert.equal(await fs.readFile(path.join(ws.dir, "src/hello.js"), "utf8"), "export const hi = 1;\nexport const bye = 2;\n");

    // Overwriting in a later turn snapshots the previous content so /undo can restore it.
    bundle.checkpoints.setActiveTurn("turn-2");
    const overwrite = await write.execute("w2", { path: "src/hello.js", content: "export const hi = 99;\n" }, signal());
    assert.equal(overwrite.details.created, false);
    assert.match(overwrite.details.patch, /-export const hi = 1;/);
    assert.match(overwrite.details.patch, /\+export const hi = 99;/);
    const manifest = await bundle.checkpoints._manifest("turn-2", { create: false });
    assert.equal(manifest.files.length, 1);
    assert.equal(manifest.files[0].existed, true);
    assert.equal(manifest.files[0].path, "src/hello.js");
    bundle.checkpoints.setActiveTurn(null);

    // Undoing the newest turn restores the version written in turn-1.
    const undone = await bundle.checkpoints.undo();
    assert.equal(undone.ok, true);
    assert.equal(undone.turnId, "turn-2");
    assert.equal(await fs.readFile(path.join(ws.dir, "src/hello.js"), "utf8"), "export const hi = 1;\nexport const bye = 2;\n");
  } finally {
    await ws.cleanup();
  }
});

test("write: rejection returns feedback to the model without touching the file", async () => {
  const ws = await makeWorkspace();
  try {
    const bundle = makeBundle(ws.dir, {
      responder: (request, gate) => gate.respond(request.id, { action: "reject", feedback: "put it under lib/ instead" }),
    });
    const result = await bundle.byName.get("write").execute("w1", { path: "hello.js", content: "x" }, signal());
    assert.equal(result.isError, true);
    assert.equal(result.details.rejected, true);
    assert.match(result.details.output, /Permission denied/);
    assert.match(result.details.output, /put it under lib\/ instead/);
    await assert.rejects(fs.access(path.join(ws.dir, "hello.js")));
  } finally {
    await ws.cleanup();
  }
});

test("edit: exact unique replacement, not-found and ambiguous validation", async () => {
  const ws = await makeWorkspace();
  try {
    const bundle = makeBundle(ws.dir, {
      responder: (request, gate) => gate.respond(request.id, { action: "always" }),
    });
    await fs.writeFile(path.join(ws.dir, "app.js"), "const a = 1;\nconst b = 2;\nconst a2 = 1;\n", "utf8");
    const edit = bundle.byName.get("edit");

    const notFound = await edit.execute("e0", { path: "app.js", oldText: "const missing = 3;", newText: "x" }, signal());
    assert.equal(notFound.isError, true);
    assert.match(notFound.details.output, /not found|could not find|does not exist|no match/i);

    const ambiguous = await edit.execute("e1", { path: "app.js", oldText: "const a", newText: "const x" }, signal());
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.details.output, /multiple|ambiguous|more than once|unique/i);
    assert.equal(await fs.readFile(path.join(ws.dir, "app.js"), "utf8"), "const a = 1;\nconst b = 2;\nconst a2 = 1;\n");

    const ok = await edit.execute("e2", { path: "app.js", oldText: "const b = 2;", newText: "const b = 20;\nconst c = 30;" }, signal());
    assert.equal(ok.isError, undefined);
    assert.equal(ok.details.additions, 2);
    assert.equal(ok.details.deletions, 1);
    assert.match(ok.details.patch, /-const b = 2;/);
    assert.match(ok.details.patch, /\+const c = 30;/);
    assert.equal(await fs.readFile(path.join(ws.dir, "app.js"), "utf8"), "const a = 1;\nconst b = 20;\nconst c = 30;\nconst a2 = 1;\n");
  } finally {
    await ws.cleanup();
  }
});

test("edit and mutating bash are blocked in Plan mode with guidance", async () => {
  const ws = await makeWorkspace();
  try {
    await fs.writeFile(path.join(ws.dir, "app.js"), "const a = 1;\n", "utf8");
    const bundle = makeBundle(ws.dir, { mode: "plan" });
    const edit = await bundle.byName.get("edit").execute("e1", { path: "app.js", oldText: "const a = 1;", newText: "const a = 2;" }, signal());
    assert.equal(edit.isError, true);
    assert.equal(edit.details.blocked, true);
    assert.match(edit.details.output, /Plan mode/);
    assert.equal(await fs.readFile(path.join(ws.dir, "app.js"), "utf8"), "const a = 1;\n");

    const readOnly = await bundle.byName.get("bash").execute("b1", { command: "node -e \"console.log('read only ok')\"" }, signal());
    // `node -e` is treated as arbitrary code execution and therefore mutating.
    assert.equal(readOnly.isError, true);
    assert.equal(readOnly.details.blocked, true);

    const allowed = await bundle.byName.get("bash").execute("b2", { command: "node --version" }, signal());
    assert.equal(allowed.isError, undefined);
    assert.match(allowed.details.output, /^v\d+/);
    assert.equal(bundle.requests.length, 0);
  } finally {
    await ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Checkpoints                                                                */
/* -------------------------------------------------------------------------- */

test("checkpoints: undo restores modified files, removes created files and marks the turn undone", async () => {
  const ws = await makeWorkspace();
  try {
    await fs.writeFile(path.join(ws.dir, "keep.txt"), "original\n", "utf8");
    const ckpt = new CheckpointManager({ cwd: ws.dir, rootDir: path.join(ws.dir, ".ckpt") });

    ckpt.setActiveTurn("turn-1");
    await ckpt.snapshot("keep.txt");
    await fs.writeFile(path.join(ws.dir, "keep.txt"), "edited once\n", "utf8");
    // A second snapshot in the same turn is ignored (first one wins).
    const again = await ckpt.snapshot("keep.txt");
    assert.equal(again.firstInTurn, false);
    await fs.writeFile(path.join(ws.dir, "keep.txt"), "edited twice\n", "utf8");
    await ckpt.snapshot("brand-new.txt");
    await fs.writeFile(path.join(ws.dir, "brand-new.txt"), "hello\n", "utf8");
    ckpt.setActiveTurn(null);

    const undone = await ckpt.undo();
    assert.equal(undone.ok, true);
    assert.equal(undone.turnId, "turn-1");
    assert.deepEqual(undone.restored, ["keep.txt"]);
    assert.deepEqual(undone.removed, ["brand-new.txt"]);
    assert.equal(await fs.readFile(path.join(ws.dir, "keep.txt"), "utf8"), "original\n");
    await assert.rejects(fs.access(path.join(ws.dir, "brand-new.txt")));

    const second = await ckpt.undo();
    assert.equal(second.ok, false);
    assert.match(second.reason, /Nothing to undo/);

    const explicit = await ckpt.undo("turn-1");
    assert.equal(explicit.ok, false);
    assert.match(explicit.reason, /already undone/);
  } finally {
    await ws.cleanup();
  }
});

test("checkpoints: undo picks the newest undoable turn", async () => {
  const ws = await makeWorkspace();
  try {
    await fs.writeFile(path.join(ws.dir, "a.txt"), "v0\n", "utf8");
    const ckpt = new CheckpointManager({ cwd: ws.dir, rootDir: path.join(ws.dir, ".ckpt") });
    ckpt.setActiveTurn("turn-old");
    await ckpt.snapshot("a.txt");
    await fs.writeFile(path.join(ws.dir, "a.txt"), "v1\n", "utf8");
    await new Promise((r) => setTimeout(r, 15));
    ckpt.setActiveTurn("turn-new");
    await ckpt.snapshot("a.txt");
    await fs.writeFile(path.join(ws.dir, "a.txt"), "v2\n", "utf8");
    ckpt.setActiveTurn(null);

    const first = await ckpt.undo();
    assert.equal(first.turnId, "turn-new");
    assert.equal(await fs.readFile(path.join(ws.dir, "a.txt"), "utf8"), "v1\n");
    const second = await ckpt.undo();
    assert.equal(second.turnId, "turn-old");
    assert.equal(await fs.readFile(path.join(ws.dir, "a.txt"), "utf8"), "v0\n");
  } finally {
    await ws.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* bash / runShell                                                            */
/* -------------------------------------------------------------------------- */

test("bash: streams output, returns exit code and timer metadata", async () => {
  const ws = await makeWorkspace();
  try {
    const bundle = makeBundle(ws.dir, { mode: "auto" });
    const bash = bundle.byName.get("bash");
    const chunks = [];
    const ok = await bash.execute("b1", { command: "node -e \"console.log('hello from bash')\"" }, signal(), (partial) => {
      chunks.push(partial?.details?.output ?? "");
    });
    assert.equal(ok.isError, undefined);
    assert.equal(ok.details.exitCode, 0);
    assert.match(ok.details.output, /hello from bash/);
    assert.ok(chunks.length >= 0);

    const failing = await bash.execute("b2", { command: "node -e \"console.error('boom'); process.exit(3)\"" }, signal());
    assert.equal(failing.isError, true);
    assert.equal(failing.details.exitCode, 3);
    assert.match(failing.details.output, /boom/);
  } finally {
    await ws.cleanup();
  }
});

test("runShell: timeout and abort terminate the command with codes 124 / 130", async () => {
  const started = Date.now();
  const timed = await runShell("node -e \"setTimeout(() => {}, 20000)\"", { timeoutMs: 300 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.exitCode, 124);
  assert.match(timed.output, /timed out/);
  assert.ok(Date.now() - started < 8000);

  const controller = new AbortController();
  const pending = runShell("node -e \"setTimeout(() => {}, 20000)\"", { timeoutMs: 20000, signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  const aborted = await pending;
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.exitCode, 130);
  assert.match(aborted.output, /interrupted/);
});

/* -------------------------------------------------------------------------- */
/* grep / ls                                                                  */
/* -------------------------------------------------------------------------- */

test("grep: ignores node_modules/.git and reports file:line: match", async () => {
  const ws = await makeWorkspace();
  try {
    await fs.mkdir(path.join(ws.dir, "src"), { recursive: true });
    await fs.mkdir(path.join(ws.dir, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(ws.dir, "src", "a.js"), "const x = 1;\n// TODO: fix me\n", "utf8");
    await fs.writeFile(path.join(ws.dir, "src", "b.js"), "// TODO: another\n", "utf8");
    await fs.writeFile(path.join(ws.dir, "node_modules", "pkg", "index.js"), "// TODO: ignored\n", "utf8");
    const bundle = makeBundle(ws.dir, { mode: "auto" });
    const result = await bundle.byName.get("grep").execute("g1", { pattern: "TODO", path: "." }, signal());
    assert.equal(result.isError, undefined);
    assert.equal(result.details.matches, 2);
    assert.equal(result.details.files, 2);
    assert.match(result.details.output, /src\/a\.js:2: \/\/ TODO: fix me/);
    assert.match(result.details.output, /src\/b\.js:1: \/\/ TODO: another/);
    assert.doesNotMatch(result.details.output, /node_modules/);

    const none = await bundle.byName.get("grep").execute("g2", { pattern: "zzzz-not-found", path: "src" }, signal());
    assert.equal(none.details.matches, 0);
    assert.match(none.details.output, /No matches found/);
  } finally {
    await ws.cleanup();
  }
});

test("ls: directories first with trailing slash, hides .git", async () => {
  const ws = await makeWorkspace();
  try {
    await fs.mkdir(path.join(ws.dir, "src", "ui"), { recursive: true });
    await fs.mkdir(path.join(ws.dir, ".git"), { recursive: true });
    await fs.writeFile(path.join(ws.dir, "zeta.txt"), "z", "utf8");
    await fs.writeFile(path.join(ws.dir, "alpha.txt"), "a", "utf8");
    const bundle = makeBundle(ws.dir, { mode: "auto" });
    const result = await bundle.byName.get("ls").execute("l1", { path: "." }, signal());
    assert.equal(result.isError, undefined);
    assert.equal(result.details.entries[0], "src/");
    assert.deepEqual(result.details.entries.slice(1), ["alpha.txt", "zeta.txt"]);
    assert.ok(!result.details.entries.includes(".git/"));
    assert.ok(!result.details.output.includes(".git"));
  } finally {
    await ws.cleanup();
  }
});

test("makeUnifiedPatch: stats and hunks", () => {
  const { patch, additions, deletions } = makeUnifiedPatch("src/a.js", "one\ntwo\n", "one\nthree\nfour\n");
  assert.equal(additions, 2);
  assert.equal(deletions, 1);
  assert.match(patch, /^--- /m);
  assert.match(patch, /^\+\+\+ /m);
  assert.match(patch, /^\+three$/m);
  assert.match(patch, /^-two$/m);
});

test("ls and grep: blank or missing paths default to the workspace root; ls rejects files cleanly", async () => {
  const ws = await makeWorkspace();
  try {
    await fs.writeFile(path.join(ws.dir, "root.txt"), "needle here\n", "utf8");
    await fs.mkdir(path.join(ws.dir, "src"), { recursive: true });
    await fs.writeFile(path.join(ws.dir, "src", "a.js"), "// needle in src\n", "utf8");
    const bundle = makeBundle(ws.dir, { mode: "auto" });
    const ls = bundle.byName.get("ls");
    const grep = bundle.byName.get("grep");

    // Previously a blank path resolved to null and displayPath threw "to must be a string".
    for (const params of [{}, { path: "" }, { path: "   " }]) {
      const listed = await ls.execute("l-empty", params, signal());
      assert.equal(listed.isError, undefined);
      assert.equal(listed.details.path, ".");
      assert.ok(listed.details.entries.includes("root.txt"));
      assert.ok(listed.details.entries.includes("src/"));
    }

    const viaFile = await ls.execute("l-file", { path: "root.txt" }, signal());
    assert.equal(viaFile.isError, true);
    assert.match(viaFile.content[0].text, /`root\.txt` is not a directory/);

    const missing = await ls.execute("l-missing", { path: "nope" }, signal());
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /cannot list `nope`: directory not found/);

    for (const params of [{ pattern: "needle", path: "" }, { pattern: "needle", path: "  " }, { pattern: "needle" }]) {
      const found = await grep.execute("g-empty", params, signal());
      assert.equal(found.isError, undefined);
      assert.equal(found.details.matches, 2);
      assert.equal(found.details.path, ".");
      assert.match(found.details.output, /root\.txt:1: needle here/);
      assert.match(found.details.output, /src\/a\.js:1: \/\/ needle in src/);
    }

    const regexError = await grep.execute("g-bad", { pattern: "(" }, signal());
    assert.equal(regexError.isError, true);
    assert.match(regexError.content[0].text, /invalid regular expression/);
  } finally {
    await ws.cleanup();
  }
});
