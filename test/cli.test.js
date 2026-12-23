import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../src/cli.js";
import { startMockServer, writeSse } from "./helpers/mock-openai.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "src", "cli.js");
const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));

/** Message content may arrive as a string or as text parts depending on the adapter. */
function userContent(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? "").join("");
  return "";
}

/* -------------------------------------------------------------------------- */
/* parseArgs                                                                  */
/* -------------------------------------------------------------------------- */

test("parseArgs: flags, values, clusters, --flag=value and positional prompt", () => {
  const defaults = parseArgs([]);
  assert.deepEqual(defaults.promptParts, []);
  assert.equal(defaults.print, false);
  assert.equal(defaults.auto, false);
  assert.equal(defaults.plan, false);
  assert.equal(defaults.continueLatest, false);

  const full = parseArgs([
    "--model",
    "gpt-4o",
    "--provider=openai",
    "--base-url",
    "http://localhost:11434/v1",
    "--api-key=sk-1",
    "--thinking",
    "high",
    "-a",
    "-c",
    "-p",
    "fix",
    "the",
    "tests",
  ]);
  assert.equal(full.model, "gpt-4o");
  assert.equal(full.provider, "openai");
  assert.equal(full.baseUrl, "http://localhost:11434/v1");
  assert.equal(full.apiKey, "sk-1");
  assert.equal(full.thinking, "high");
  assert.equal(full.auto, true);
  assert.equal(full.continueLatest, true);
  assert.equal(full.print, true);
  assert.deepEqual(full.promptParts, ["fix", "the", "tests"]);

  const short = parseArgs(["-m", "claude-sonnet-4-6", "--plan", "-cp", "--", "-not-a-flag", "--model"]);
  assert.equal(short.model, "claude-sonnet-4-6");
  assert.equal(short.plan, true);
  assert.equal(short.continueLatest, true);
  assert.equal(short.print, true);
  assert.deepEqual(short.promptParts, ["-not-a-flag", "--model"]);

  assert.equal(parseArgs(["-h"]).help, true);
  assert.equal(parseArgs(["--version"]).version, true);
  assert.equal(parseArgs(["--yolo"]).auto, true);
  assert.equal(parseArgs(["-m", "-5"]).model, "-5");

  assert.throws(() => parseArgs(["--model"]), /needs a value/);
  assert.throws(() => parseArgs(["--model", "--auto"]), /needs a value/);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option --bogus/);
  assert.throws(() => parseArgs(["-z"]), /Unknown option -z/);
  assert.throws(() => parseArgs(["--wat=1"]), /Unknown option --wat/);
  assert.throws(() => parseArgs(["--model="]), /needs a value/);
  assert.throws(() => parseArgs(["-cz"]), /Unknown option -z/);
});

/* -------------------------------------------------------------------------- */
/* Child process harness                                                      */
/* -------------------------------------------------------------------------- */

async function runCli(args, { env = {}, input = undefined, cwd = root, timeoutMs = 30_000 } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ghost-cli-"));
  const childEnv = { ...process.env };
  // Isolate from the developer's real keys/endpoints and keep ~/.ghost-code out of the real home.
  for (const key of ["OPENAI_BASE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GHOST_MODEL", "GHOST_API_KEY", "ANTHROPIC_BASE_URL"]) {
    delete childEnv[key];
  }
  delete childEnv.GHOST_FORCE_MAIN;
  Object.assign(childEnv, { HOME: home, USERPROFILE: home, GHOST_QUIET: "1", NO_COLOR: "1" }, env);

  const child = spawn(process.execPath, [cli, ...args], { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
  if (input !== undefined) child.stdin.end(input);
  else child.stdin.end();

  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (c, signal) => resolve(c ?? (signal ? 1 : 0)));
  });
  clearTimeout(timer);
  return { code, stdout, stderr, home, cleanup: () => fs.rm(home, { recursive: true, force: true }) };
}

/* -------------------------------------------------------------------------- */
/* Help / version / usage errors                                              */
/* -------------------------------------------------------------------------- */

test("cli: --help and --version", async () => {
  const help = await runCli(["--help"]);
  try {
    assert.equal(help.code, 0);
    assert.match(help.stdout, /USAGE/);
    assert.match(help.stdout, /ghost -p \[prompt\.\.\.\]/);
    assert.match(help.stdout, /--base-url/);
    assert.equal(help.stderr, "");
  } finally {
    await help.cleanup();
  }

  const version = await runCli(["-v"]);
  try {
    assert.equal(version.code, 0);
    assert.equal(version.stdout.trim(), pkg.version);
  } finally {
    await version.cleanup();
  }
});

test("cli: usage errors explain what to do", async () => {
  const unknown = await runCli(["--nope"]);
  try {
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /ghost: Unknown option --nope/);
    assert.match(unknown.stderr, /ghost --help/);
  } finally {
    await unknown.cleanup();
  }

  const both = await runCli(["--auto", "--plan", "--help"]);
  try {
    // --help wins before validation.
    assert.equal(both.code, 0);
  } finally {
    await both.cleanup();
  }

  const conflict = await runCli(["--auto", "--plan", "--base-url", "http://127.0.0.1:9/v1"]);
  try {
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /Choose either --auto or --plan/);
  } finally {
    await conflict.cleanup();
  }

  const empty = await runCli(["-p"]);
  try {
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /Print mode needs a prompt/);
  } finally {
    await empty.cleanup();
  }

  const notTty = await runCli(["--plan", "--base-url", "http://127.0.0.1:9/v1", "--model", "mock-coder"]);
  try {
    assert.equal(notTty.code, 1);
    assert.match(notTty.stderr, /needs an interactive terminal/);
    assert.match(notTty.stderr, /ghost -p/);
    // The TTY check happens before the runtime starts, so no session files litter the home.
    await assert.rejects(fs.access(path.join(notTty.home, ".ghost-code")));
  } finally {
    await notTty.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Print mode (-p)                                                            */
/* -------------------------------------------------------------------------- */

test("cli -p: prints only the final answer to stdout and exits 0", async () => {
  const server = await startMockServer((req, index, res) => writeSse(res, req.model, { text: "The answer is 42." }));
  const run = await runCli(["-p", "What is the answer?", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"]);
  try {
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, "The answer is 42.\n");
    assert.equal(run.stderr, "");
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].url, "/v1/chat/completions");
    assert.equal(server.requests[0].headers.authorization, "Bearer test-key");
    assert.equal(server.requests[0].body.model, "mock-coder");
    assert.equal(userContent(server.requests[0].body.messages[1]), "What is the answer?");

    // Session was persisted under the isolated home.
    const sessionsDir = path.join(run.home, ".ghost-code", "sessions");
    const projects = await fs.readdir(sessionsDir);
    assert.equal(projects.length, 1);
    const files = await fs.readdir(path.join(sessionsDir, projects[0]));
    assert.equal(files.length, 1);
    const entries = (await fs.readFile(path.join(sessionsDir, projects[0], files[0]), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(entries.map((e) => e.type), ["session", "user", "assistant"]);
  } finally {
    await server.close();
    await run.cleanup();
  }
});

test("cli -p: reads the prompt from piped stdin", async () => {
  const server = await startMockServer((req, index, res) => writeSse(res, req.model, { text: "Stdin received." }));
  const run = await runCli(["-p", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"], { input: "Explain piped input\n" });
  try {
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, "Stdin received.\n");
    assert.equal(userContent(server.requests[0].body.messages[1]), "Explain piped input");
  } finally {
    await server.close();
    await run.cleanup();
  }
});

test("cli -p: implies Auto-Accept so tool calls run without prompts and only the final answer is printed", async () => {
  const server = await startMockServer((req, index, res) => {
    if (index === 0) {
      return writeSse(res, req.model, {
        reasoning: "The user wants a file.",
        toolCalls: [{ id: "call_1", name: "write", args: { path: "out/hello.txt", content: "hello\n" } }],
      });
    }
    return writeSse(res, req.model, { text: "Wrote `out/hello.txt`." });
  });
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "ghost-cli-cwd-"));
  const run = await runCli(["-p", "create out/hello.txt", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"], { cwd: workdir });
  try {
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, "Wrote `out/hello.txt`.\n");
    assert.equal(await fs.readFile(path.join(workdir, "out", "hello.txt"), "utf8"), "hello\n");
    assert.equal(server.requests.length, 2);
    assert.ok(server.requests[0].body.tools.some((t) => t.function?.name === "write"));
    const toolMsg = server.requests[1].body.messages.find((m) => m.role === "tool");
    assert.match(toolMsg.content, /out\/hello\.txt/);
    // Fresh session recorded the tool round-trip.
    const projects = await fs.readdir(path.join(run.home, ".ghost-code", "sessions"));
    const files = await fs.readdir(path.join(run.home, ".ghost-code", "sessions", projects[0]));
    const entries = (await fs.readFile(path.join(run.home, ".ghost-code", "sessions", projects[0], files[0]), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(entries.map((e) => e.type), ["session", "user", "assistant", "tool_result", "assistant"]);
  } finally {
    await server.close();
    await run.cleanup();
    await fs.rm(workdir, { recursive: true, force: true });
  }
});

test("cli -p: a model/auth failure goes to stderr with a key hint and exit code 1", async () => {
  const server = await startMockServer((req, index, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Incorrect API key provided: test-key", type: "invalid_request_error", code: "invalid_api_key" } }));
  });
  const run = await runCli(["-p", "hello", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"]);
  try {
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^ghost: /m);
    assert.match(run.stderr, /401|Incorrect API key|invalid_api_key/i);
    assert.match(run.stderr, /Set OPENAI_API_KEY/);
  } finally {
    await server.close();
    await run.cleanup();
  }
});

test("cli -p --continue resumes the latest session for the folder", async () => {
  const server = await startMockServer((req, index, res) => writeSse(res, req.model, { text: index === 0 ? "First." : "Second." }));
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "ghost-cli-cwd-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ghost-cli-home-"));
  const env = { ...process.env, HOME: home, USERPROFILE: home, GHOST_QUIET: "1" };
  for (const key of ["OPENAI_BASE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GHOST_MODEL", "GHOST_API_KEY"]) delete env[key];
  const invoke = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: workdir, env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.stdin.end();
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  try {
    const common = ["-p", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"];
    const first = await invoke([...common, "Remember the word pineapple"]);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout, "First.\n");
    const second = await invoke([...common, "--continue", "What word did I ask you to remember?"]);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout, "Second.\n");
    const sent = server.requests[1].body.messages;
    assert.ok(sent.some((m) => m.role === "user" && /pineapple/.test(typeof m.content === "string" ? m.content : JSON.stringify(m.content))));
    assert.ok(sent.some((m) => m.role === "assistant" && /First\./.test(typeof m.content === "string" ? m.content : JSON.stringify(m.content))));
    // Still a single session file: --continue appended instead of creating a new one.
    const projects = await fs.readdir(path.join(home, ".ghost-code", "sessions"));
    const files = await fs.readdir(path.join(home, ".ghost-code", "sessions", projects[0]));
    assert.equal(files.length, 1);
  } finally {
    await server.close();
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(workdir, { recursive: true, force: true });
  }
});

test("cli -p: an empty final reply fails loudly instead of printing nothing and exiting 0", async () => {
  const server = await startMockServer((req, index, res) => {
    if (index === 0) return writeSse(res, req.model, { finish: "length" }); // cut off before any answer
    return writeSse(res, req.model, { reasoning: "Thinking only, never answering." }); // thinking-only reply
  });
  let cut;
  let thinkingOnly;
  try {
    cut = await runCli(["-p", "write the chatbot", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"]);
    assert.equal(cut.code, 1);
    assert.equal(cut.stdout, "");
    assert.match(cut.stderr, /hit its output limit.*before writing an answer/);

    thinkingOnly = await runCli(["-p", "--continue", "try again", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"]);
    assert.equal(thinkingOnly.code, 1);
    assert.equal(thinkingOnly.stdout, "");
    assert.match(thinkingOnly.stderr, /returned an empty response/);
  } finally {
    await server.close();
    await cutCleanup([cut, thinkingOnly]);
  }
});

test("cli -p: a reply cut off at the output limit prints the partial answer, warns on stderr and exits 1", async () => {
  const server = await startMockServer((req, index, res) => writeSse(res, req.model, { text: "Here is the first half", finish: "length" }));
  const run = await runCli(["-p", "explain everything", "--base-url", server.baseUrl, "--model", "mock-coder", "--api-key", "test-key"]);
  try {
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "Here is the first half\n");
    assert.match(run.stderr, /cut off at the model's output limit/);
    assert.match(run.stderr, /Split the task or raise GHOST_MAX_TOKENS/);
  } finally {
    await server.close();
    await run.cleanup();
  }
});

async function cutCleanup(runs) {
  for (const run of runs) await run?.cleanup?.();
}
