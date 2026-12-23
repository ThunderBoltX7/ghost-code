/**
 * tools.js — Pi tool definitions for Ghost Code.
 *
 * Tools are declared with @earendil-works/pi-schema JSON-Schema builders
 * (TypeBox-compatible object/string/number/boolean schemas) and executed by
 * pi-agent-core. Mutating tools pass through the interactive PermissionGate:
 *
 *   Ask mode  → write / edit / bash prompt the user (allow once, allow always,
 *               switch to Auto-Accept, or reject with optional feedback).
 *   Auto mode → everything is allowed without prompting.
 *   Plan mode → write / edit / mutating bash are blocked automatically; only
 *               read-only exploration is permitted.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { obj, str, opt, int, bool } from "@earendil-works/pi-schema";
import fg from "fast-glob";
import { createTwoFilesPatch } from "diff";

export const MODES = ["ask", "auto", "plan"];

export const READ_MAX_LINES = 300;
export const READ_MAX_BYTES = 20 * 1024;
export const DEFAULT_BASH_TIMEOUT_MS = 30_000;
export const MAX_BASH_TIMEOUT_MS = 600_000;
export const BASH_MAX_OUTPUT_BYTES = 160 * 1024;
export const GREP_MAX_RESULTS = 500;
export const GREP_DEFAULT_RESULTS = 100;

export const HARD_IGNORES = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/.nuxt/**",
  "**/.svelte-kit/**",
  "**/coverage/**",
  "**/.cache/**",
  "**/.turbo/**",
  "**/.parcel-cache/**",
  "**/vendor/**",
  "**/__pycache__/**",
  "**/.venv/**",
  "**/venv/**",
  "**/target/**",
  "**/.idea/**",
  "**/.gradle/**",
];

const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar",
  "exe", "dll", "so", "dylib", "bin", "o", "a", "obj", "class", "jar", "war", "wasm", "node", "pyc", "pyo",
  "mp3", "mp4", "m4a", "wav", "ogg", "flac", "mov", "avi", "mkv", "webm", "woff", "woff2", "ttf", "otf", "eot",
  "sqlite", "db", "lockb", "dmg", "iso", "img", "psd", "ai", "sketch", "fig",
]);

function toPosix(p) {
  return p.split(path.sep).join("/");
}

export function normalizeMode(mode) {
  const value = String(mode ?? "").toLowerCase();
  return MODES.includes(value) ? value : "ask";
}

/** Display path: relative to the workspace ("." for the root itself) or absolute when outside it. */
export function displayPath(cwd, abs) {
  if (!abs) return ".";
  const rel = path.relative(cwd, abs);
  if (!rel) return ".";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return toPosix(abs);
  return toPosix(rel);
}

export function toolError(text, details = {}) {
  return { content: [{ type: "text", text }], details: { output: text, ...details }, isError: true };
}

/* -------------------------------------------------------------------------- */
/* Plan-mode command classification                                           */
/* -------------------------------------------------------------------------- */

const READ_ONLY_COMMANDS = new Set([
  "ls", "dir", "pwd", "cd", "echo", "printf", "cat", "type", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "ag",
  "find", "fd", "which", "where", "whereis", "whoami", "id", "date", "env", "printenv", "uname", "hostname", "du", "df",
  "tree", "file", "stat", "realpath", "readlink", "basename", "dirname", "sort", "uniq", "cut", "tr", "diff", "cmp",
  "comm", "less", "more", "man", "help", "true", "false", "test", "[", "[[", "sleep", "sha256sum", "sha1sum", "md5sum",
  "sha256", "shasum", "md5", "cksum", "nl", "fold", "fmt", "column", "jq", "yq", "bat", "hexdump", "xxd", "od",
  "git", "npm", "npx", "pnpm", "yarn", "bun", "node", "deno", "python", "python3", "pip", "pip3", "tsc", "eslint", "prettier",
  "rustc", "cargo", "go", "gofmt", "javac", "java", "mvn", "gradle", "make", "cmake", "sed", "awk", "xargs", "ps", "top",
  "lsof", "netstat", "ss", "curl", "wget", "tar", "unzip", "zip", "cp", "mv", "rm", "mkdir", "rmdir", "touch", "chmod",
  "chown", "ln", "tee", "dd", "kill", "pkill", "taskkill", "sh", "bash", "zsh", "cmd", "powershell", "pwsh",
]);

/** Split a shell string into top-level segments on &&, ||, ;, | and newlines. */
function splitSegments(command) {
  const segments = [];
  let current = "";
  let quote = null;
  let depth = 0;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && next !== undefined) {
        current += next;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ";" || ch === "\n")) {
      segments.push(current);
      current = "";
      continue;
    }
    if (depth === 0 && ((ch === "&" && next === "&") || (ch === "|" && next === "|"))) {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }
    // A lone `&` backgrounds a command and starts a new one (but not `>&`, `<&`, `&>`).
    if (depth === 0 && (ch === "|" || (ch === "&" && next !== ">" && !/[<>|]$/.test(current)))) {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current);
  return segments;
}

/** Strip quoted text so metacharacter scans do not trip over string literals. */
function stripQuoted(text) {
  let out = "";
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

/** Remove leading environment assignments (FOO=bar) and wrapper words. */
function commandWords(segment) {
  const rawTokens = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[i])) i += 1;
  if (rawTokens[i] === "env" || rawTokens[i] === "sudo" || rawTokens[i] === "command" || rawTokens[i] === "time" || rawTokens[i] === "nohup") {
    i += 1;
    while (i < rawTokens.length && rawTokens[i].startsWith("-")) i += 1;
  }
  const words = rawTokens.slice(i);
  if (words.length === 0) return { base: "", args: [] };
  const base = path.basename(words[0].replace(/^["']|["']$/g, "")).replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
  return { base, args: words.slice(1) };
}

function firstPositional(args) {
  return args.find((a) => !a.startsWith("-"));
}

function gitReadOnly(args) {
  let i = 0;
  // Skip global git options like -C <path>, -c k=v, --no-pager.
  while (i < args.length) {
    const a = args[i];
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  const sub = (args[i] ?? "").toLowerCase();
  const rest = args.slice(i + 1);
  const readOnlySubs = new Set([
    "status", "log", "diff", "show", "blame", "ls-files", "rev-parse", "describe", "shortlog", "reflog", "grep",
    "cat-file", "ls-tree", "name-rev", "merge-base", "whatchanged", "show-ref", "for-each-ref", "check-ignore",
    "count-objects", "version", "help", "var", "verify-commit", "verify-tag", "show-branch",
  ]);
  if (readOnlySubs.has(sub)) return null;
  if (sub === "branch") {
    const mutatingFlags = ["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force", "--set-upstream-to", "-u", "--unset-upstream", "--edit-description"];
    if (rest.some((a) => mutatingFlags.includes(a))) return `\`git branch ${rest[0] ?? ""}\` modifies branches`;
    if (rest.some((a) => !a.startsWith("-"))) return "`git branch <name>` creates a branch";
    return null;
  }
  if (sub === "tag") {
    if (rest.length === 0) return null;
    const allowed = new Set(["-l", "--list", "-n", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "--column"]);
    if (rest.some((a) => !a.startsWith("-"))) {
      const hasList = rest.some((a) => allowed.has(a));
      if (!hasList) return "`git tag <name>` creates a tag";
    }
    return null;
  }
  if (sub === "remote") {
    if (rest.length === 0 || rest[0] === "-v" || rest[0] === "--verbose" || rest[0] === "show" || rest[0] === "get-url") return null;
    return "`git remote` with those arguments modifies remotes";
  }
  if (sub === "config") {
    const readOnly = rest.some((a) => ["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin"].includes(a));
    return readOnly ? null : "`git config` without --get may modify configuration";
  }
  if (sub === "stash") {
    const action = (rest.find((a) => !a.startsWith("-")) ?? "push").toLowerCase();
    return action === "list" || action === "show" ? null : "`git stash` modifies the working tree";
  }
  if (sub === "worktree") {
    return rest[0] === "list" ? null : "`git worktree` modifies worktrees";
  }
  if (sub === "symbolic-ref") {
    const positional = rest.filter((a) => !a.startsWith("-"));
    return positional.length <= 1 ? null : "`git symbolic-ref <name> <ref>` modifies HEAD";
  }
  return `\`git ${sub || ""}\` is not a read-only git command`;
}

function npmLikeReadOnly(base, args) {
  const first = (args.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
  if (base === "npm" || base === "pnpm") {
    if (["test", "t", "ls", "list", "view", "info", "outdated", "audit", "why", "explain", "root", "bin", "prefix", "doctor", "help", "--version", "-v"].includes(first)) return null;
    if (first === "run" || first === "run-script") {
      const script = (args[args.indexOf(args.find((a) => a.toLowerCase() === first)) + 1] ?? "").toLowerCase();
      return /^(test|tests|lint|typecheck|type-check|check|tsc)([:_-].*)?$/.test(script) ? null : `\`${base} run ${script}\` may modify files`;
    }
    return `\`${base} ${first}\` may modify files or install packages`;
  }
  if (base === "yarn") {
    if (["test", "info", "why", "list", "outdated", "audit", "--version", "-v"].includes(first)) return null;
    if (first === "run") {
      const script = (args[args.indexOf("run") + 1] ?? "").toLowerCase();
      return /^(test|tests|lint|typecheck|type-check|check|tsc)([:_-].*)?$/.test(script) ? null : `\`yarn run ${script}\` may modify files`;
    }
    return `\`yarn ${first}\` may install packages or modify files`;
  }
  if (base === "bun") {
    return ["test", "--version", "-v"].includes(first) ? null : `\`bun ${first}\` may modify files`;
  }
  return null;
}

/**
 * Decide whether a shell command could modify the workspace. Used by Plan
 * mode to block anything that is not clearly read-only. Unrecognized commands
 * are treated as mutating.
 *
 * @param {string} command
 * @returns {{ mutating: boolean, reason: string | null }}
 */
export function classifyCommand(command) {
  const text = String(command ?? "").trim();
  if (!text) return { mutating: false, reason: null };
  const unquoted = stripQuoted(text);
  // Substitution still runs inside double quotes; only single quotes make it literal.
  const expandable = text.replace(/\\.|'[^']*'|("(?:\\.|[^"\\])*")/g, (match, double) => double ?? " ");
  if (/`|\$\(/.test(expandable)) return { mutating: true, reason: "uses command substitution" };
  if (/[<>]\(/.test(unquoted)) return { mutating: true, reason: "uses process substitution" };
  const redirects = unquoted.replace(/\d?>&\d/g, "").replace(/(\d|&)?>>?\s*\/dev\/null(?![\w/])/g, "");
  if (/>/.test(redirects)) return { mutating: true, reason: "redirects output to a file" };

  const segments = splitSegments(text);
  for (const segment of segments) {
    const { base, args } = commandWords(segment);
    if (!base) continue;
    if (!READ_ONLY_COMMANDS.has(base)) return { mutating: true, reason: `\`${base}\` is not on the read-only command list` };
    let reason = null;
    if (base === "git" && args.some((a) => a.startsWith("--output"))) reason = "`git --output` writes a file";
    else if (base === "git" && args.includes("reflog") && args.some((a) => a === "expire" || a === "delete")) reason = "`git reflog` expire/delete rewrites history";
    else if (args.includes("--fix") || (base === "npm" && args.includes("fix"))) reason = `\`${base}\` fix rewrites files`;
    else if (base === "yq" && args.some((a) => a.startsWith("-i") || a === "--inplace")) reason = "`yq -i` rewrites files in place";
    else if (base === "git") reason = gitReadOnly(args);
    else if (["npm", "pnpm", "yarn", "bun"].includes(base)) reason = npmLikeReadOnly(base, args);
    else if (base === "npx") {
      const ok = args.length >= 2 && (args[0] === "tsc" || args[0] === "eslint" || args[0] === "prettier") && args.slice(1).some((a) => a === "--noEmit" || a === "-l" || a === "--list-different" || a === "--check" || a === "--dry-run" || a.startsWith("--noEmit"));
      if (!ok) reason = "`npx` may download or execute arbitrary code";
    } else if (base === "node") {
      const ok = args.length === 1 && ["--version", "-v"].includes(args[0]);
      if (!ok) reason = "`node` can execute scripts that modify files";
    } else if (base === "deno") {
      const ok = ["--version", "-V", "lint", "check"].includes(args[0] ?? "") || (args[0] === "fmt" && args.some((a) => a === "--check"));
      if (!ok) reason = "`deno` may modify files";
    } else if (base === "python" || base === "python3") {
      const ok = args.length === 1 && ["--version", "-V"].includes(args[0]);
      if (!ok) reason = "`python` can execute scripts that modify files";
    } else if (base === "pip" || base === "pip3") {
      const ok = ["list", "show", "freeze", "check", "--version"].includes(args[0] ?? "");
      if (!ok) reason = "`pip` may install or uninstall packages";
    } else if (base === "tsc") {
      if (!args.includes("--noEmit") && args.length > 0) reason = "`tsc` without --noEmit writes compiled output";
    } else if (base === "eslint") {
      if (args.some((a) => a === "--fix" || a === "--fix-type")) reason = "`eslint --fix` rewrites files";
    } else if (base === "prettier") {
      if (args.includes("--write") || args.includes("-w") || !args.includes("--check") && !args.includes("-c") && !args.includes("--list-different") && !args.includes("-l")) reason = "`prettier` without --check rewrites files";
    } else if (base === "cargo") {
      const ok = ["check", "test", "clippy", "tree", "metadata", "search", "--version", "-V", "fmt"].includes(args[0] ?? "") && !(args[0] === "fmt" && !args.includes("--check"));
      if (!ok) reason = "`cargo` may build or modify files";
    } else if (base === "go") {
      const ok = ["test", "vet", "list", "env", "version", "doc"].includes(args[0] ?? "") && !(args[0] === "test" && args.includes("-c"));
      if (!ok) reason = "`go` may build or modify files";
    } else if (base === "rustc" || base === "gofmt" || base === "javac") {
      reason = `\`${base}\` writes build output`;
    } else if (base === "make" || base === "cmake" || base === "gradle" || base === "mvn" || base === "java") {
      reason = `\`${base}\` may build or run project code that modifies files`;
    } else if (base === "sed") {
      if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a === "--in-place" || a.startsWith("--in-place"))) reason = "`sed -i` rewrites files in place";
    } else if (base === "awk") {
      reason = "`awk` can write files";
    } else if (base === "find" || base === "fd") {
      if (args.some((a) => ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls", "-x", "--exec", "-X", "--exec-batch"].includes(a))) {
        reason = `\`${base}\` with ${args.find((a) => a.startsWith("-"))} can modify or execute`;
      }
    } else if (base === "sort") {
      if (args.some((a) => a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output="))) reason = "`sort -o` writes a file";
    } else if (base === "uniq") {
      const positionals = args.filter((a) => !a.startsWith("-"));
      if (positionals.length > 1) reason = "`uniq` with an output file writes to disk";
    } else if (base === "curl" || base === "wget" || base === "tar" || base === "unzip" || base === "zip") {
      reason = `\`${base}\` may write downloaded or extracted files`;
    } else if (["cp", "mv", "rm", "mkdir", "rmdir", "touch", "chmod", "chown", "ln", "tee", "dd", "kill", "pkill", "taskkill", "xargs", "sh", "bash", "zsh", "cmd", "powershell", "pwsh"].includes(base)) {
      reason = `\`${base}\` modifies the system or executes arbitrary commands`;
    }
    if (reason) return { mutating: true, reason };
  }
  return { mutating: false, reason: null };
}

export function isMutatingCommand(command) {
  return classifyCommand(command).mutating;
}

/* -------------------------------------------------------------------------- */
/* Permission gate                                                            */
/* -------------------------------------------------------------------------- */

export const PLAN_MODE_RULE = "Plan mode is read-only. Only `read`, `grep`, `ls` and read-only `bash` commands are allowed.";

export class PermissionGate {
  /**
   * @param {object} [options]
   * @param {"ask"|"auto"|"plan"} [options.mode]
   * @param {(request: object) => void} [options.onRequest] Called when user input is required.
   * @param {(mode: string) => void} [options.onModeChange]
   */
  constructor({ mode = "ask", onRequest = null, onModeChange = null } = {}) {
    this.mode = normalizeMode(mode);
    this.onRequest = onRequest;
    this.onModeChange = onModeChange;
    this.alwaysAllow = new Set();
    this.pending = new Map();
  }

  setMode(mode) {
    const next = normalizeMode(mode);
    if (next === this.mode) return this.mode;
    this.mode = next;
    try {
      this.onModeChange?.(next);
    } catch {
      // Listener failures must not break mode switching.
    }
    return this.mode;
  }

  cycleMode() {
    const index = MODES.indexOf(this.mode);
    return this.setMode(MODES[(index + 1) % MODES.length]);
  }

  isAlwaysAllowed(tool) {
    return this.alwaysAllow.has(tool);
  }

  /**
   * Ask (or decide) whether a tool call may proceed.
   * @param {object} request
   * @param {string} request.id Stable id (the tool call id).
   * @param {string} request.tool Tool name.
   * @param {string} [request.summary] One-line summary for the UI.
   * @param {boolean} [request.blockedInPlan] Whether Plan mode must block this call.
   * @param {string} [request.blockReason]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ action: "allow"|"reject"|"blocked", feedback?: string, reason?: string, auto?: boolean }>}
   */
  check(request, signal) {
    if (this.mode === "plan" && request.blockedInPlan) {
      return Promise.resolve({
        action: "blocked",
        reason: request.blockReason ?? `Plan mode is active: \`${request.tool}\` is blocked. Explore and propose a plan instead.`,
      });
    }
    if (this.mode === "auto" || this.mode === "plan") {
      return Promise.resolve({ action: "allow", auto: true });
    }
    if (this.alwaysAllow.has(request.tool)) {
      return Promise.resolve({ action: "allow", auto: true, session: true });
    }
    if (signal?.aborted) {
      return Promise.resolve({ action: "reject", aborted: true, feedback: "Interrupted by user before permission was granted." });
    }
    return new Promise((resolve) => {
      const entry = { request, resolve, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          if (this.pending.get(request.id) !== entry) return;
          this.pending.delete(request.id);
          resolve({ action: "reject", aborted: true, feedback: "Interrupted by user before permission was granted." });
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.pending.set(request.id, entry);
      try {
        this.onRequest?.({ ...request });
      } catch {
        // A broken UI listener must not deadlock the tool call.
      }
    });
  }

  /**
   * Resolve a pending permission request from the UI.
   * @param {string} id
   * @param {{ action: "once"|"always"|"auto"|"reject", feedback?: string }} decision
   */
  respond(id, decision = {}) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);

    const choice = decision.action ?? "reject";
    if (choice === "always") {
      this.alwaysAllow.add(entry.request.tool);
      entry.resolve({ action: "allow", choice, auto: true, session: true });
    } else if (choice === "auto") {
      this.setMode("auto");
      entry.resolve({ action: "allow", choice, auto: true });
    } else if (choice === "once") {
      entry.resolve({ action: "allow", choice });
    } else {
      entry.resolve({ action: "reject", choice: "reject", aborted: Boolean(decision.aborted), feedback: String(decision.feedback ?? "").trim() });
    }
    return true;
  }

  /** Reject every pending request (used by Esc / interrupts). */
  cancelAll(feedback = "Interrupted by user.") {
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
      entry.resolve({ action: "reject", choice: "reject", aborted: true, feedback });
    }
  }

  /** Clear per-session "always allow" grants. */
  resetSessionGrants() {
    this.alwaysAllow.clear();
  }
}

/* -------------------------------------------------------------------------- */
/* Shell runner                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Run a shell command in `cwd`, streaming merged stdout/stderr chunks.
 * The child is always spawned with stdin ignored so interactive prompts never
 * hang the agent.
 *
 * @param {string} command
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {(chunk: string, stream: "stdout"|"stderr") => void} [options.onOutput]
 * @param {number} [options.maxOutputBytes]
 * @param {Record<string,string>} [options.env]
 */
export function runShell(command, options = {}) {
  const {
    cwd = process.cwd(),
    timeoutMs = DEFAULT_BASH_TIMEOUT_MS,
    signal,
    onOutput = null,
    maxOutputBytes = BASH_MAX_OUTPUT_BYTES,
    env = {},
  } = options;

  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child = null;
    let output = "";
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timeoutHandle = null;
    let fallbackHandle = null;

    const finish = (code, sig, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (fallbackHandle) clearTimeout(fallbackHandle);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - startedAt;
      let exitCode;
      if (timedOut) exitCode = 124;
      else if (aborted) exitCode = 130;
      else if (spawnError) exitCode = 127;
      else if (typeof code === "number") exitCode = code;
      else exitCode = 1;

      if (timedOut) output += `\n[command timed out after ${Math.round(timeoutMs / 1000)}s and was terminated]`;
      if (aborted) output += "\n[command interrupted by user]";
      if (spawnError) output += `\n[failed to start command: ${spawnError.message}]`;
      if (truncated) output += "\n… [output truncated]";
      // Normalize CRLF so diffs and previews stay tidy in the terminal.
      output = output.replace(/\r\n/g, "\n");
      resolve({ command, exitCode, signal: sig ?? null, output, timedOut, aborted, truncated, spawnError: spawnError?.message ?? null, durationMs });
    };

    if (signal?.aborted) {
      aborted = true;
      finish(130, null);
      return;
    }
    if (!String(command ?? "").trim()) {
      finish(0, null);
      return;
    }

    try {
      child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GHOST_CODE: "1", ...env },
      });
    } catch (error) {
      finish(127, null, error);
      return;
    }

    const killTree = () => {
      if (!child?.pid) return;
      if (process.platform === "win32") {
        try {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          killer.on("error", () => {
            try {
              child.kill();
            } catch {
              /* ignore */
            }
          });
        } catch {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
      if (!fallbackHandle) {
        fallbackHandle = setTimeout(() => finish(null, null), 1500);
        fallbackHandle.unref?.();
      }
    };

    const append = (text, stream) => {
      if (!text) return;
      if (!truncated) {
        bytes += Buffer.byteLength(text, "utf8");
        if (bytes > maxOutputBytes) {
          truncated = true;
          output += text.slice(0, Math.max(0, maxOutputBytes - (bytes - Buffer.byteLength(text, "utf8"))));
        } else {
          output += text;
        }
      }
      try {
        onOutput?.(text, stream);
      } catch {
        // UI callback errors must not break the child process handling.
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => append(chunk, "stdout"));
    child.stderr?.on("data", (chunk) => append(chunk, "stderr"));
    child.on("error", (error) => finish(127, null, error));
    child.on("close", (code, sig) => finish(code, sig));
    // A backgrounded grandchild can keep the pipes open after the shell exits.
    child.on("exit", (code, sig) => {
      if (timedOut || aborted || fallbackHandle) return;
      fallbackHandle = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, sig);
      }, 500);
    });

    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);
    }

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/* -------------------------------------------------------------------------- */
/* Diff helpers                                                               */
/* -------------------------------------------------------------------------- */

/** Build a unified diff patch + line statistics between two versions of a file. */
export function makeUnifiedPatch(relPath, oldText, newText) {
  const patch = createTwoFilesPatch(`a/${relPath}`, `b/${relPath}`, oldText ?? "", newText ?? "", "", "", { context: 3 });
  let additions = 0;
  let deletions = 0;
  let inHunks = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunks = true;
      continue;
    }
    if (!inHunks) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { patch, additions, deletions };
}

/* -------------------------------------------------------------------------- */
/* Tool factory                                                               */
/* -------------------------------------------------------------------------- */

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count += 1;
    index = found + Math.max(1, needle.length);
  }
  return count;
}

function looksBinary(buffer) {
  const length = Math.min(buffer.length, 8000);
  for (let i = 0; i < length; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function extensionOf(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  return ext || "";
}

function rejectMessage(tool, feedback, acted = "rejected") {
  const note = feedback ? `\nUser feedback: ${feedback}` : "";
  return `Permission denied: the user ${acted} this \`${tool}\` call.${note}\nDo not repeat the same call unchanged. Adjust your approach or ask the user how to proceed.`;
}

/**
 * Create the Ghost Code toolset.
 *
 * @param {object} options
 * @param {string} options.cwd
 * @param {PermissionGate} options.gate
 * @param {import("./checkpoints.js").CheckpointManager} options.checkpoints
 * @param {number} [options.bashTimeoutMs]
 */
export function createTools({ cwd, gate, checkpoints, bashTimeoutMs = DEFAULT_BASH_TIMEOUT_MS }) {
  const root = path.resolve(cwd);

  const resolveTarget = (p) => {
    const raw = String(p ?? "").trim();
    if (!raw) return null;
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  };

  /* ------------------------------- read ---------------------------------- */
  const readTool = {
    name: "read",
    label: "Read",
    description:
      "Read a file from the workspace and return its contents with 1-indexed line numbers. Always read a file before editing it. Use offset (1-indexed start line) and limit (max lines) to page through large files. Output is capped at 300 lines / 20 KB per call with a continuation hint.",
    parameters: obj(
      {
        path: str({ description: "Path to the file, relative to the workspace or absolute." }),
        offset: opt(int({ description: "1-indexed line number to start reading from (default 1).", minimum: 1 })),
        limit: opt(int({ description: "Maximum number of lines to return (default and max 300).", minimum: 1, maximum: READ_MAX_LINES })),
      },
      { additionalProperties: false },
    ),
    async execute(toolCallId, params, signal) {
      const abs = resolveTarget(params.path);
      if (!abs) return toolError("read: `path` is required.", { kind: "read" });
      const rel = displayPath(root, abs);
      if (signal?.aborted) return toolError("read: interrupted by user.", { kind: "read", path: rel });

      let stat;
      try {
        stat = await fs.stat(abs);
      } catch (error) {
        const reason = error?.code === "ENOENT" ? "file not found" : error?.code === "EACCES" ? "permission denied" : error?.message ?? "cannot access file";
        return toolError(`read: cannot read \`${rel}\`: ${reason}.`, { kind: "read", path: rel });
      }
      if (stat.isDirectory()) {
        return toolError(`read: \`${rel}\` is a directory. Use \`ls\` to list directories.`, { kind: "read", path: rel });
      }

      let buffer;
      try {
        buffer = await fs.readFile(abs);
      } catch (error) {
        return toolError(`read: cannot read \`${rel}\`: ${error.message}`, { kind: "read", path: rel });
      }
      if (looksBinary(buffer)) {
        return toolError(`read: \`${rel}\` appears to be a binary file (${stat.size} bytes) and cannot be displayed as text.`, { kind: "read", path: rel });
      }

      const text = buffer.toString("utf8");
      const allLines = text.split(/\r?\n/);
      // A trailing newline produces a phantom empty last line; drop it for numbering.
      if (allLines.length > 1 && allLines[allLines.length - 1] === "") allLines.pop();
      const totalLines = allLines.length;
      const startLine = Math.max(1, Math.min(Number(params.offset) || 1, Math.max(1, totalLines)));
      const maxLines = Math.max(1, Math.min(Number(params.limit) || READ_MAX_LINES, READ_MAX_LINES));
      const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
      const width = String(startLine + slice.length - 1).length;

      const rendered = [];
      let usedBytes = 0;
      let cutByBytes = false;
      for (let i = 0; i < slice.length; i += 1) {
        const line = `${String(startLine + i).padStart(width)}| ${slice[i]}`;
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;
        if (usedBytes + lineBytes > READ_MAX_BYTES && rendered.length > 0) {
          cutByBytes = true;
          break;
        }
        rendered.push(line);
        usedBytes += lineBytes;
      }

      const endLine = startLine + rendered.length - 1;
      const hasMore = endLine < totalLines;
      let notice;
      if (hasMore) {
        notice = `\n[Showing lines ${startLine}-${endLine} of ${totalLines}${cutByBytes ? " (byte cap reached)" : ""}. Call read with offset=${endLine + 1} to continue.]`;
      } else if (totalLines === 0) {
        notice = "\n[File is empty.]";
      } else {
        notice = `\n[End of file — ${totalLines} line${totalLines === 1 ? "" : "s"} total.]`;
      }

      const output = rendered.join("\n") + notice;
      return {
        content: [{ type: "text", text: output }],
        details: {
          kind: "read",
          path: rel,
          offset: startLine,
          endLine,
          totalLines,
          truncated: hasMore,
          bytes: usedBytes,
          language: extensionOf(abs),
          output,
        },
      };
    },
  };

  /* ------------------------------- write --------------------------------- */
  const writeTool = {
    name: "write",
    label: "Write",
    description:
      "Create a new file or overwrite an existing file with the given content. Parent directories are created automatically. A checkpoint of the previous content is recorded so the change can be undone, and a unified diff is returned. Prefer `edit` for small changes to existing files.",
    parameters: obj(
      {
        path: str({ description: "Path to the file, relative to the workspace or absolute." }),
        content: str({ description: "Complete content to write to the file." }),
      },
      { additionalProperties: false },
    ),
    async execute(toolCallId, params, signal) {
      const abs = resolveTarget(params.path);
      if (!abs) return toolError("write: `path` is required.", { kind: "write" });
      const rel = displayPath(root, abs);
      const content = String(params.content ?? "");
      const before = await fs.readFile(abs, "utf8").catch(() => null);
      const existed = before !== null;
      const oldText = before ?? "";
      const { patch, additions, deletions } = makeUnifiedPatch(rel, existed ? oldText : "", content);
      const summary = `${rel} (${existed ? "overwrite" : "new file"}, +${additions} -${deletions})`;

      const decision = await gate.check(
        {
          id: toolCallId,
          tool: "write",
          summary: rel,
          blockedInPlan: true,
          blockReason: `Plan mode is active: \`write\` to \`${rel}\` was blocked. Explore the codebase and propose a plan instead of modifying files.`,
          preview: { kind: "diff", patch, additions, deletions, path: rel, detail: summary },
        },
        signal,
      );
      if (decision.action === "blocked") {
        return toolError(decision.reason, { kind: "write", path: rel, blocked: true, reason: decision.reason });
      }
      if (decision.action !== "allow") {
        return toolError(rejectMessage("write", decision.feedback), { kind: "write", path: rel, rejected: true });
      }

      try {
        await checkpoints?.snapshot(rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, "utf8");
      } catch (error) {
        return toolError(`write: failed to write \`${rel}\`: ${error.message}`, { kind: "write", path: rel });
      }

      const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      const previewLimit = 200;
      const patchLines = patch.split("\n");
      const clipped = patchLines.length > previewLimit ? patchLines.slice(0, previewLimit).join("\n") + `\n… (diff truncated, ${patchLines.length - previewLimit} more lines)` : patch;
      const output = `${existed ? "Overwrote" : "Created"} \`${rel}\` (${lines} line${lines === 1 ? "" : "s"}, +${additions} -${deletions}).\n\n${clipped}`;
      return {
        content: [{ type: "text", text: output }],
        details: { kind: "write", path: rel, created: !existed, additions, deletions, patch, lines, output },
      };
    },
  };

  /* ------------------------------- edit ---------------------------------- */
  const editTool = {
    name: "edit",
    label: "Edit",
    description:
      "Edit an existing file by replacing an exact block of text. `oldText` must match the file contents exactly — including whitespace and indentation — and must occur exactly once. If it does not match or is ambiguous the edit fails without changing the file. A checkpoint is recorded so the change can be undone, and a unified diff is returned.",
    parameters: obj(
      {
        path: str({ description: "Path to the file, relative to the workspace or absolute." }),
        oldText: str({ description: "Exact existing text to replace. Must be unique within the file." }),
        newText: str({ description: "Replacement text. Use an empty string to delete `oldText`." }),
      },
      { additionalProperties: false },
    ),
    async execute(toolCallId, params, signal) {
      const abs = resolveTarget(params.path);
      if (!abs) return toolError("edit: `path` is required.", { kind: "edit" });
      const rel = displayPath(root, abs);
      let oldText = String(params.oldText ?? "");
      let newText = String(params.newText ?? "");
      if (!oldText) return toolError("edit: `oldText` must not be empty. Provide the exact existing text to replace.", { kind: "edit", path: rel });
      if (oldText === newText) return toolError("edit: `oldText` and `newText` are identical; nothing to change.", { kind: "edit", path: rel });

      let oldContent;
      try {
        oldContent = await fs.readFile(abs, "utf8");
      } catch (error) {
        const reason = error?.code === "ENOENT" ? "file not found — use `write` to create new files" : error.message;
        return toolError(`edit: cannot read \`${rel}\`: ${reason}.`, { kind: "edit", path: rel });
      }

      // `read` shows LF line endings, so map them back onto CRLF files.
      if (!oldContent.includes(oldText) && oldContent.includes("\r\n")) {
        const crlf = (text) => text.replace(/\r?\n/g, "\r\n");
        oldText = crlf(oldText);
        newText = crlf(newText);
      }

      const occurrences = countOccurrences(oldContent, oldText);
      if (occurrences === 0) {
        const hint = oldContent.includes(oldText.trim()) ? " The text exists with different whitespace or indentation — match it exactly." : " Read the file again to confirm the exact current text.";
        return toolError(`edit: \`oldText\` was not found in \`${rel}\`.${hint}`, { kind: "edit", path: rel, notFound: true });
      }
      if (occurrences > 1) {
        return toolError(
          `edit: \`oldText\` is ambiguous — it occurs ${occurrences} times in \`${rel}\`. Include more surrounding context so it matches exactly once.`,
          { kind: "edit", path: rel, ambiguous: true, occurrences },
        );
      }

      const newContent = oldContent.replace(oldText, () => newText);
      const { patch, additions, deletions } = makeUnifiedPatch(rel, oldContent, newContent);
      const summary = `${rel} (+${additions} -${deletions})`;

      const decision = await gate.check(
        {
          id: toolCallId,
          tool: "edit",
          summary: rel,
          blockedInPlan: true,
          blockReason: `Plan mode is active: \`edit\` to \`${rel}\` was blocked. Explore the codebase and propose a plan instead of modifying files.`,
          preview: { kind: "diff", patch, additions, deletions, path: rel, detail: summary },
        },
        signal,
      );
      if (decision.action === "blocked") {
        return toolError(decision.reason, { kind: "edit", path: rel, blocked: true, reason: decision.reason });
      }
      if (decision.action !== "allow") {
        return toolError(rejectMessage("edit", decision.feedback), { kind: "edit", path: rel, rejected: true });
      }

      try {
        if ((await fs.readFile(abs, "utf8")) !== oldContent) {
          return toolError(`edit: \`${rel}\` changed while waiting for approval. Read it again and retry.`, { kind: "edit", path: rel });
        }
        await checkpoints?.snapshot(rel);
        await fs.writeFile(abs, newContent, "utf8");
      } catch (error) {
        return toolError(`edit: failed to write \`${rel}\`: ${error.message}`, { kind: "edit", path: rel });
      }

      const previewLimit = 200;
      const patchLines = patch.split("\n");
      const clipped = patchLines.length > previewLimit ? patchLines.slice(0, previewLimit).join("\n") + `\n… (diff truncated, ${patchLines.length - previewLimit} more lines)` : patch;
      const output = `Edited \`${rel}\` (+${additions} -${deletions}).\n\n${clipped}`;
      return {
        content: [{ type: "text", text: output }],
        details: { kind: "edit", path: rel, additions, deletions, patch, output },
      };
    },
  };

  /* ------------------------------- bash ---------------------------------- */
  const bashTool = {
    name: "bash",
    label: "Bash",
    description:
      "Run a shell command in the project directory and return its exit code and output. stdout and stderr are streamed live. Commands run non-interactively (stdin is closed) and are terminated after `timeout` seconds (default 30, max 600). Use for tests, builds, git, package managers and inspection.",
    parameters: obj(
      {
        command: str({ description: "Shell command to execute." }),
        timeout: opt(int({ description: "Timeout in seconds (default 30, max 600).", minimum: 1, maximum: 600 })),
      },
      { additionalProperties: false },
    ),
    async execute(toolCallId, params, signal, onUpdate) {
      const command = String(params.command ?? "").trim();
      if (!command) return toolError("bash: `command` must not be empty.", { kind: "bash" });
      const timeoutSec = Math.max(1, Math.min(Number(params.timeout) || Math.round(bashTimeoutMs / 1000), 600));
      const timeoutMs = Math.max(1000, Math.min(timeoutSec * 1000, MAX_BASH_TIMEOUT_MS));
      const classification = classifyCommand(command);

      const decision = await gate.check(
        {
          id: toolCallId,
          tool: "bash",
          summary: command,
          blockedInPlan: classification.mutating,
          blockReason: `Plan mode is active: \`${command}\` was blocked because it ${classification.reason ?? "may modify the workspace"}. Only read-only commands are allowed in plan mode.`,
          preview: { kind: "command", command },
        },
        signal,
      );
      if (decision.action === "blocked") {
        return toolError(decision.reason, { kind: "bash", command, blocked: true, reason: decision.reason });
      }
      if (decision.action !== "allow") {
        return toolError(rejectMessage("bash", decision.feedback), { kind: "bash", command, rejected: true });
      }

      let streamed = "";
      let lastUpdate = 0;
      const result = await runShell(command, {
        cwd: root,
        timeoutMs,
        signal,
        onOutput: (chunk) => {
          streamed += chunk;
          const now = Date.now();
          if (!onUpdate || now - lastUpdate < 90) return;
          lastUpdate = now;
          onUpdate({
            content: [{ type: "text", text: streamed }],
            details: { kind: "bash", command, streaming: true, output: streamed },
          });
        },
      });

      const header = `exit code: ${result.exitCode}${result.timedOut ? " (timed out)" : ""}${result.aborted ? " (interrupted)" : ""}`;
      const body = result.output.trimEnd();
      const output = body ? `${header}\n${body}` : `${header}\n(no output)`;
      const isError = result.exitCode !== 0 || result.timedOut;
      const details = {
        kind: "bash",
        command,
        exitCode: result.exitCode,
        output: body || "(no output)",
        timedOut: result.timedOut,
        aborted: result.aborted,
        durationMs: result.durationMs,
      };
      if (isError) return { content: [{ type: "text", text: output }], details, isError: true };
      return { content: [{ type: "text", text: output }], details };
    },
  };

  /* ------------------------------- grep ---------------------------------- */
  const grepTool = {
    name: "grep",
    label: "Grep",
    description:
      "Search file contents in the workspace with a regular expression (or literal text). Ignores .git, node_modules, dist, build and other generated directories. Returns `file:line: match` lines. Narrow the search with `path` (directory or file) and `glob`.",
    parameters: obj(
      {
        pattern: str({ description: "Regular expression (or literal text when `literal` is true) to search for." }),
        path: opt(str({ description: "Directory or file to search, relative to the workspace (default: workspace root)." })),
        glob: opt(str({ description: "Glob filter relative to the search path, e.g. `**/*.js` or `src/**/*.ts`." })),
        ignoreCase: opt(bool({ description: "Case-insensitive search (default false)." })),
        literal: opt(bool({ description: "Treat `pattern` as literal text instead of a regex (default false)." })),
        maxResults: opt(int({ description: "Maximum number of matches to return (default 100, max 500).", minimum: 1, maximum: GREP_MAX_RESULTS })),
      },
      { additionalProperties: false },
    ),
    async execute(toolCallId, params, signal) {
      const pattern = String(params.pattern ?? "");
      if (!pattern) return toolError("grep: `pattern` must not be empty.", { kind: "grep" });
      const searchRoot = resolveTarget(params.path) ?? root;
      const relRoot = displayPath(root, searchRoot);
      const maxResults = Math.max(1, Math.min(Number(params.maxResults) || GREP_DEFAULT_RESULTS, GREP_MAX_RESULTS));

      let regex;
      try {
        const source = params.literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
        regex = new RegExp(source, params.ignoreCase ? "i" : "");
      } catch (error) {
        return toolError(`grep: invalid regular expression \`${pattern}\`: ${error.message}`, { kind: "grep", pattern });
      }

      let files = [];
      try {
        const stat = await fs.stat(searchRoot);
        if (stat.isFile()) {
          files = [searchRoot];
        } else if (stat.isDirectory()) {
          const globPattern = params.glob ? String(params.glob) : "**/*";
          files = await fg(globPattern, {
            cwd: searchRoot,
            onlyFiles: true,
            absolute: true,
            dot: false,
            followSymbolicLinks: false,
            suppressErrors: true,
            ignore: HARD_IGNORES,
          });
        } else {
          return toolError(`grep: \`${relRoot}\` is neither a file nor a directory.`, { kind: "grep", pattern });
        }
      } catch (error) {
        return toolError(`grep: cannot search \`${relRoot}\`: ${error.message}`, { kind: "grep", pattern });
      }
      files.sort();

      const matches = [];
      let truncated = false;
      const BATCH = 48;
      // Literal searches can skip splitting files that cannot match.
      const needle = params.literal && !params.ignoreCase ? pattern : null;
      outer: for (let i = 0; i < files.length; i += BATCH) {
        if (signal?.aborted) break;
        const batch = files.slice(i, i + BATCH);
        const results = await Promise.all(
          batch.map(async (file) => {
            if (BINARY_EXTENSIONS.has(extensionOf(file))) return [];
            try {
              const stat = await fs.stat(file);
              if (stat.size > 2 * 1024 * 1024) return [];
              const buffer = await fs.readFile(file);
              if (looksBinary(buffer)) return [];
              const content = buffer.toString("utf8");
              if (needle !== null && !content.includes(needle)) return [];
              const lines = content.split(/\r?\n/);
              const hits = [];
              for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
                const line = lines[lineNo];
                if (line.length > 4000) continue;
                if (regex.test(line)) {
                  hits.push({
                    file: displayPath(root, file),
                    line: lineNo + 1,
                    text: line.trim().slice(0, 240),
                  });
                }
              }
              return hits;
            } catch {
              return [];
            }
          }),
        );
        for (const hits of results) {
          for (const hit of hits) {
            if (matches.length >= maxResults) {
              truncated = true;
              break outer;
            }
            matches.push(hit);
          }
        }
      }

      if (signal?.aborted) return toolError("grep: interrupted by user.", { kind: "grep", pattern });
      if (matches.length === 0) {
        const output = `No matches found for /${pattern}/${params.ignoreCase ? "i" : ""} in ${relRoot} (${files.length} file${files.length === 1 ? "" : "s"} searched).`;
        return { content: [{ type: "text", text: output }], details: { kind: "grep", pattern, path: relRoot, matches: 0, files: 0, output, truncated: false } };
      }

      const fileCount = new Set(matches.map((m) => m.file)).size;
      const lines = matches.map((m) => `${m.file}:${m.line}: ${m.text}`);
      const footer = truncated ? `\n[Results truncated at ${maxResults} matches. Use a narrower pattern, path, glob, or a higher maxResults.]` : "";
      const output = `${lines.join("\n")}${footer}\n\n${matches.length} match${matches.length === 1 ? "" : "es"} in ${fileCount} file${fileCount === 1 ? "" : "s"}.`;
      return {
        content: [{ type: "text", text: output }],
        details: { kind: "grep", pattern, path: relRoot, matches: matches.length, files: fileCount, output, truncated },
      };
    },
  };

  /* -------------------------------- ls ----------------------------------- */
  const lsTool = {
    name: "ls",
    label: "List",
    description: "List the entries of a directory in the workspace (directories first, `.git` hidden). Useful for orientation before reading files.",
    parameters: obj(
      {
        path: opt(str({ description: "Directory to list, relative to the workspace (default: workspace root)." })),
      },
      { additionalProperties: false },
    ),
    async execute(toolCallId, params, signal) {
      // An omitted or blank path means the workspace root.
      const abs = resolveTarget(params.path) ?? root;
      const rel = displayPath(root, abs);
      if (signal?.aborted) return toolError("ls: interrupted by user.", { kind: "ls", path: rel });
      let stat;
      try {
        stat = await fs.stat(abs);
      } catch (error) {
        return toolError(`ls: cannot list \`${rel}\`: ${error?.code === "ENOENT" ? "directory not found" : error.message}`, { kind: "ls", path: rel });
      }
      if (!stat.isDirectory()) return toolError(`ls: \`${rel}\` is not a directory. Use \`read\` to view files.`, { kind: "ls", path: rel });
      let dirents;
      try {
        dirents = await fs.readdir(abs, { withFileTypes: true });
      } catch (error) {
        return toolError(`ls: cannot list \`${rel}\`: ${error.message}`, { kind: "ls", path: rel });
      }
      const entries = dirents
        .filter((d) => d.name !== ".git")
        .map((d) => ({ name: d.name, dir: d.isDirectory() }))
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      const cap = 300;
      const shown = entries.slice(0, cap);
      const lines = shown.map((e) => (e.dir ? `${e.name}/` : e.name));
      if (entries.length > cap) lines.push(`… +${entries.length - cap} more entries`);
      const header = `${rel === "." ? "workspace root" : rel} (${entries.length} ${entries.length === 1 ? "entry" : "entries"})`;
      const output = `${header}\n${lines.join("\n") || "(empty directory)"}`;
      return {
        content: [{ type: "text", text: output }],
        details: { kind: "ls", path: rel, entries: shown.map((e) => (e.dir ? `${e.name}/` : e.name)), output },
      };
    },
  };

  const tools = [readTool, writeTool, editTool, bashTool, grepTool, lsTool];
  return { tools, byName: new Map(tools.map((t) => [t.name, t])) };
}
