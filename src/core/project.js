/**
 * project.js — workspace awareness for Ghost Code.
 *
 * Discovers project instruction files (GHOST.md > AGENTS.md > CLAUDE.md),
 * inspects git state and assembles the system prompt handed to Pi.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const execFileAsync = promisify(execFile);

/** Instruction files in priority order. The first one found per directory wins. */
export const INSTRUCTION_FILES = ["GHOST.md", "AGENTS.md", "CLAUDE.md"];

const MAX_INSTRUCTION_BYTES = 24 * 1024;
const MAX_INSTRUCTION_FILES = 4;
const MAX_WALK_LEVELS = 8;

/**
 * Walk from `cwd` up to the filesystem root (or home directory) collecting the
 * nearest instruction files. The closest file to `cwd` comes first.
 *
 * @param {string} cwd
 * @returns {Promise<Array<{ path: string, name: string, content: string, truncated: boolean }>>}
 */
export async function findProjectInstructions(cwd) {
  const found = [];
  const home = safeResolve(os.homedir());
  let dir = safeResolve(cwd);
  const seen = new Set();

  for (let level = 0; level < MAX_WALK_LEVELS && dir && !seen.has(dir); level += 1) {
    seen.add(dir);
    for (const name of INSTRUCTION_FILES) {
      const candidate = path.join(dir, name);
      let stat;
      try {
        stat = await fs.stat(candidate);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      try {
        const raw = await fs.readFile(candidate, "utf8");
        const truncated = Buffer.byteLength(raw, "utf8") > MAX_INSTRUCTION_BYTES;
        const content = truncated ? raw.slice(0, MAX_INSTRUCTION_BYTES) : raw;
        found.push({ path: candidate, name, content: content.trim(), truncated });
      } catch {
        // Unreadable instruction files are skipped rather than aborting startup.
      }
      break;
    }
    if (found.length >= MAX_INSTRUCTION_FILES) break;
    if (dir === home) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Present files from the outermost directory to the innermost so that the
  // most specific instructions are read last (and therefore win in practice).
  return found.reverse();
}

/**
 * Inspect the git repository that contains `cwd`.
 *
 * @param {string} cwd
 * @returns {Promise<{ isRepo: boolean, branch: string | null, dirty: boolean, changedFiles: number, root: string | null }>}
 */
export async function getGitInfo(cwd) {
  const run = async (args) => {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  };

  try {
    const inside = (await run(["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") return emptyGit();
  } catch {
    return emptyGit();
  }

  const [head, status, top] = await Promise.all(
    [["rev-parse", "--abbrev-ref", "HEAD"], ["status", "--porcelain"], ["rev-parse", "--show-toplevel"]].map((args) => run(args).catch(() => null)),
  );
  let branch = head?.trim() || null;
  if (!branch || branch === "HEAD") {
    // Detached HEAD or an unborn branch: try the symbolic ref, then the short hash.
    try {
      branch = (await run(["symbolic-ref", "--short", "HEAD"])).trim();
    } catch {
      try {
        branch = (await run(["rev-parse", "--short", "HEAD"])).trim();
      } catch {
        branch = "HEAD";
      }
      if (branch) branch = `@${branch}`;
    }
  }

  const changedFiles = (status ?? "").split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  const dirty = changedFiles > 0;
  const root = top?.trim() || null;

  return { isRepo: true, branch, dirty, changedFiles, root };
}

function emptyGit() {
  return { isRepo: false, branch: null, dirty: false, changedFiles: 0, root: null };
}

/** Shorten an absolute path for display (replaces home with ~). */
export function shortPath(target, home = os.homedir()) {
  const abs = safeResolve(target);
  const homeAbs = safeResolve(home);
  if (!abs) return String(target ?? "");
  if (homeAbs && (abs === homeAbs || abs.startsWith(homeAbs + path.sep))) {
    return "~" + abs.slice(homeAbs.length);
  }
  return abs;
}

function safeResolve(p) {
  try {
    return path.resolve(p);
  } catch {
    return null;
  }
}

function shellName() {
  if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
  return process.env.SHELL || "/bin/sh";
}

function shellInfo() {
  if (process.platform === "win32") return `${path.basename(shellName())} (Windows command prompt)`;
  return shellName();
}

/**
 * Assemble the full system prompt for Ghost Code, injecting workspace metadata
 * and project rules discovered on disk.
 *
 * @param {object} input
 * @param {string} input.cwd
 * @param {Array<{ path: string, name: string, content: string, truncated: boolean }>} input.instructions
 * @param {{ isRepo: boolean, branch: string | null, dirty: boolean, changedFiles: number }} input.git
 * @param {string} [input.mode]
 * @param {string} [input.modelLabel]
 */
export function buildSystemPrompt({ cwd, instructions = [], git, mode = "ask" }) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = [];

  lines.push(
    "You are Ghost Code, an expert terminal coding agent. You help engineers understand, modify, and ship real codebases directly from the command line.",
    "Be precise, pragmatic, and concise. Prefer acting over asking when the intent is clear, and always verify your work before claiming it is done.",
  );

  lines.push("");
  lines.push("# Environment");
  lines.push(`- Operating system: ${os.type()} ${os.release()} (${process.platform}/${process.arch})`);
  lines.push(`- Shell: ${shellInfo()}`);
  lines.push(`- Working directory: ${path.resolve(cwd)}`);
  lines.push(`- Date: ${today}`);
  if (git?.isRepo) {
    lines.push(`- Git: branch ${git.branch ?? "unknown"}${git.dirty ? `, dirty (${git.changedFiles} changed path${git.changedFiles === 1 ? "" : "s"})` : ", clean"}`);
  } else {
    lines.push("- Git: not a git repository");
  }

  if (instructions.length > 0) {
    lines.push("");
    lines.push("# Project instructions");
    lines.push(
      "The following project rule files were discovered automatically. Follow them strictly; they override your general defaults. If they conflict with a direct user request, follow the user and mention the conflict.",
    );
    for (const file of instructions) {
      lines.push("");
      lines.push(`<project-rules source="${file.path}"${file.truncated ? " truncated=\"true\"" : ""}>`);
      lines.push(file.content);
      lines.push("</project-rules>");
    }
  }

  lines.push("");
  lines.push("# Tools");
  lines.push("- `read`: inspect files with 1-indexed line numbers. Always read the relevant region of a file before editing it. Use `offset`/`limit` to page through large files.");
  lines.push("- `write`: create a new file or overwrite an existing one. Prefer this for brand-new files; prefer `edit` for surgical changes.");
  lines.push("- `edit`: replace an exact, unique block of text (`oldText` -> `newText`). Include enough surrounding context for `oldText` to match exactly once, including whitespace and indentation.");
  lines.push("- `bash`: run shell commands in the project directory. Use it for builds, tests, git, and inspection. Prefer non-interactive commands. Output and exit code are returned.");
  if (process.platform === "win32") {
    lines.push("  - On this Windows machine commands run through cmd.exe: use `dir`, `type`, `findstr`, `where`, `copy`, `del`, or `powershell -NoProfile -Command \"...\"` — not POSIX tools like `ls`, `cat`, `rm` or `grep` (they usually are not installed). Quote paths with double quotes.");
  }
  lines.push("- `grep`: regex/text search across the workspace (ignores .git, node_modules, dist). Returns `file:line: match`.");
  lines.push("- `ls`: list a directory compactly.");
  lines.push("- Output is capped per reply (often only 4k–8k tokens). Keep tool arguments small: build large files in pieces (a short `write` first, then `edit` to append sections) or generate them with a script via `bash`. If a tool call fails with truncated or invalid JSON arguments, split it into smaller calls instead of resending it.");
  lines.push("", "Never invent file contents or command output; inspect first. When several independent reads or searches are needed, issue the tool calls together.");

  lines.push("");
  lines.push("# Working style");
  lines.push("- Make minimal, focused changes that match the surrounding code's conventions, naming, and style.");
  lines.push("- Do not add placeholder code, TODOs, or dead code. Do not rewrite files wholesale for small edits.");
  lines.push("- After modifying code, run the most relevant tests or checks when feasible and report the real result.");
  lines.push("- The user can see a compact view of your tool activity. Do not repeat raw tool output verbatim; summarize what matters.");
  lines.push("- Final answers: short, concrete, and grounded in what you changed or found. Reference files as `path/to/file` and mention follow-ups only when genuinely useful.");
  lines.push("- If a tool call is rejected or blocked, respect the decision. Explain what you need and wait for guidance instead of retrying the same call.");

  if (mode === "plan") {
    lines.push("");
    lines.push("# Current mode: PLAN");
    lines.push(
      "Plan mode is active. You may only explore: `read`, `grep`, `ls` and read-only `bash` commands are allowed. `write`, `edit` and mutating `bash` commands are blocked automatically. Inspect the codebase thoroughly, then respond with a concrete, ordered implementation plan (files to touch, changes, risks, verification steps). Do not attempt to modify anything until the user switches out of plan mode.",
    );
  }

  return lines.join("\n").trim();
}

/** Convenience wrapper: gather everything and return the prompt plus raw context. */
export async function loadProjectContext({ cwd, mode = "ask" }) {
  const [instructions, git] = await Promise.all([findProjectInstructions(cwd), getGitInfo(cwd)]);
  const systemPrompt = buildSystemPrompt({ cwd, instructions, git, mode });
  return { cwd: path.resolve(cwd), instructions, git, systemPrompt };
}
