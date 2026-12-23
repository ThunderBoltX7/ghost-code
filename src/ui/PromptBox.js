/**
 * PromptBox.js — the input dock.
 *
 * Framed by full-width dim hairlines with a `>` prefix ($ when the draft
 * starts with `!` for shell passthrough). Supports:
 *   - `/` filterable slash-command palette (Up/Down, Tab complete, Enter run)
 *   - `@` fuzzy file mentions via fast-glob (Up/Down, Tab/Enter insert)
 *   - prompt history (Up/Down when no palette is open)
 *   - a "feedback" mode used when rejecting a tool call with optional notes
 *
 * App.js owns the single global `useInput`; PromptBox exposes an imperative
 * `handleKey(input, key)` through its ref so key routing stays deterministic.
 */
import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import fg from "fast-glob";
import { html, PALETTE, GLYPH, hairline, clip } from "./html.js";
import { HARD_IGNORES } from "../core/tools.js";

export const SLASH_COMMANDS = [
  { name: "config", args: "", description: "Provider, API key, model, mode and your name", needsArg: false },
  { name: "help", args: "", description: "Show commands and keyboard shortcuts", needsArg: false },
  { name: "model", args: "[name]", description: "Show or switch the model (name or provider/name)", needsArg: true },
  { name: "mode", args: "[ask|auto|plan]", description: "Show or switch the permission mode", needsArg: true },
  { name: "mood", args: "[style]", description: "Show or switch the agent's communication style", needsArg: true },
  { name: "undo", args: "", description: "Restore files changed in the last turn", needsArg: false },
  { name: "diff", args: "", description: "Show every file change made in this session", needsArg: false },
  { name: "compact", args: "", description: "Summarize older turns and prune verbose tool output", needsArg: false },
  { name: "init", args: "", description: "Create GHOST.md with a project guide", needsArg: false },
  { name: "resume", args: "", description: "Switch to a previous session", needsArg: false },
  { name: "branch", args: "", description: "Fork the conversation from an earlier turn", needsArg: false },
  { name: "cost", args: "", description: "Show token usage and cost for this session", needsArg: false },
  { name: "clear", args: "", description: "Start a fresh session and clear the scrollback", needsArg: false },
];

const SLASH_WINDOW = 8;
const MENTION_LIMIT = 8;
const FILE_CACHE_TTL_MS = 4000;
const MENTION_RE = /(^|\s)@([^\s@]*)$/;

/* -------------------------------------------------------------------------- */
/* Fuzzy matching                                                             */
/* -------------------------------------------------------------------------- */

function subsequenceGap(needle, haystack) {
  let ni = 0;
  let gaps = 0;
  let lastMatch = -1;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      if (lastMatch >= 0) gaps += hi - lastMatch - 1;
      lastMatch = hi;
      ni += 1;
    }
  }
  return ni === needle.length ? gaps : Infinity;
}

/** Filter slash commands for a palette query (name without the leading `/`). */
export function filterCommands(query) {
  const q = String(query ?? "").toLowerCase();
  const scored = [];
  SLASH_COMMANDS.forEach((cmd, order) => {
    let score;
    if (q === "") score = 0;
    else if (cmd.name === q) score = -1; // an exact match always wins (e.g. "/mode" over "/model")
    else if (cmd.name.startsWith(q)) score = 0;
    else if (cmd.name.includes(q)) score = 1;
    else score = subsequenceGap(q, cmd.name) + 2;
    if (Number.isFinite(score)) scored.push({ cmd, score, order });
  });
  scored.sort((a, b) => a.score - b.score || a.order - b.order);
  return scored.map((entry) => entry.cmd);
}

/**
 * What Enter on the slash palette should do for the highlighted command:
 * "complete" inserts `/<name> ` so an argument can be typed (for commands
 * like `/mode` or `/model`), but an exactly typed command always runs as-is
 * — `/mode` + Enter shows the current mode instead of only adding a space.
 */
export function resolveSlashEnter(value, cmd) {
  if (!cmd) return "submit";
  const exact = String(value ?? "").trim().toLowerCase() === `/${cmd.name}`;
  return cmd.needsArg && !exact ? "complete" : "submit";
}

/** Score a path against an `@` mention query. Lower is better; Infinity = no match. */
export function scoreMention(file, query) {
  const q = String(query ?? "").toLowerCase();
  const lower = file.toLowerCase();
  if (q === "") return 0;
  const slash = lower.lastIndexOf("/");
  const base = lower.slice(slash + 1);
  const dir = lower.slice(0, slash + 1);
  if (base.startsWith(q)) return 0;
  if (lower.startsWith(q)) return 1;
  const baseIdx = base.indexOf(q);
  if (baseIdx >= 0) return 2 + baseIdx * 0.01;
  const fullIdx = lower.indexOf(q);
  if (fullIdx >= 0) return 3 + Math.min(fullIdx * 0.01, 1);
  const baseGap = subsequenceGap(q, base);
  if (Number.isFinite(baseGap)) return 4 + baseGap * 0.01;
  const dirGap = subsequenceGap(q, dir + base);
  if (Number.isFinite(dirGap)) return 6 + dirGap * 0.01;
  return Infinity;
}

/** Rank file paths for a mention query, best matches first. */
export function rankMentions(files, query, limit = MENTION_LIMIT) {
  const q = String(query ?? "").toLowerCase();
  const ranked = [];
  for (const file of files ?? []) {
    const score = scoreMention(file, q);
    if (!Number.isFinite(score)) continue;
    const depth = file.split("/").length;
    const lengthPenalty = q === "" ? depth * 2 + file.length * 0.001 : file.length * 0.0005;
    ranked.push({ file, score: score + lengthPenalty });
  }
  ranked.sort((a, b) => a.score - b.score || a.file.localeCompare(b.file));
  return ranked.slice(0, limit).map((entry) => entry.file);
}

/* -------------------------------------------------------------------------- */
/* File index for @-mentions (cached per workspace)                           */
/* -------------------------------------------------------------------------- */

const fileCache = new Map();

async function loadWorkspaceFiles(cwd, { force = false } = {}) {
  const entry = fileCache.get(cwd);
  if (entry?.pending && !force) return entry.pending;
  if (entry && !force && Date.now() - entry.at < FILE_CACHE_TTL_MS) return entry.files;

  const pending = (async () => {
    let files = entry?.files ?? [];
    try {
      const found = await fg("**/*", {
        cwd,
        onlyFiles: true,
        dot: false,
        absolute: false,
        followSymbolicLinks: false,
        suppressErrors: true,
        ignore: HARD_IGNORES,
      });
      files = found.sort((a, b) => a.localeCompare(b));
    } catch {
      // Keep the previous list when a scan fails (e.g. permissions).
    }
    fileCache.set(cwd, { at: Date.now(), files, pending: null });
    return files;
  })();

  fileCache.set(cwd, { at: entry?.at ?? 0, files: entry?.files ?? [], pending });
  return pending;
}

/** Drop cached file indexes (exposed for tests). */
export function clearMentionCache() {
  fileCache.clear();
}

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

function sanitizeInput(input) {
  return String(input ?? "")
    .replace(/\r\n?/g, " ")
    .replace(/\n/g, " ")
    .replace(/\t/g, "  ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "");
}

export const PromptBox = forwardRef(function PromptBox({ onSubmit, onFeedbackSubmit, onFeedbackCancel, cwd, busy = false, hint = null, width = 80 }, ref) {
  const [value, setValueState] = useState("");
  const [cursor, setCursorState] = useState(0);
  const [selIndex, setSelIndex] = useState(0);
  const [dismissed, setDismissed] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [files, setFiles] = useState(() => fileCache.get(cwd)?.files ?? []);
  const [filesLoading, setFilesLoading] = useState(false);

  const historyRef = useRef([]);
  const historyIndexRef = useRef(-1);
  const draftRef = useRef("");
  const feedbackDraftRef = useRef(null);

  const setValue = (next) => {
    setValueState(next);
    setCursorState((current) => Math.min(current, next.length));
  };
  const setCursor = (next) => setCursorState(next);

  /* ----------------------------- derived popups --------------------------- */

  const beforeCursor = value.slice(0, cursor);
  const mentionMatch = MENTION_RE.exec(beforeCursor);
  const slashCandidateList = value.startsWith("/") && !/\s/.test(value) ? filterCommands(value.slice(1)) : [];
  const mentionQuery = mentionMatch ? mentionMatch[2] : "";
  const mentionAt = mentionMatch ? mentionMatch.index + mentionMatch[1].length : -1;
  const mentionActive = Boolean(mentionMatch) && mentionAt >= 0;
  const mentionCandidateList = useMemo(() => (mentionActive ? rankMentions(files, mentionQuery) : []), [files, mentionQuery, mentionActive]);

  const hidden = Boolean(dismissed) && dismissed.value === value && dismissed.cursor === cursor;
  const slashOpen = slashCandidateList.length > 0 && !hidden;
  const mentionOpen = !slashOpen && Boolean(mentionMatch) && !hidden;

  const slashIdx = slashCandidateList.length > 0 ? Math.min(Math.max(selIndex, 0), slashCandidateList.length - 1) : 0;
  const mentionIdx = mentionCandidateList.length > 0 ? Math.min(Math.max(selIndex, 0), mentionCandidateList.length - 1) : 0;

  /* --------------------------- async file loading ------------------------- */

  useEffect(() => {
    if (!mentionOpen) return undefined;
    let alive = true;
    const cached = fileCache.get(cwd);
    if (cached?.files?.length) setFiles(cached.files);
    const stale = !cached || !cached.files || Date.now() - cached.at > FILE_CACHE_TTL_MS;
    setFilesLoading(stale && !cached?.files?.length);
    loadWorkspaceFiles(cwd)
      .then((list) => {
        if (!alive) return;
        setFiles(list);
        setFilesLoading(false);
      })
      .catch(() => {
        if (alive) setFilesLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionOpen, cwd]);

  /* ------------------------------ operations ------------------------------ */

  const resetPopupState = () => {
    setSelIndex(0);
    setDismissed(null);
  };

  const replaceValue = (next, nextCursor) => {
    setValueState(next);
    setCursorState(Math.max(0, Math.min(nextCursor, next.length)));
    resetPopupState();
  };

  const submit = (raw) => {
    const text = String(raw ?? "").trim();
    if (!text) return false;
    const history = historyRef.current;
    if (history[history.length - 1] !== text) history.push(text);
    if (history.length > 200) history.shift();
    historyIndexRef.current = -1;
    draftRef.current = "";
    replaceValue("", 0);
    if (typeof onSubmit === "function") onSubmit(text);
    return true;
  };

  const completeSlash = (cmd) => {
    const next = `/${cmd.name} `;
    replaceValue(next, next.length);
  };

  const completeMention = (file) => {
    if (!mentionMatch || mentionAt < 0) return;
    const inserted = `@${file} `;
    const next = value.slice(0, mentionAt) + inserted + value.slice(cursor);
    replaceValue(next, mentionAt + inserted.length);
  };

  /* ---------------------------- imperative API ---------------------------- */

  useImperativeHandle(ref, () => ({
    handleKey(input, key = {}) {
      /* Escape: feedback cancel → dismiss popup → let App handle it. */
      if (key.escape) {
        if (feedback) {
          if (typeof onFeedbackCancel === "function") onFeedbackCancel();
          return true;
        }
        if (slashCandidateList.length > 0 || mentionMatch) {
          setDismissed({ value, cursor });
          return true;
        }
        return false;
      }

      /* Enter */
      if (key.return) {
        if (feedback) {
          const note = value.trim();
          if (typeof onFeedbackSubmit === "function") onFeedbackSubmit(note);
          return true;
        }
        if (slashOpen) {
          const cmd = slashCandidateList[slashIdx];
          if (resolveSlashEnter(value, cmd) === "complete") {
            completeSlash(cmd);
          } else {
            submit(`/${cmd.name}`);
          }
          return true;
        }
        if (mentionOpen && mentionCandidateList.length > 0) {
          completeMention(mentionCandidateList[mentionIdx]);
          return true;
        }
        submit(value);
        return true;
      }

      /* Tab: complete the highlighted popup item. */
      if (key.tab) {
        if (slashOpen) completeSlash(slashCandidateList[slashIdx]);
        else if (mentionOpen && mentionCandidateList.length > 0) completeMention(mentionCandidateList[mentionIdx]);
        return true;
      }

      /* Up / Down: popup navigation, otherwise prompt history. */
      if (key.upArrow) {
        if (slashOpen) {
          setSelIndex((slashIdx - 1 + slashCandidateList.length) % slashCandidateList.length);
          return true;
        }
        if (mentionOpen && mentionCandidateList.length > 0) {
          setSelIndex((mentionIdx - 1 + mentionCandidateList.length) % mentionCandidateList.length);
          return true;
        }
        if (feedback) return true;
        const history = historyRef.current;
        if (history.length === 0) return true;
        if (historyIndexRef.current === -1) {
          draftRef.current = value;
          historyIndexRef.current = history.length - 1;
        } else {
          historyIndexRef.current = Math.max(0, historyIndexRef.current - 1);
        }
        const recalled = history[historyIndexRef.current];
        setValueState(recalled);
        setCursorState(recalled.length);
        setSelIndex(0);
        setDismissed(null);
        return true;
      }

      if (key.downArrow) {
        if (slashOpen) {
          setSelIndex((slashIdx + 1) % slashCandidateList.length);
          return true;
        }
        if (mentionOpen && mentionCandidateList.length > 0) {
          setSelIndex((mentionIdx + 1) % mentionCandidateList.length);
          return true;
        }
        if (feedback) return true;
        if (historyIndexRef.current === -1) return true;
        if (historyIndexRef.current >= historyRef.current.length - 1) {
          historyIndexRef.current = -1;
          const draft = draftRef.current;
          setValueState(draft);
          setCursorState(draft.length);
        } else {
          historyIndexRef.current += 1;
          const recalled = historyRef.current[historyIndexRef.current];
          setValueState(recalled);
          setCursorState(recalled.length);
        }
        setSelIndex(0);
        setDismissed(null);
        return true;
      }

      /* Cursor movement */
      if (key.leftArrow) {
        setCursorState((current) => Math.max(0, current - 1));
        return true;
      }
      if (key.rightArrow) {
        setCursorState((current) => Math.min(value.length, current + 1));
        return true;
      }
      if (key.home) {
        setCursorState(0);
        return true;
      }
      if (key.end) {
        setCursorState(value.length);
        return true;
      }

      /* Readline-style Ctrl bindings. */
      if (key.ctrl) {
        const ch = String(input ?? "").toLowerCase();
        if (ch === "a") {
          setCursorState(0);
        } else if (ch === "e") {
          setCursorState(value.length);
        } else if (ch === "u") {
          replaceValue(value.slice(cursor), 0);
        } else if (ch === "k") {
          replaceValue(value.slice(0, cursor), cursor);
        } else if (ch === "w") {
          const before = value.slice(0, cursor);
          const trimmed = before.replace(/\s*\S+\s*$/, "");
          const removed = before.length - trimmed.length;
          replaceValue(trimmed + value.slice(cursor), Math.max(0, cursor - removed));
        }
        return true;
      }

      /* Forward delete */
      if (key.delete) {
        if (cursor < value.length) {
          setValueState(value.slice(0, cursor) + value.slice(cursor + 1));
          resetPopupState();
        }
        return true;
      }

      /* Backspace */
      if (key.backspace) {
        if (cursor > 0) {
          setValueState(value.slice(0, cursor - 1) + value.slice(cursor));
          setCursorState(cursor - 1);
          resetPopupState();
        }
        return true;
      }

      if (key.meta) return true;

      /* Printable characters or pasted chunks. */
      if (input) {
        const clean = sanitizeInput(input);
        if (!clean) return true;
        const next = value.slice(0, cursor) + clean + value.slice(cursor);
        setValueState(next);
        setCursorState(cursor + clean.length);
        resetPopupState();
        return true;
      }

      return false;
    },

    clear() {
      replaceValue("", 0);
    },

    getValue() {
      return value;
    },

    setValue(next) {
      const text = String(next ?? "");
      replaceValue(text, text.length);
    },

    isPopupOpen() {
      return slashOpen || (mentionOpen && mentionCandidateList.length > 0);
    },

    isFeedbackMode() {
      return Boolean(feedback);
    },

    enterFeedback({ id, label }) {
      feedbackDraftRef.current = { value, cursor };
      setFeedback({ id, label });
      setValueState("");
      setCursorState(0);
      resetPopupState();
    },

    exitFeedback({ restore = true } = {}) {
      const draft = feedbackDraftRef.current;
      feedbackDraftRef.current = null;
      setFeedback(null);
      if (restore && draft) {
        setValueState(draft.value);
        setCursorState(Math.min(draft.cursor, draft.value.length));
      }
    },
  }));

  /* -------------------------------- render -------------------------------- */

  const W = Math.max(30, Math.floor(width));
  const rule = hairline(W);

  // Horizontal scroll window so the cursor always stays visible.
  const available = Math.max(8, W - 3);
  const viewStart = cursor >= available ? cursor - available + 1 : 0;
  const before = value.slice(viewStart, cursor);
  const atCursor = cursor < value.length ? value[cursor] : null;
  const after = cursor < value.length ? value.slice(cursor + 1, viewStart + available) : "";
  const droppedLeft = viewStart > 0;
  const droppedRight = viewStart + available < value.length;

  const isShell = !feedback && value.startsWith("!");
  const prefix = isShell ? GLYPH.shell : GLYPH.prompt;
  const prefixColor = feedback ? PALETTE.yellow : isShell ? PALETTE.amber : PALETTE.accent;
  const textColor = feedback ? PALETTE.yellow : PALETTE.text;

  const placeholder = feedback
    ? "Optional feedback — Enter rejects, Esc cancels"
    : busy
      ? "Steer the running agent… (Esc to interrupt)"
      : "Ask Ghost Code to build something…  / commands · @ files · ! shell";

  // Slash palette window (scrolls around the selection).
  const slashWindowStart = Math.max(0, Math.min(slashIdx - 3, slashCandidateList.length - SLASH_WINDOW));
  const slashVisible = slashCandidateList.slice(slashWindowStart, slashWindowStart + SLASH_WINDOW);

  const hintLine = hint ? html`<${Text} color=${PALETTE.yellow} wrap="truncate-end">  ${hint}</${Text}>` : null;

  const slashPopup = slashOpen
    ? html`
        ${slashVisible.map((cmd, i) => {
          const index = slashWindowStart + i;
          const selected = index === slashIdx;
          const label = `/${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}`.padEnd(24);
          return html`
            <${Text} key=${cmd.name} wrap="truncate-end"><${Text} color=${selected ? PALETTE.accent : PALETTE.dim}>${selected ? ` ${GLYPH.select} ` : "   "}</${Text}><${Text} color=${selected ? PALETTE.bright : PALETTE.text} bold=${selected}>${label}</${Text}><${Text} color=${selected ? PALETTE.muted : PALETTE.dim}>${clip(cmd.description, Math.max(8, W - 30))}</${Text}></${Text}>
          `;
        })}
      `
    : null;

  const mentionPopup = mentionOpen
    ? filesLoading && mentionCandidateList.length === 0
      ? html`<${Text} color=${PALETTE.dim}>   Searching files…</${Text}>`
      : mentionCandidateList.length === 0
        ? html`<${Text} color=${PALETTE.dim}>   No matching files for @${clip(mentionQuery, Math.max(4, W - 28))}</${Text}>`
        : html`
            ${mentionCandidateList.map((file, i) => {
              const selected = i === mentionIdx;
              const slash = file.lastIndexOf("/");
              const dir = slash >= 0 ? file.slice(0, slash + 1) : "";
              const base = slash >= 0 ? file.slice(slash + 1) : file;
              return html`
                <${Text} key=${file} wrap="truncate-end"><${Text} color=${selected ? PALETTE.accent : PALETTE.dim}>${selected ? ` ${GLYPH.select} ` : "   "}</${Text}><${Text} color=${PALETTE.dim}>${dir}</${Text}><${Text} color=${selected ? PALETTE.bright : PALETTE.text} bold=${selected}>${base}</${Text}></${Text}>
              `;
            })}
          `
    : null;

  return html`
    <${Box} flexDirection="column">
      <${Text} color=${PALETTE.subtle}>${rule}</${Text}>
      <${Text} wrap="truncate-end"><${Text} color=${prefixColor} bold>${prefix} </${Text}>${value.length === 0
        ? html`<${React.Fragment}><${Text} inverse color=${prefixColor}> </${Text}><${Text} color=${PALETTE.dim} italic> ${clip(placeholder, Math.max(8, W - 6))}</${Text}></${React.Fragment}>`
        : html`<${React.Fragment}>${droppedLeft ? html`<${Text} color=${PALETTE.dim}>…</${Text}>` : null}<${Text} color=${textColor}>${before}</${Text}>${atCursor !== null
            ? html`<${Text} inverse color=${textColor}>${atCursor}</${Text}>`
            : html`<${Text} inverse color=${PALETTE.accent}> </${Text}>`}<${Text} color=${textColor}>${after}</${Text}>${droppedRight ? html`<${Text} color=${PALETTE.dim}>…</${Text}>` : null}</${React.Fragment}>`}</${Text}>
      ${feedback ? html`<${Text} color=${PALETTE.yellow} wrap="truncate-end">  ${clip(`Rejecting ${feedback.label || feedback.id}`, Math.max(10, W - 46))}<${Text} color=${PALETTE.dim}> · optional feedback · Enter to reject · Esc to cancel</${Text}></${Text}>` : null}
      ${hintLine}
      ${slashPopup}
      ${mentionPopup}
      <${Text} color=${PALETTE.subtle}>${rule}</${Text}>
    </${Box}>
  `;
});

export default PromptBox;
