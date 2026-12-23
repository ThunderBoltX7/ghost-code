/**
 * session.js — append-only JSONL session persistence.
 *
 * Layout: ~/.ghost-code/sessions/<project-hash>/<session-id>.jsonl
 * The first line is a `session` header; every following line is an event with
 * a stable `id`, `parentId` (the previous line), `ts` and payload fields.
 * `/resume` lists stored sessions and `/branch` forks the conversation from
 * any prior turn into a brand-new session file.
 */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

export const SESSION_VERSION = 1;

/** Stable short hash of a workspace path, used to namespace per-project state. */
export function projectHash(cwd) {
  let normalized = path.resolve(cwd);
  if (process.platform === "win32") normalized = normalized.toLowerCase();
  return crypto.createHash("sha1").update(normalized).digest("hex").slice(0, 12);
}

export function newSessionId() {
  return `s-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

/** Collapse whitespace and clip text to a single-line preview. */
export function previewText(text, max = 72) {
  const clean = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part?.type === "text" ? part.text : part?.type === "thinking" ? part.thinking : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function safeParse(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** Read a session file into an array of entries (header first). Tolerates truncated last lines. */
export async function readSessionFile(file) {
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const entry = safeParse(line);
    if (entry && typeof entry === "object") entries.push(entry);
  }
  return entries;
}

/** Directory holding sessions for a given workspace. */
export function sessionsRoot({ cwd, home } = {}) {
  return path.join(home ?? os.homedir(), ".ghost-code", "sessions", projectHash(cwd ?? process.cwd()));
}

/** Summarize raw entries into picker-friendly metadata. */
export function summarizeSession(entries, file) {
  const header = entries[0]?.type === "session" ? entries[0] : {};
  const userEntries = entries.filter((e) => e.type === "user");
  const firstUser = userEntries[0];
  const last = entries[entries.length - 1] ?? header;
  const title = header.title || (firstUser ? previewText(firstUser.text, 64) : "Empty session");
  let model = header.model ?? null;
  for (const entry of entries) {
    if (entry.type === "model" && entry.model) model = entry.model;
  }
  return {
    id: header.id ?? path.basename(file, ".jsonl"),
    file: file ?? null,
    title,
    createdAt: header.ts ?? last.ts ?? null,
    updatedAt: last.ts ?? header.ts ?? null,
    turns: userEntries.length,
    events: Math.max(0, entries.length - 1),
    model,
    cwd: header.cwd ?? null,
    parentSession: header.parentSession ?? null,
    forkPoint: header.forkPoint ?? null,
    preview: userEntries.slice(-1)[0] ? previewText(userEntries.slice(-1)[0].text, 80) : "",
  };
}

/** List all sessions for a workspace, newest first. */
export async function listSessions({ cwd, home, dir } = {}) {
  const root = dir ?? sessionsRoot({ cwd, home });
  let names = [];
  try {
    names = await fs.readdir(root);
  } catch {
    return [];
  }
  const sessions = [];
  await Promise.all(
    names
      .filter((name) => name.endsWith(".jsonl"))
      .map(async (name) => {
        const file = path.join(root, name);
        const entries = await readSessionFile(file);
        if (entries.length > 0) sessions.push(summarizeSession(entries, file));
      }),
  );
  sessions.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")) || String(b.id).localeCompare(String(a.id)));
  return sessions;
}

/**
 * Convert persisted entries into Pi messages for resuming a conversation.
 * Honors the most recent compaction event and drops dangling tool calls so the
 * replayed transcript is always structurally valid for providers.
 */
export function buildMessagesFromEntries(entries) {
  let start = 1;
  let compaction = null;
  const usageTotals = emptyUsage();
  for (const entry of entries) if (entry?.type === "assistant") addUsage(usageTotals, entry.usage);
  for (let i = entries.length - 1; i >= 1; i -= 1) {
    if (entries[i].type === "compaction") {
      compaction = entries[i];
      const cut = entries.findIndex((e) => e.id === compaction.cutBeforeEntryId);
      start = cut > 0 ? cut : i + 1;
      break;
    }
  }

  const slice = entries.slice(start).filter((e) => e && e.type !== "session");
  const messages = [];

  if (compaction?.summary) {
    messages.push({
      role: "user",
      content: compactionBlockText(compaction),
      timestamp: new Date(compaction.ts ?? Date.now()).getTime(),
    });
  }

  // Collect all tool results that exist in the retained window.
  const resultsByCall = new Map();
  for (const entry of slice) {
    if (entry.type === "tool_result" && entry.toolCallId) resultsByCall.set(entry.toolCallId, entry);
  }

  const emittedResults = new Set();
  let seq = 0;

  for (const entry of slice) {
    seq += 1;
    if (entry.type === "user") {
      const text = typeof entry.fullText === "string" && entry.fullText.trim() ? entry.fullText : typeof entry.text === "string" ? entry.text : "";
      if (!text.trim()) continue;
      messages.push({ role: "user", content: text, timestamp: new Date(entry.ts ?? Date.now()).getTime() });
    } else if (entry.type === "shell" && entry.inject) {
      messages.push({ role: "user", content: shellContextText(entry), timestamp: new Date(entry.ts ?? Date.now()).getTime() });
    } else if (entry.type === "assistant") {
      const content = Array.isArray(entry.content) ? entry.content : [];
      const kept = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "toolCall") {
          // Only keep tool calls that actually produced a result.
          if (!resultsByCall.has(block.id) || emittedResults.has(block.id)) continue;
          kept.push(block);
        } else if (block.type === "text") {
          if (block.text) kept.push(block);
        } else if (block.type === "thinking") {
          if (block.thinking) kept.push(block);
        }
      }
      const hasToolCalls = kept.some((b) => b.type === "toolCall");
      const hasText = kept.some((b) => b.type === "text" && b.text.trim().length > 0);
      const stopReason = entry.stopReason;
      if (kept.length === 0) continue;
      if (!hasToolCalls && !hasText && (stopReason === "error" || stopReason === "aborted")) continue;
      const usage = { ...emptyUsage(), ...(entry.usage ?? {}) };
      messages.push({
        role: "assistant",
        content: kept,
        api: entry.api ?? "replayed",
        provider: entry.provider ?? "replayed",
        model: entry.model ?? "unknown",
        usage,
        stopReason: stopReason === "toolUse" && !hasToolCalls ? "stop" : stopReason ?? "stop",
        ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
        timestamp: new Date(entry.ts ?? Date.now()).getTime(),
      });
      // Results go right after their calls, even if a steer message was logged in between.
      for (const block of kept) {
        if (block.type !== "toolCall" || emittedResults.has(block.id)) continue;
        emittedResults.add(block.id);
        pushResult(resultsByCall.get(block.id));
      }
    }
    // `tool_result`, `mode`, `model` and `compaction` entries are not replayed here.
  }

  return { messages, compaction, usageTotals, turns: messages.filter((m) => m.role === "user").length };

  function pushResult(entry) {
      messages.push({
        role: "toolResult",
        toolCallId: entry.toolCallId,
        toolName: entry.toolName ?? "tool",
        content: Array.isArray(entry.content) ? entry.content : [{ type: "text", text: String(entry.content ?? "") }],
        details: entry.details,
        isError: Boolean(entry.isError),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        timestamp: new Date(entry.ts ?? Date.now()).getTime(),
      });
  }
}

export function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function addUsage(target, usage) {
  if (!usage) return target;
  target.input = (target.input ?? 0) + (usage.input ?? 0);
  target.output = (target.output ?? 0) + (usage.output ?? 0);
  target.cacheRead = (target.cacheRead ?? 0) + (usage.cacheRead ?? 0);
  target.cacheWrite = (target.cacheWrite ?? 0) + (usage.cacheWrite ?? 0);
  target.totalTokens = (target.totalTokens ?? 0) + (usage.totalTokens ?? 0);
  if (usage.cost) {
    target.cost.input += usage.cost.input ?? 0;
    target.cost.output += usage.cost.output ?? 0;
    target.cost.cacheRead += usage.cost.cacheRead ?? 0;
    target.cost.cacheWrite += usage.cost.cacheWrite ?? 0;
    target.cost.total += usage.cost.total ?? 0;
  }
  return target;
}

/** Text block injected in place of compacted history. */
export function compactionBlockText(compaction) {
  return [
    "[Compacted conversation summary — older turns were summarized to save context. Treat this as established history.]",
    "",
    compaction.summary ?? "",
  ].join("\n");
}

/** Model-facing message for a `!` shell passthrough that was added to context. */
export function shellContextText(entry) {
  const out = String(entry.output ?? "").trim().slice(0, 4000);
  return `[Shell command run directly by the user — output is available for reference; no reply was requested]\n$ ${entry.command}\nexit code: ${entry.exitCode}\n${out || "(no output)"}`;
}

export class SessionStore {
  /**
   * @param {object} options
   * @param {string} options.cwd
   * @param {string} [options.home]
   * @param {string} [options.dir] Explicit sessions directory (defaults to the project-scoped one).
   */
  constructor({ cwd, home, dir } = {}) {
    this.cwd = path.resolve(cwd ?? process.cwd());
    this.home = home;
    this.dir = dir ?? sessionsRoot({ cwd: this.cwd, home });
    this.sessionId = null;
    this.filePath = null;
    this.entries = [];
    this._seq = 0;
    this._queue = Promise.resolve();
    this._lastId = null;
  }

  /** Create a brand-new session file with a header line. */
  async create({ title = null, model = null, parentSession = null, forkPoint = null } = {}) {
    await fs.mkdir(this.dir, { recursive: true });
    this.sessionId = newSessionId();
    this.filePath = path.join(this.dir, `${this.sessionId}.jsonl`);
    this.entries = [];
    this._seq = 0;
    this._lastId = null;
    const header = {
      type: "session",
      id: this.sessionId,
      parentId: null,
      ts: new Date().toISOString(),
      version: SESSION_VERSION,
      cwd: this.cwd,
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      ...(parentSession ? { parentSession } : {}),
      ...(forkPoint ? { forkPoint } : {}),
    };
    await fs.writeFile(this.filePath, JSON.stringify(header) + "\n", "utf8");
    this.entries.push(header);
    this._lastId = this.sessionId;
    return header;
  }

  /** Load an existing session file. */
  async load(sessionId) {
    const file = sessionId.endsWith(".jsonl") ? path.join(this.dir, sessionId) : path.join(this.dir, `${sessionId}.jsonl`);
    const entries = await readSessionFile(file);
    if (entries.length === 0) throw new Error(`Session not found or empty: ${sessionId}`);
    // Terminate a half-written last line so the next append is not glued onto it.
    const raw = await fs.readFile(file, "utf8");
    if (!raw.endsWith("\n")) await fs.appendFile(file, "\n", "utf8");
    this.filePath = file;
    this.entries = entries;
    this.sessionId = entries[0]?.id ?? sessionId.replace(/\.jsonl$/, "");
    this._seq = entries.length;
    this._lastId = entries[entries.length - 1]?.id ?? null;
    return entries;
  }

  /** List sessions in this store's directory. */
  async list() {
    return listSessions({ dir: this.dir });
  }

  /** Append one event line. Writes are serialized to preserve line ordering. */
  append(type, payload = {}) {
    this._seq += 1;
    const entry = {
      type,
      id: `e-${this.sessionId ?? "draft"}-${this._seq}`,
      parentId: this._lastId,
      ts: new Date().toISOString(),
      ...payload,
    };
    this._lastId = entry.id;
    this.entries.push(entry);
    const file = this.filePath;
    if (file) {
      const line = JSON.stringify(entry) + "\n";
      this._queue = this._queue.then(
        () => fs.appendFile(file, line, "utf8").catch(() => undefined),
        () => fs.appendFile(file, line, "utf8").catch(() => undefined),
      );
    }
    return entry;
  }

  /** Wait until every queued append has reached disk. */
  async flush() {
    await this._queue;
  }

  /** All user turns with their entry ids, used by the /branch picker. */
  userTurns() {
    const turns = [];
    for (const entry of this.entries) {
      if (entry.type !== "user" || !String(entry.text ?? "").trim()) continue;
      const idx = this.entries.indexOf(entry);
      const reply = this.entries.find((e, i) => i > idx && e.type === "assistant" && messageText(e.content).trim());
      turns.push({
        id: entry.id,
        index: idx,
        number: turns.length + 1,
        text: entry.text,
        preview: previewText(entry.text, 68),
        ts: entry.ts,
        replyPreview: reply ? previewText(messageText(reply.content), 60) : "",
      });
    }
    return turns;
  }

  /**
   * Fork the conversation from just before the given user turn into a new
   * session file. Everything before that turn is copied; the new branch starts
   * without that turn so the user can rephrase or take a different path.
   *
   * @param {string} entryId Id of the user entry to fork before.
   * @returns {Promise<SessionStore>} A new store positioned on the forked session.
   */
  async forkBefore(entryId) {
    const cutIndex = this.entries.findIndex((e) => e.id === entryId);
    if (cutIndex < 0) throw new Error("That turn no longer exists in this session.");
    const kept = this.entries.slice(1, cutIndex);
    const parentHeader = this.entries[0] ?? {};
    const child = new SessionStore({ cwd: this.cwd, home: this.home, dir: this.dir });
    await child.create({
      title: `branch of ${previewText(parentHeader.title ?? this.userTurns()[0]?.text ?? "session", 40)}`,
      model: parentHeader.model ?? null,
      parentSession: this.sessionId,
      forkPoint: this.entries[cutIndex].id,
    });
    const newIds = new Map();
    for (const entry of kept) {
      const { id, parentId: _parentId, type, ...rest } = entry;
      if (rest.cutBeforeEntryId) rest.cutBeforeEntryId = newIds.get(rest.cutBeforeEntryId) ?? null;
      newIds.set(id, child.append(type, rest).id);
    }
    await child.flush();
    return child;
  }

  /** A detached copy of the current store (used for `/clear` rollover). */
  async fresh(options = {}) {
    const next = new SessionStore({ cwd: this.cwd, home: this.home, dir: this.dir });
    await next.create({ model: options.model ?? null, title: options.title ?? null });
    return next;
  }
}

/** One-shot helper for `--continue`: load the latest session, or create a fresh one. */
export async function openOrCreateSession({ cwd, home, continueLatest = false, model = null } = {}) {
  const store = new SessionStore({ cwd, home });
  if (continueLatest) {
    const sessions = await store.list();
    if (sessions.length > 0) {
      try {
        await store.load(sessions[0].id);
        return { store, resumed: true };
      } catch {
        // Fall through to creating a fresh session when the newest file is unreadable.
      }
    }
  }
  await store.create({ model });
  return { store, resumed: false };
}
