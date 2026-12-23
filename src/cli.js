#!/usr/bin/env node
/**
 * cli.js — Ghost Code command line entry point.
 *
 *   ghost                          interactive TUI (Ask mode)
 *   ghost "fix the failing tests"  interactive TUI, first prompt pre-filled
 *   ghost -p "explain src/cli.js"  one-shot print mode (auto-accept), prints the answer
 *   ghost --continue               resume the latest session for this folder
 *
 * Flags: --model, --provider, --base-url, --api-key, --thinking, --auto, --plan,
 *        --continue, --print, --help, --version
 */
import fs from "node:fs/promises";
import nodeModule from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// A closed stdout (e.g. `ghost --help | head`) is not an error.
process.stdout.on("error", (error) => {
  if (error?.code === "EPIPE") process.exit(0);
});

const HELP = `
Ghost Code — a terminal coding agent powered by Pi

USAGE
  ghost [prompt...] [options]        Start the interactive TUI (optionally auto-sending a prompt)
  ghost -p [prompt...] [options]     Print mode: run one prompt, print the final answer, exit
  echo "prompt" | ghost -p           Read the prompt from stdin
  ghost -c                           Continue the latest session in this folder

SETTINGS
  A setup screen opens on first launch. Use /config to change it later.
  Saved in ~/.ghost-code/config.json; command line options override it.

OPTIONS
  -m, --model <name>         Model id (or provider/model). Defaults per provider, e.g.
                             gpt-4o, claude-sonnet-4-6, gemini-2.5-pro, deepseek-v4-pro
      --provider <name>      openai | anthropic | google | deepseek | groq | openrouter |
                             mistral | xai | openai-compatible
      --base-url <url>       Use any OpenAI-compatible endpoint (OpenRouter, Groq, DeepSeek,
                             Ollama, LM Studio, vLLM…)
      --api-key <key>        API key for this run (overrides environment variables)
      --thinking <level>     off | minimal | low | medium | high
  -a, --auto                 Start in Auto-Accept mode (tools run without asking)
      --plan                 Start in Plan mode (read-only; write/edit/mutating bash blocked)
  -c, --continue             Resume the most recent session for this folder
  -p, --print                Non-interactive print mode (implies Auto-Accept)
  -h, --help                 Show this help
  -v, --version              Print the version

ENVIRONMENT
  OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY / GOOGLE_API_KEY, DEEPSEEK_API_KEY,
  GROQ_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY, XAI_API_KEY
  OPENAI_BASE_URL            OpenAI-compatible endpoint (no key needed for localhost)
  GHOST_MODEL, GHOST_API_KEY, GHOST_CONTEXT_WINDOW, GHOST_MAX_TOKENS,
  GHOST_BASH_TIMEOUT (seconds), GHOST_REASONING=1

EXAMPLES
  ghost
  ghost --provider anthropic --model claude-sonnet-4-6
  ghost --base-url http://localhost:11434/v1 --model qwen2.5-coder:32b
  ghost -p "summarize this repo in 5 bullets"
  ghost -c --auto
`.trim();

function fail(message, code = 1) {
  process.stderr.write(`ghost: ${message}\n`);
  process.exitCode = code;
}

/** Parse argv into options + positional prompt words. */
export function parseArgs(argv) {
  const options = {
    model: undefined,
    provider: undefined,
    baseUrl: undefined,
    apiKey: undefined,
    thinking: undefined,
    auto: false,
    plan: false,
    continueLatest: false,
    print: false,
    help: false,
    version: false,
    promptParts: [],
  };
  const takesValue = new Map([
    ["-m", "model"],
    ["--model", "model"],
    ["--provider", "provider"],
    ["--base-url", "baseUrl"],
    ["--api-key", "apiKey"],
    ["--thinking", "thinking"],
  ]);

  let literal = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (literal) {
      options.promptParts.push(arg);
      continue;
    }
    if (arg === "--") {
      literal = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      options.version = true;
      continue;
    }
    if (arg === "-a" || arg === "--auto" || arg === "--yolo") {
      options.auto = true;
      continue;
    }
    if (arg === "--plan") {
      options.plan = true;
      continue;
    }
    if (arg === "-c" || arg === "--continue") {
      options.continueLatest = true;
      continue;
    }
    if (arg === "-p" || arg === "--print") {
      options.print = true;
      continue;
    }

    // `--flag=value` form.
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eq > 0) {
      const flag = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      const key = takesValue.get(flag);
      if (!key) throw new Error(`Unknown option ${flag}`);
      if (value === "") throw new Error(`Option ${flag} needs a value`);
      options[key] = value;
      continue;
    }

    const key = takesValue.get(arg);
    if (key) {
      const value = argv[i + 1];
      if (value === undefined || (value.startsWith("-") && value.length > 1 && !/^-\d/.test(value))) {
        throw new Error(`Option ${arg} needs a value`);
      }
      options[key] = value;
      i += 1;
      continue;
    }
    // Short flag cluster like `-cp`.
    if (/^-[a-zA-Z]{2,}$/.test(arg) && !arg.startsWith("--")) {
      for (const ch of arg.slice(1)) {
        if (ch === "a") options.auto = true;
        else if (ch === "c") options.continueLatest = true;
        else if (ch === "p") options.print = true;
        else if (ch === "h") options.help = true;
        else if (ch === "v") options.version = true;
        else throw new Error(`Unknown option -${ch}`);
      }
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      throw new Error(`Unknown option ${arg}`);
    }
    options.promptParts.push(arg);
  }
  return options;
}

// Reuse compiled bytecode across launches (no-op if unavailable).
function enableCache() {
  try {
    nodeModule.enableCompileCache?.();
  } catch {
    // Caching is only an optimisation.
  }
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8").trim();
  } catch {
    return "";
  }
}

async function readVersion() {
  try {
    const raw = await fs.readFile(path.join(__dirname, "..", "package.json"), "utf8");
    return JSON.parse(raw).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function missingKeyHint(runtime) {
  const model = runtime.model;
  if (!model) return "";
  const envByProvider = {
    openai: "OPENAI_API_KEY",
    anthropic: "ANTHROPIC_API_KEY",
    google: "GEMINI_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    groq: "GROQ_API_KEY",
    openrouter: "OPENROUTER_API_KEY",
    mistral: "MISTRAL_API_KEY",
    xai: "XAI_API_KEY",
  };
  const env = envByProvider[model.provider] ?? "OPENAI_API_KEY";
  return `Set ${env} (or pass --api-key). For a local OpenAI-compatible server use --base-url http://localhost:11434/v1.`;
}

/* -------------------------------------------------------------------------- */
/* Print mode (-p)                                                            */
/* -------------------------------------------------------------------------- */

async function runPrintMode(runtime, prompt) {
  const chunks = [];
  let failure = null;
  let aborted = false;
  let lastReply = null;

  runtime.on((event) => {
    switch (event.type) {
      case "assistant_message": {
        lastReply = event;
        if (event.stopReason === "error") {
          failure = event.errorMessage || "Model request failed.";
          return;
        }
        if (event.stopReason === "aborted") {
          aborted = true;
        }
        const text = (event.content ?? [])
          .filter((block) => block.type === "text" && String(block.text ?? "").trim())
          .map((block) => block.text.trim())
          .join("\n\n");
        if (text) chunks.push(text);
        break;
      }
      case "run_error":
        failure = event.message || "The run failed.";
        break;
      default:
        break;
    }
  });

  // Surface permission / tool activity as light progress on stderr (never stdout).
  const quiet = Boolean(process.env.GHOST_QUIET);
  if (!quiet && process.stderr.isTTY) {
    runtime.on((event) => {
      if (event.type === "tool_start") {
        const target = event.args?.path ?? event.args?.command ?? event.args?.pattern ?? "";
        process.stderr.write(`\x1b[2m● ${event.toolName} ${target}\x1b[0m\n`);
      }
    });
  }

  const { collectMentions } = await import("./core/runtime.js");
  const attachments = await collectMentions(prompt, runtime.cwd).catch(() => []);
  const result = await runtime.runTurn(prompt, { attachments });
  await runtime.shutdown();

  if (result && result.ok === false && !failure) failure = result.error || result.reason || "The run failed.";

  // Never end print mode silently: an empty or cut-off final reply is a failure
  // the caller must be able to see in the exit code and stderr.
  const limit = runtime.model?.maxTokens ? ` (${runtime.model.maxTokens} tokens)` : "";
  if (!failure && lastReply?.truncated) {
    failure = lastReply.empty
      ? `The model hit its output limit${limit} before writing an answer. Try a narrower request, split the work, or raise GHOST_MAX_TOKENS.`
      : `The response was cut off at the model's output limit${limit}. Split the task or raise GHOST_MAX_TOKENS.`;
  }
  if (!failure && !aborted && chunks.length === 0) {
    failure = "The model returned an empty response. Try again, switch models, or raise GHOST_MAX_TOKENS.";
  }

  if (chunks.length > 0) process.stdout.write(`${chunks.join("\n\n")}\n`);
  if (failure) {
    const hint = /api key|auth|credential|401|unauthorized/i.test(failure) ? `\n${missingKeyHint(runtime)}` : "";
    process.stderr.write(`ghost: ${failure}${hint}\n`);
    process.exitCode = 1;
  } else if (aborted) {
    process.exitCode = 130;
  }
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    fail(`${error.message}\nTry: ghost --help`);
    return;
  }

  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (options.version) {
    process.stdout.write(`${await readVersion()}\n`);
    return;
  }

  let positional = options.promptParts.join(" ").trim();
  if (positional === "-") positional = "";
  const stdinPrompt = options.print && !positional ? await readStdin() : "";
  const prompt = positional || stdinPrompt;

  // Piped stdin with no prompt and no -p behaves like print mode.
  const printMode = options.print || (!process.stdin.isTTY && !process.stdout.isTTY && Boolean(prompt));

  if (printMode) {
    if (!prompt) {
      fail("Print mode needs a prompt: ghost -p \"your prompt\" (or pipe it on stdin).");
      return;
    }
    if (prompt.length > 200_000) {
      fail("Prompt is too large (200 KB limit).");
      return;
    }
  }

  if (options.auto && options.plan) {
    fail("Choose either --auto or --plan, not both.");
    return;
  }

  // Fail fast before creating a runtime or session file: the TUI cannot run
  // without an interactive terminal, and scripts should use print mode.
  if (!printMode && !process.stdin.isTTY) {
    fail("Ghost Code's TUI needs an interactive terminal. For scripts use: ghost -p \"your prompt\".");
    return;
  }

  enableCache();
  let runtime;
  try {
    const { GhostRuntime } = await import("./core/runtime.js");
    runtime = await GhostRuntime.create({
      cwd: process.cwd(),
      model: options.model,
      provider: options.provider,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      thinking: options.thinking,
      mode: printMode || options.auto ? "auto" : options.plan ? "plan" : undefined,
      continueLatest: options.continueLatest,
    });
  } catch (error) {
    fail(error?.message ?? String(error));
    return;
  }

  if (printMode) {
    try {
      await runPrintMode(runtime, prompt);
    } catch (error) {
      await runtime.shutdown().catch(() => undefined);
      fail(error?.message ?? String(error));
    }
    return;
  }

  /* ------------------------------ interactive ----------------------------- */

  let instance;
  let shuttingDown = false;
  const shutdown = async (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      runtime.abort();
    } catch {
      // ignore
    }
    await runtime.shutdown().catch(() => undefined);
    try {
      instance?.unmount();
    } catch {
      // ignore
    }
    process.exit(code ?? 0);
  };

  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGHUP", () => void shutdown(0));
  process.on("uncaughtException", (error) => {
    try {
      instance?.unmount();
    } catch {
      // ignore
    }
    process.stderr.write(`ghost: ${error?.stack || error}\n`);
    void shutdown(1);
  });

  try {
    const [{ render }, { html }, { App }] = await Promise.all([import("ink"), import("./ui/html.js"), import("./ui/App.js")]);
    instance = render(html`<${App} runtime=${runtime} initialPrompt=${prompt || null} onboarding=${!runtime.saved.onboarded} />`, {
      exitOnCtrlC: false,
      patchConsole: false,
      incrementalRendering: true,
    });
    await instance.waitUntilExit();
  } catch (error) {
    fail(error?.message ?? String(error));
  } finally {
    await runtime.shutdown().catch(() => undefined);
  }
  // If the event loop still has handles (e.g. a lingering child process), exit cleanly.
  process.exit(process.exitCode ?? 0);
}

let invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (!invokedDirectly && process.argv[1]) {
  try {
    const [argvReal, selfReal] = await Promise.all([fs.realpath(path.resolve(process.argv[1])), fs.realpath(fileURLToPath(import.meta.url))]);
    invokedDirectly = argvReal === selfReal;
  } catch {
    invokedDirectly = false;
  }
}
if (invokedDirectly || process.env.GHOST_FORCE_MAIN === "1") {
  main().catch((error) => {
    process.stderr.write(`ghost: ${error?.stack || error}\n`);
    process.exit(1);
  });
}
