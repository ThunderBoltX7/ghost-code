/**
 * App.js — root Ink component for Ghost Code.
 *
 * Layout (top → bottom):
 *   <Static>   immutable scrollback: header, user prompts, thinking traces,
 *              assistant markdown, completed tool cards, notices, shell output
 *   dynamic    only what is live: streaming thinking/text, running tool cards
 *              with inline permission bars, `!` shell output, spinner, pickers
 *   PromptBox  hairline-framed input dock with `/` palette and `@` mentions
 *   StatusBar  product · mode … git:(branch*) · model · context usage
 *
 * A single `useInput` here routes every key:
 *   picker → feedback mode → permission keys → global keys → PromptBox
 */
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout, useWindowSize } from "ink";
import fs from "node:fs/promises";
import path from "node:path";
import { html, PALETTE, GLYPH, MODE_META, spinnerFrame, formatTokens, formatCount, formatSeconds, clip } from "./html.js";
import { ThinkingBlock } from "./ThinkingBlock.js";
import { MessageBlock, UserMessage, Notice, ShellBlock, Markdown } from "./MessageBlock.js";
import { ToolCard, DiffView } from "./ToolCard.js";
import { PromptBox } from "./PromptBox.js";
import { StatusBar } from "./StatusBar.js";
import { runShell } from "../core/tools.js";
import { getGitInfo } from "../core/project.js";
import { collectMentions } from "../core/runtime.js";
import { previewText } from "../core/session.js";
import { saveConfig } from "../core/config.js";
import { DEFAULT_MOOD, MOOD_META, MOOD_ORDER, moodId } from "../core/mood.js";
import { Setup } from "./Setup.js";

const ACTIVITY_INTERVAL_MS = 120;
const DELTA_FLUSH_MS = 50;
const SHELL_PASSTHROUGH_TIMEOUT_MS = 120_000;
const MAX_PICKER_ROWS = 8;

const HELP_TEXT = [
  "Commands",
  "  /help                 Show this help",
  "  /config               Provider, API key, model, mode, mood and your name",
  "  /model [name]         Show or switch the active model (name or provider/name)",
  "  /mode [ask|auto|plan] Show or switch the permission mode",
  "  /mood [style]         Show or change how the agent talks (friendly, senior, balanced, custom)",
  "  /undo                 Restore files changed in the last turn (checkpoint)",
  "  /diff                 Show every file change made in this session",
  "  /compact              Summarize older turns and prune verbose tool output",
  "  /init                 Create GHOST.md with a project guide",
  "  /resume               Switch to a previous session",
  "  /branch               Fork the conversation from an earlier turn",
  "  /cost                 Show token usage and cost for this session",
  "  /clear                Start a fresh session and clear the scrollback",
  "",
  "Keys",
  "  Enter                 Send · while the agent runs, steers it mid-turn",
  "  Shift+Tab             Cycle mode: Ask → Auto-Accept → Plan",
  "  Esc                   Interrupt the run / abort a command / close a popup",
  "  Ctrl+O                Expand or collapse thinking, diffs and long outputs",
  "  Ctrl+L                Redraw the screen",
  "  Ctrl+C                Twice to quit (first press interrupts a running task)",
  "",
  "Input",
  "  !command              Run a shell command now; output is added to context",
  "  @path                 Mention a file or folder; contents attach on submit",
  "  /                     Open the slash-command palette",
].join("\n");

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function relativeTime(iso) {
  if (!iso) return "unknown";
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "unknown";
  const diff = Math.max(0, Date.now() - time);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(time).toLocaleDateString();
}

function wrapIdList(ids, width) {
  const lines = [];
  let current = "";
  for (const id of ids) {
    const piece = current ? ` · ${id}` : id;
    if (current && current.length + piece.length > width) {
      lines.push(`  ${current}`);
      current = id;
    } else {
      current += piece;
    }
  }
  if (current) lines.push(`  ${current}`);
  return lines;
}

/**
 * Notice to show after an assistant reply when the reply itself leaves the
 * user wondering what happened: it was cut off by the output token limit, or
 * the model returned nothing visible at all. Returns `{ tone, text }` or null.
 * Error and aborted replies are handled by the caller.
 */
export function assistantOutcomeNotice(event, model) {
  if (!event) return null;
  if (event.stopReason === "error" || event.stopReason === "aborted" || event.errorMessage) return null;
  const limit = model?.maxTokens ? ` (${formatTokens(model.maxTokens)} tokens)` : "";
  if (event.truncated) {
    return {
      tone: "warn",
      text: event.empty
        ? `The model hit its output limit${limit} before writing an answer. Try a narrower request, or split the work into smaller steps.`
        : `Response cut off at the model's output limit${limit}. Type "continue" or ask for a smaller piece — or switch models with /model.`,
    };
  }
  if (event.empty) {
    return { tone: "warn", text: "The model returned an empty response. Try again, or switch models with /model." };
  }
  return null;
}

function findLastIndex(list, predicate) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (predicate(list[i], i)) return i;
  }
  return -1;
}

function partialOutput(partialResult) {
  if (!partialResult) return "";
  if (typeof partialResult.details?.output === "string") return partialResult.details.output;
  if (Array.isArray(partialResult.content)) return partialResult.content.map((part) => part?.text ?? "").join("");
  return "";
}

/* -------------------------------------------------------------------------- */
/* GHOST.md generator for /init                                               */
/* -------------------------------------------------------------------------- */

const SCRIPT_HINTS = {
  test: "run the test suite",
  build: "build for production",
  lint: "lint the code",
  dev: "start the dev server",
  start: "start the app",
  typecheck: "type-check the project",
  "type-check": "type-check the project",
};

async function buildGhostGuide(cwd) {
  const read = async (name) => {
    try {
      return await fs.readFile(path.join(cwd, name), "utf8");
    } catch {
      return null;
    }
  };
  let pkg = null;
  const pkgRaw = await read("package.json");
  if (pkgRaw) {
    try {
      pkg = JSON.parse(pkgRaw);
    } catch {
      pkg = null;
    }
  }
  let entries = [];
  try {
    entries = await fs.readdir(cwd, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const ignored = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", ".cache", ".turbo"]);
  const dirs = entries
    .filter((entry) => entry.isDirectory() && !ignored.has(entry.name))
    .map((entry) => `${entry.name}/`)
    .sort();
  const files = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".env"))
    .map((entry) => entry.name)
    .sort();

  const lines = [];
  lines.push("# GHOST.md — Project Guide", "");
  lines.push("<!-- Loaded automatically into Ghost Code's system prompt. Keep it short and specific. -->", "");
  if (pkg?.name || pkg?.description) {
    lines.push(`**${pkg.name ?? path.basename(cwd)}**${pkg.description ? ` — ${pkg.description}` : ""}`, "");
  } else {
    lines.push(`**${path.basename(cwd)}**`, "");
  }
  lines.push("## Commands", "");
  const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? Object.entries(pkg.scripts) : [];
  if (scripts.length > 0) {
    for (const [name, command] of scripts) {
      const invoke = name === "test" ? "npm test" : name === "start" ? "npm start" : `npm run ${name}`;
      const hint = SCRIPT_HINTS[name] ? ` — ${SCRIPT_HINTS[name]}` : "";
      lines.push(`- \`${invoke}\`${hint} (\`${previewText(command, 60)}\`)`);
    }
  } else {
    lines.push("- <!-- Document install / build / test / lint commands here. -->");
  }
  lines.push("", "## Layout", "");
  if (dirs.length > 0) lines.push(`- Directories: ${dirs.slice(0, 24).map((d) => `\`${d}\``).join(", ")}`);
  if (files.length > 0) lines.push(`- Root files: ${files.slice(0, 24).map((f) => `\`${f}\``).join(", ")}`);
  if (dirs.length === 0 && files.length === 0) lines.push("- <!-- Describe the folder structure here. -->");
  lines.push("", "## Conventions", "");
  lines.push("- Follow the existing style and patterns in nearby files.");
  lines.push("- Prefer small, focused changes and run the relevant checks before finishing.");
  lines.push("- <!-- Add project-specific rules, architecture notes and pitfalls here. -->");
  lines.push("");
  return lines.join("\n");
}

/* -------------------------------------------------------------------------- */
/* Session replay → scrollback items                                          */
/* -------------------------------------------------------------------------- */

/**
 * Convert persisted session entries into static history items for the UI.
 * Honors the most recent compaction (older turns collapse into one summary
 * marker) and pairs tool calls with their results. Ids are assigned later.
 */
export function replayEntriesToItems(entries) {
  const items = [];
  if (!Array.isArray(entries) || entries.length === 0) return items;

  let start = 1;
  let lastCompaction = null;
  for (let i = entries.length - 1; i >= 1; i -= 1) {
    if (entries[i].type === "compaction") {
      start = i + 1;
      lastCompaction = entries[i];
      break;
    }
  }

  if (lastCompaction) {
    items.push({
      type: "compaction",
      olderMessages: lastCompaction.olderMessages ?? 0,
      summary: lastCompaction.summary ?? "",
      auto: Boolean(lastCompaction.auto),
    });
  }

  const windowEntries = entries.slice(start);
  const resultsByCall = new Map();
  for (const entry of windowEntries) {
    if (entry.type === "tool_result" && entry.toolCallId) resultsByCall.set(entry.toolCallId, entry);
  }
  const emittedResults = new Set();

  for (const entry of windowEntries) {
    if (entry.type === "user") {
      if (!String(entry.text ?? "").trim()) continue;
      items.push({ type: "user", text: entry.text, attachments: entry.attachments ?? [], steer: Boolean(entry.steer) });
    } else if (entry.type === "shell") {
      items.push({
        type: "shell",
        command: entry.command ?? "",
        output: entry.output ?? "",
        exitCode: entry.exitCode ?? 0,
        durationMs: entry.durationMs ?? 0,
      });
    } else if (entry.type === "assistant") {
      for (const block of entry.content ?? []) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" && String(block.thinking ?? "").trim()) {
          items.push({ type: "thinking", text: block.thinking, durationMs: 0 });
        } else if (block.type === "text" && String(block.text ?? "").trim()) {
          items.push({ type: "text", text: block.text });
        } else if (block.type === "toolCall") {
          const result = resultsByCall.get(block.id);
          if (!result || emittedResults.has(block.id)) continue;
          emittedResults.add(block.id);
          const isError = Boolean(result.isError);
          items.push({
            type: "tool",
            toolCallId: block.id,
            toolName: block.name,
            args: block.arguments ?? {},
            status: isError ? "error" : "done",
            result: { content: result.content ?? [], details: result.details ?? {}, isError },
            isError,
            durationMs: result.durationMs ?? 0,
          });
        }
      }
    }
  }
  return items;
}

/* -------------------------------------------------------------------------- */
/* Reducer                                                                    */
/* -------------------------------------------------------------------------- */

export function createUiState({ runtime, cwd }) {
  let seq = 0;
  const nextId = () => `i${++seq}`;
  const items = [{ id: nextId(), type: "header", cwd, model: runtime.model?.id ?? "?" }];
  const entries = runtime.session?.entries ?? [];
  for (const item of replayEntriesToItems(entries)) items.push({ ...item, id: nextId() });
  if (entries.length > 1) {
    const turns = runtime.session.userTurns().length;
    items.push({
      id: nextId(),
      type: "notice",
      tone: "dim",
      text: `Resumed session ${runtime.session.sessionId} · ${turns} turn${turns === 1 ? "" : "s"} in history.`,
    });
  }
  return { items, active: [], activeShell: null, seq, epoch: 0, expanded: false };
}

function pushItem(state, item) {
  const seq = state.seq + 1;
  return { ...state, seq, items: [...state.items, { ...item, id: item.id ?? `i${seq}` }] };
}

export function uiReducer(state, action) {
  const at = action.at ?? Date.now();
  switch (action.type) {
    case "push":
      return pushItem(state, action.item);

    case "thinking_start": {
      const seq = state.seq + 1;
      return {
        ...state,
        seq,
        active: [...state.active, { id: `a${seq}`, type: "thinking", text: "", startedAt: at, done: false }],
      };
    }

    case "thinking_delta": {
      const index = findLastIndex(state.active, (block) => block.type === "thinking" && !block.done);
      if (index < 0) return state;
      const active = state.active.slice();
      active[index] = { ...active[index], text: active[index].text + (action.delta ?? "") };
      return { ...state, active };
    }

    case "thinking_end": {
      const index = findLastIndex(state.active, (block) => block.type === "thinking" && !block.done);
      if (index < 0) return state;
      const block = state.active[index];
      const came = typeof action.content === "string" && action.content.length >= block.text.length ? action.content : block.text;
      const active = state.active.filter((_, i) => i !== index);
      if (!came.trim()) return { ...state, active };
      const durationMs = action.durationMs ?? Math.max(0, at - block.startedAt);
      return pushItem({ ...state, active }, { id: block.id, type: "thinking", text: came, durationMs });
    }

    case "text_start": {
      const seq = state.seq + 1;
      return {
        ...state,
        seq,
        active: [...state.active, { id: `a${seq}`, type: "text", text: "", startedAt: at, done: false }],
      };
    }

    case "text_delta": {
      let active = state.active;
      let seq = state.seq;
      let index = findLastIndex(active, (block) => block.type === "text" && !block.done);
      if (index < 0) {
        seq += 1;
        active = [...active, { id: `a${seq}`, type: "text", text: "", startedAt: at, done: false }];
        index = active.length - 1;
      }
      const next = active.slice();
      next[index] = { ...active[index], text: active[index].text + (action.delta ?? "") };
      return { ...state, seq, active: next };
    }

    case "text_end": {
      const index = findLastIndex(state.active, (block) => block.type === "text" && !block.done);
      if (index < 0) {
        const text = action.content ?? "";
        if (!String(text).trim()) return state;
        return pushItem(state, { type: "text", text });
      }
      const block = state.active[index];
      const came = typeof action.content === "string" && action.content.length >= block.text.length ? action.content : block.text;
      const active = state.active.filter((_, i) => i !== index);
      if (!came.trim()) return { ...state, active };
      return pushItem({ ...state, active }, { id: block.id, type: "text", text: came });
    }

    case "tool_start": {
      if (state.active.some((block) => block.type === "tool" && block.toolCallId === action.toolCallId)) return state;
      const block = {
        id: action.toolCallId,
        type: "tool",
        toolCallId: action.toolCallId,
        toolName: action.toolName,
        args: action.args ?? {},
        status: "running",
        startedAt: at,
        output: "",
        result: null,
        permission: null,
      };
      return { ...state, active: [...state.active, block] };
    }

    case "tool_update": {
      let changed = false;
      const active = state.active.map((block) => {
        if (block.type !== "tool" || block.toolCallId !== action.toolCallId) return block;
        changed = true;
        return { ...block, output: action.output ?? block.output };
      });
      return changed ? { ...state, active } : state;
    }

    case "permission_request": {
      const request = action.request;
      if (!request) return state;
      const active = state.active.map((block) =>
        block.type === "tool" && (block.toolCallId === request.id || block.toolCallId === request.toolCallId)
          ? { ...block, permission: request }
          : block,
      );
      return { ...state, active };
    }

    case "permission_resolved": {
      const active = state.active.map((block) =>
        block.type === "tool" && (block.toolCallId === action.toolCallId || block.toolCallId === action.requestId)
          ? { ...block, permission: block.permission ? { ...block.permission, resolved: action.action ?? "once" } : null }
          : block,
      );
      return { ...state, active };
    }

    case "tool_end": {
      const index = state.active.findIndex((block) => block.type === "tool" && block.toolCallId === action.toolCallId);
      const isError = Boolean(action.isError);
      const result = action.result ?? { content: [], details: {}, isError };
      if (index < 0) {
        return pushItem(state, {
          type: "tool",
          toolCallId: action.toolCallId,
          toolName: action.toolName,
          args: action.args ?? {},
          status: isError ? "error" : "done",
          result,
          isError,
          durationMs: action.durationMs ?? 0,
        });
      }
      const block = state.active[index];
      const active = state.active.filter((_, i) => i !== index);
      return pushItem({ ...state, active }, {
        id: block.id,
        type: "tool",
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        args: block.args,
        status: isError ? "error" : "done",
        result,
        isError,
        durationMs: action.durationMs ?? Math.max(0, at - block.startedAt),
      });
    }

    case "finalize_live": {
      const keep = [];
      let next = state;
      for (const block of state.active) {
        if (block.type === "thinking") {
          if (block.text.trim()) {
            next = pushItem(next, { id: block.id, type: "thinking", text: block.text, durationMs: Math.max(0, at - block.startedAt) });
          }
        } else if (block.type === "text") {
          if (block.text.trim()) next = pushItem(next, { id: block.id, type: "text", text: block.text });
        } else {
          keep.push(block);
        }
      }
      return { ...next, active: keep };
    }

    case "drop_permission": {
      const active = state.active.map((block) => (block.type === "tool" && block.permission ? { ...block, permission: null } : block));
      return { ...state, active };
    }

    case "toggle_expand":
      return { ...state, expanded: !state.expanded, epoch: state.epoch + 1 };

    case "set_expanded":
      return { ...state, expanded: Boolean(action.value), epoch: state.epoch + 1 };

    case "replace_history": {
      const items = (action.items ?? []).map((item, index) => ({ ...item, id: item.id ?? `r${state.epoch + 1}-${index}` }));
      return { ...state, items, seq: items.length, active: [], activeShell: null, epoch: state.epoch + 1 };
    }

    case "shell_start":
      return { ...state, activeShell: { id: action.id, command: action.command, output: "", startedAt: at } };

    case "shell_update":
      return state.activeShell && state.activeShell.id === action.id
        ? { ...state, activeShell: { ...state.activeShell, output: action.output ?? "" } }
        : state;

    case "shell_end": {
      const shell = state.activeShell;
      if (!shell || shell.id !== action.id) return state;
      const result = action.result ?? {};
      return pushItem({ ...state, activeShell: null }, {
        id: shell.id,
        type: "shell",
        command: shell.command,
        output: result.output ?? "",
        exitCode: result.exitCode ?? 0,
        durationMs: result.durationMs ?? Math.max(0, at - shell.startedAt),
        timedOut: Boolean(result.timedOut),
        aborted: Boolean(result.aborted),
      });
    }

    default:
      return state;
  }
}

/* -------------------------------------------------------------------------- */
/* Static (scrollback) components                                             */
/* -------------------------------------------------------------------------- */

function Header({ cwd, model, width }) {
  const W = Math.max(20, width);
  const modelText = model ? String(model) : "";
  const cwdBudget = Math.max(12, W - 15 - (modelText ? modelText.length + 3 : 0));
  return html`
    <${Box} flexDirection="column">
      <${Text} wrap="truncate-end"><${Text} color=${PALETTE.bright} bold>Ghost Code</${Text}><${Text} color=${PALETTE.subtle}> · </${Text}><${Text} color=${PALETTE.dim}>${clip(cwd, cwdBudget)}</${Text}>${modelText ? html`<${React.Fragment}><${Text} color=${PALETTE.subtle}> · </${Text}><${Text} color=${PALETTE.cyan}>${modelText}</${Text}></${React.Fragment}>` : null}</${Text}>
      <${Text} color=${PALETTE.dim} wrap="truncate-end">${clip("Shift+Tab mode · Ctrl+O expand · Esc interrupt · Ctrl+C twice to quit · / commands · @ files · ! shell", W)}</${Text}>
      <${Text}> </${Text}>
    </${Box}>
  `;
}

function CompactionItem({ item, expanded, width }) {
  const count = item.olderMessages ?? 0;
  const label = `Context compacted — ${count} older message${count === 1 ? "" : "s"} summarized${item.auto ? " automatically" : ""}`;
  return html`
    <${Box} flexDirection="column">
      <${Text} color=${PALETTE.dim} wrap="truncate-end">${expanded ? GLYPH.expand : GLYPH.collapse} <${Text} italic>${label}</${Text}></${Text}>
      ${expanded && item.summary ? html`<${Box} marginTop=${0}><${Markdown} text=${item.summary} width=${width} /></${Box}>` : null}
    </${Box}>
  `;
}

function DiffSummary({ item, expanded, width }) {
  const files = item.files ?? [];
  return html`
    <${Box} flexDirection="column">
      <${Text} wrap="truncate-end"><${Text} color=${PALETTE.accent} bold>${GLYPH.bullet} Session diff</${Text}><${Text} color=${PALETTE.dim}> · ${files.length} file${files.length === 1 ? "" : "s"} changed </${Text}><${Text} color=${PALETTE.diffAdd}>+${item.additions ?? 0}</${Text}><${Text} color=${PALETTE.dim}> </${Text}><${Text} color=${PALETTE.diffDel}>-${item.deletions ?? 0}</${Text}></${Text}>
      ${files.map((file, index) => html`
        <${Box} key=${index} flexDirection="column" marginTop=${1}>
          <${Text} wrap="truncate-end"><${Text} color=${PALETTE.cyan}>${file.path}</${Text}><${Text} color=${PALETTE.dim}> (${file.created ? "new" : file.deleted ? "deleted" : "modified"}) </${Text}><${Text} color=${PALETTE.diffAdd}>+${file.additions ?? 0}</${Text}><${Text} color=${PALETTE.dim}> </${Text}><${Text} color=${PALETTE.diffDel}>-${file.deletions ?? 0}</${Text}></${Text}>
          <${DiffView} patch=${file.patch} expanded=${expanded} maxLines=${expanded ? 600 : 10} width=${width} />
        </${Box}>
      `)}
    </${Box}>
  `;
}

const HistoryItem = React.memo(function HistoryItem({ item, expanded, width }) {
  switch (item.type) {
    case "header":
      return html`<${Header} cwd=${item.cwd} model=${item.model} width=${width} />`;
    case "user":
      return html`<${Box} marginTop=${1} flexDirection="column"><${UserMessage} text=${item.text} attachments=${item.attachments} steer=${item.steer} /></${Box}>`;
    case "thinking":
      return html`<${Box} marginTop=${1} flexDirection="column"><${ThinkingBlock} text=${item.text} durationMs=${item.durationMs ?? 0} expanded=${expanded} width=${width} /></${Box}>`;
    case "text":
      return html`<${Box} marginTop=${1} flexDirection="column"><${MessageBlock} text=${item.text} width=${width} /></${Box}>`;
    case "tool":
      return html`
        <${Box} marginTop=${1} flexDirection="column">
          <${ToolCard} toolCallId=${item.toolCallId} toolName=${item.toolName} args=${item.args} status=${item.status} result=${item.result} expanded=${expanded} width=${width} />
        </${Box}>
      `;
    case "notice":
      return html`<${Box} marginTop=${1} flexDirection="column"><${Notice} tone=${item.tone} text=${item.text} width=${width} /></${Box}>`;
    case "shell":
      return html`
        <${Box} marginTop=${1} flexDirection="column">
          <${ShellBlock} command=${item.command} output=${item.output} exitCode=${item.exitCode} durationMs=${item.durationMs} timedOut=${item.timedOut} aborted=${item.aborted} expanded=${expanded} width=${width} />
        </${Box}>
      `;
    case "compaction":
      return html`<${Box} marginTop=${1} flexDirection="column"><${CompactionItem} item=${item} expanded=${expanded} width=${width} /></${Box}>`;
    case "diff":
      return html`<${Box} marginTop=${1} flexDirection="column"><${DiffSummary} item=${item} expanded=${expanded} width=${width} /></${Box}>`;
    default:
      return null;
  }
});

/* -------------------------------------------------------------------------- */
/* Dynamic components                                                         */
/* -------------------------------------------------------------------------- */

function Picker({ picker, width }) {
  const total = picker.items.length;
  const windowStart = Math.max(0, Math.min(picker.index - 3, total - MAX_PICKER_ROWS));
  const visible = picker.items.slice(windowStart, windowStart + MAX_PICKER_ROWS);
  const title = picker.kind === "resume" ? "Resume session" : "Branch from turn";
  return html`
    <${Box} flexDirection="column" marginTop=${1}>
      <${Text} wrap="truncate-end"><${Text} color=${PALETTE.accent} bold>${title}</${Text}><${Text} color=${PALETTE.dim}>  ↑↓ select · Enter confirm · Esc cancel · ${picker.index + 1}/${total}</${Text}></${Text}>
      ${visible.map((entry, i) => {
        const index = windowStart + i;
        const selected = index === picker.index;
        const label = clip(entry.label, Math.max(16, width - 8));
        const subBudget = Math.max(0, width - label.length - 10);
        return html`
          <${Text} key=${entry.key} wrap="truncate-end"><${Text} color=${selected ? PALETTE.accent : PALETTE.dim}>${selected ? ` ${GLYPH.select} ` : "   "}</${Text}><${Text} color=${selected ? PALETTE.bright : PALETTE.text} bold=${selected}>${label}</${Text}>${subBudget > 6 && entry.sub ? html`<${Text} color=${PALETTE.dim}>${clip(entry.sub, subBudget)}</${Text}>` : null}</${Text}>
        `;
      })}
    </${Box}>
  `;
}

/* -------------------------------------------------------------------------- */
/* App                                                                        */
/* -------------------------------------------------------------------------- */

export function App({ runtime, initialPrompt = null, onboarding = false }) {
  const cwd = runtime.cwd;
  const { exit } = useApp();
  const { stdout } = useStdout();
  const windowSize = useWindowSize();
  const width = Math.max(24, Math.floor(windowSize?.columns || stdout?.columns || 80));

  const [state, dispatch] = useReducer(uiReducer, { runtime, cwd }, createUiState);
  const [info, setInfo] = useState(() => {
    try {
      return runtime.describeState();
    } catch {
      return { mode: "ask", running: false, modelId: runtime.model?.id ?? "?", context: { used: 0, max: 128000, percent: 0 } };
    }
  });
  const [git, setGit] = useState(null);
  const [picker, setPicker] = useState(null);
  const [setup, setSetup] = useState(onboarding ? "onboarding" : null);
  const [pendingFeedback, setPendingFeedback] = useState(null);
  const [exitHint, setExitHint] = useState(false);
  const [localBusy, setLocalBusy] = useState(null);
  const [tick, setTick] = useState(0);

  const promptRef = useRef(null);
  const shellAbortRef = useRef(null);
  const runStartRef = useRef(0);
  const exitArmedRef = useRef(false);
  const exitTimerRef = useRef(null);
  const exitingRef = useRef(false);
  const mountedRef = useRef(true);
  const gitTimerRef = useRef(null);

  const isBusy = Boolean(info?.running) || Boolean(state.activeShell) || Boolean(localBusy);

  const pendingPermission = useMemo(() => {
    for (const block of state.active) {
      if (block.type === "tool" && block.permission && !block.permission.resolved) return block.permission;
    }
    return null;
  }, [state.active]);

  const needsTick = isBusy || state.active.length > 0;
  useEffect(() => {
    if (!needsTick) return undefined;
    const handle = setInterval(() => setTick((value) => (value + 1) % 1_000_000), ACTIVITY_INTERVAL_MS);
    return () => clearInterval(handle);
  }, [needsTick]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
      if (gitTimerRef.current) clearTimeout(gitTimerRef.current);
    };
  }, []);

  /* ------------------------------- git state ------------------------------ */

  const refreshGit = useCallback(() => {
    if (gitTimerRef.current) clearTimeout(gitTimerRef.current);
    gitTimerRef.current = setTimeout(() => {
      gitTimerRef.current = null;
      getGitInfo(cwd)
        .then((next) => {
          if (mountedRef.current) setGit(next);
        })
        .catch(() => undefined);
    }, 120);
    gitTimerRef.current.unref?.();
  }, [cwd]);

  useEffect(() => {
    let alive = true;
    getGitInfo(cwd)
      .then((next) => {
        if (alive) setGit(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [cwd]);

  /* ----------------------------- screen redraw ---------------------------- */

  const hardRedraw = useCallback(() => {
    try {
      stdout.write("\x1b[2J\x1b[3J\x1b[H");
    } catch {
      // Non-TTY stdout (tests) may not accept escape sequences.
    }
  }, [stdout]);

  /* --------------------------- runtime event wiring ----------------------- */

  useEffect(() => {
    const replaceWithSession = (reason, event) => {
      const entries = event.entries ?? runtime.session?.entries ?? [];
      const replay = replayEntriesToItems(entries);
      const items = [{ type: "header", cwd, model: runtime.model?.id ?? "?" }, ...replay];
      hardRedraw();
      dispatch({ type: "replace_history", items });
      const notice =
        reason === "branch"
          ? `Branched into new session ${event.sessionId} (from ${event.parentSession ?? "previous session"}).`
          : reason === "clear"
            ? "Started a fresh session."
            : `Resumed session ${event.sessionId}.`;
      dispatch({ type: "push", item: { type: "notice", tone: reason === "clear" ? "dim" : "success", text: notice } });
      setPicker(null);
      setPendingFeedback(null);
      setLocalBusy(null);
      runStartRef.current = 0;
      refreshGit();
    };

    let pendingDeltas = [];
    let flushTimer = null;
    const flushDeltas = () => {
      clearTimeout(flushTimer);
      flushTimer = null;
      for (const delta of pendingDeltas) dispatch(delta);
      pendingDeltas = [];
    };
    const queueDelta = (type, delta) => {
      if (!delta) return;
      const last = pendingDeltas[pendingDeltas.length - 1];
      if (last?.type === type) last.delta += delta;
      else pendingDeltas.push({ type, delta });
      flushTimer ??= setTimeout(flushDeltas, DELTA_FLUSH_MS);
    };

    const unsubscribe = runtime.on((event) => {
      const at = Date.now();
      if (event.type === "thinking_delta" || event.type === "text_delta") {
        queueDelta(event.type, event.delta);
        return;
      }
      // Anything else must see the text that arrived before it.
      if (pendingDeltas.length > 0) flushDeltas();
      switch (event.type) {
        case "user":
          dispatch({
            type: "push",
            item: { type: "user", text: event.text, attachments: event.attachments ?? [], steer: Boolean(event.steer) },
          });
          break;
        case "thinking_start":
          dispatch({ type: "thinking_start", at });
          break;
        case "thinking_end":
          dispatch({ type: "thinking_end", content: event.content ?? "", at });
          break;
        case "text_start":
          dispatch({ type: "text_start", at });
          break;
        case "text_end":
          dispatch({ type: "text_end", content: event.content ?? "", at });
          break;
        case "tool_start":
          dispatch({ type: "tool_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args ?? {}, at });
          break;
        case "tool_update":
          dispatch({ type: "tool_update", toolCallId: event.toolCallId, output: partialOutput(event.partialResult) });
          break;
        case "permission_request":
          dispatch({ type: "permission_request", request: event.request });
          break;
        case "tool_end":
          dispatch({
            type: "tool_end",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            result: event.result,
            isError: Boolean(event.isError),
            durationMs: event.durationMs,
            at,
          });
          refreshGit();
          break;
        case "assistant_message": {
          dispatch({ type: "finalize_live", at });
          if (event.stopReason === "error") {
            dispatch({ type: "push", item: { type: "notice", tone: "error", text: `Model error: ${event.errorMessage || "request failed"}` } });
          } else if (event.stopReason === "aborted") {
            dispatch({ type: "push", item: { type: "notice", tone: "dim", text: "Interrupted." } });
          } else if (event.errorMessage) {
            dispatch({ type: "push", item: { type: "notice", tone: "warn", text: event.errorMessage } });
          } else {
            const outcome = assistantOutcomeNotice(event, runtime.model);
            if (outcome) dispatch({ type: "push", item: { type: "notice", ...outcome } });
          }
          break;
        }
        case "run_start":
          runStartRef.current = at;
          break;
        case "state":
          if (event.state) {
            if (event.state.running && !runStartRef.current) runStartRef.current = at;
            setInfo(event.state);
          }
          break;
        case "mode":
          setInfo((prev) => (prev ? { ...prev, mode: event.mode } : prev));
          break;
        case "mood":
          setInfo((prev) => (prev ? { ...prev, mood: event.mood } : prev));
          break;
        case "notice":
          dispatch({ type: "push", item: { type: "notice", tone: event.tone ?? "dim", text: event.text } });
          break;
        case "compacted":
          if (event.stats?.message) dispatch({ type: "push", item: { type: "notice", tone: "success", text: event.stats.message } });
          break;
        case "run_error":
          dispatch({ type: "finalize_live", at });
          dispatch({ type: "push", item: { type: "notice", tone: "error", text: event.message || "The run failed." } });
          break;
        case "run_end":
          dispatch({ type: "finalize_live", at });
          runStartRef.current = 0;
          refreshGit();
          break;
        case "session_loaded":
          replaceWithSession(event.reason, event);
          break;
        default:
          break;
      }
    });
    return () => {
      clearTimeout(flushTimer);
      unsubscribe();
    };
  }, [runtime, cwd, hardRedraw, refreshGit]);

  /* ------------------------------ exit / abort ---------------------------- */

  const disarmExit = useCallback(() => {
    exitArmedRef.current = false;
    if (exitTimerRef.current) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    setExitHint(false);
  }, []);

  const gracefulExit = useCallback(() => {
    if (exitingRef.current) return;
    exitingRef.current = true;
    try {
      runtime.abort?.();
    } catch {
      // ignore
    }
    try {
      shellAbortRef.current?.abort();
    } catch {
      // ignore
    }
    Promise.resolve()
      .then(() => runtime.shutdown?.())
      .catch(() => undefined)
      .then(() => exit());
  }, [exit, runtime]);

  /* -------------------------------- actions ------------------------------- */

  const pushNotice = (tone, text) => dispatch({ type: "push", item: { type: "notice", tone, text } });

  function handleInterrupt() {
    let didSomething = false;
    if (state.activeShell && shellAbortRef.current) {
      try {
        shellAbortRef.current.abort();
        didSomething = true;
      } catch {
        // ignore
      }
    }
    if (info?.running || runtime.running) {
      try {
        runtime.abort();
        didSomething = true;
      } catch {
        // ignore
      }
    }
    if (!didSomething && state.active.length > 0) dispatch({ type: "finalize_live", at: Date.now() });
    return didSomething;
  }

  function respondPermission(key) {
    const permission = pendingPermission;
    if (!permission) return;
    const id = permission.id ?? permission.toolCallId;
    if (key === "n") {
      setPendingFeedback({ id, tool: permission.tool, summary: permission.summary ?? "" });
      promptRef.current?.enterFeedback({ id, label: `${permission.tool} ${clip(permission.summary ?? "", 44)}` });
      return;
    }
    const action = key === "y" ? "once" : key === "a" ? "always" : "auto";
    dispatch({ type: "permission_resolved", toolCallId: id, action });
    runtime.resolvePermission(id, { action });
  }

  function submitFeedback(note) {
    const feedback = pendingFeedback;
    if (!feedback) return;
    runtime.resolvePermission(feedback.id, { action: "reject", feedback: note || "" });
    dispatch({ type: "permission_resolved", toolCallId: feedback.id, action: "reject" });
    promptRef.current?.exitFeedback();
    setPendingFeedback(null);
  }

  function cancelFeedback() {
    if (!pendingFeedback) return;
    promptRef.current?.exitFeedback();
    setPendingFeedback(null);
  }

  async function handleShell(command) {
    if (!command) {
      pushNotice("dim", "Usage: !<shell command>");
      return;
    }
    if (shellAbortRef.current) {
      pushNotice("warn", "A shell command is already running. Press Esc to stop it first.");
      return;
    }
    const id = `sh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const controller = new AbortController();
    shellAbortRef.current = controller;
    dispatch({ type: "shell_start", id, command, at: Date.now() });
    let streamed = "";
    let lastFlush = 0;
    try {
      const result = await runShell(command, {
        cwd,
        timeoutMs: SHELL_PASSTHROUGH_TIMEOUT_MS,
        signal: controller.signal,
        onOutput: (chunk) => {
          streamed += chunk;
          const now = Date.now();
          if (now - lastFlush < 80) return;
          lastFlush = now;
          dispatch({ type: "shell_update", id, output: streamed });
        },
      });
      dispatch({ type: "shell_end", id, result, at: Date.now() });
      try {
        await runtime.addShellContext({ command, output: result.output, exitCode: result.exitCode });
      } catch {
        // Context injection is best effort.
      }
    } catch (error) {
      dispatch({
        type: "shell_end",
        id,
        result: { output: `Failed to run command: ${error?.message ?? String(error)}`, exitCode: 127, durationMs: 0 },
        at: Date.now(),
      });
    } finally {
      if (shellAbortRef.current === controller) shellAbortRef.current = null;
    }
    refreshGit();
  }

  function handleSubmit(raw) {
    const text = String(raw ?? "").trim();
    if (!text) return;
    if (text.startsWith("/")) {
      void handleSlash(text);
      return;
    }
    if (text.startsWith("!")) {
      void handleShell(text.slice(1).trim());
      return;
    }
    void (async () => {
      let attachments = [];
      try {
        attachments = await collectMentions(text, cwd);
      } catch {
        attachments = [];
      }
      runtime.runTurn(text, { attachments }).catch((error) => pushNotice("error", error?.message ?? String(error)));
    })();
  }

  async function handleSlash(line) {
    const body = line.slice(1).trim();
    if (!body) return;
    const space = body.search(/\s/);
    const name = (space === -1 ? body : body.slice(0, space)).toLowerCase();
    const arg = space === -1 ? "" : body.slice(space + 1).trim();
    const running = Boolean(info?.running) || Boolean(runtime.running);

    switch (name) {
      case "config":
        if (running) pushNotice("warn", "Cannot change settings while the agent is running. Press Esc to interrupt first.");
        else setSetup("config");
        break;

      case "help":
        pushNotice("info", HELP_TEXT);
        break;

      case "model": {
        if (!arg) {
          const current = runtime.model;
          const provider = current?.provider ?? "unknown";
          const catalog = runtime.models?.getProvider(provider)?.getModels?.() ?? [];
          const ids = catalog.map((m) => m.id);
          const lines = [
            `Current model: ${current?.id ?? "unknown"} (${provider})${current?.reasoning ? " · reasoning" : ""}`,
            `Context window: ${formatTokens(current?.contextWindow ?? 0)} tokens · max output ${formatTokens(current?.maxTokens ?? 0)}`,
          ];
          if (ids.length > 0) {
            lines.push("", `Available on ${provider}${ids.length > 40 ? " (first 40)" : ""}:`, ...wrapIdList(ids.slice(0, 40), 74));
          }
          lines.push("", "Switch with /model <name>, /model <provider>/<name>, or any model id served by the current endpoint.");
          pushNotice("info", lines.join("\n"));
          break;
        }
        try {
          const next = runtime.setModel(arg);
          pushNotice("success", `Model set to ${next.id} (${next.provider}).`);
        } catch (error) {
          pushNotice("error", error?.message ?? String(error));
        }
        break;
      }

      case "mode": {
        if (!arg) {
          const current = runtime.gate?.mode ?? info?.mode ?? "ask";
          pushNotice("info", `Current mode: ${MODE_META[current]?.name ?? current}. Use /mode ask|auto|plan or Shift+Tab to cycle.`);
          break;
        }
        const next = arg.toLowerCase();
        if (!["ask", "auto", "plan"].includes(next)) {
          pushNotice("error", `Unknown mode "${arg}". Use ask, auto or plan.`);
          break;
        }
        runtime.setMode(next);
        pushNotice("info", MODE_META[next].hint);
        break;
      }

      case "mood": {
        const current = runtime.mood ?? DEFAULT_MOOD;
        if (!arg) {
          const lines = [`Current mood: ${MOOD_META[current]?.name ?? current}.`, "", "Styles:"];
          for (const id of MOOD_ORDER) {
            lines.push(`  ${id} — ${MOOD_META[id].description}${id === current ? " (current)" : ""}`);
          }
          if (runtime.moodCustom) {
            const preview = clip(runtime.moodCustom.replace(/\s+/g, " "), 160);
            lines.push("", `Custom instructions${current === "custom" ? "" : " (saved, not active)"}: ${preview}`);
          }
          lines.push("", "Use /mood friendly|senior|balanced, or /mood custom <instructions>. Changes communication style only — tools, permissions and rules stay the same.");
          pushNotice("info", lines.join("\n"));
          break;
        }
        if (running) {
          pushNotice("warn", "Cannot change the mood while the agent is running. Press Esc to interrupt first.");
          break;
        }
        const split = arg.search(/\s/);
        const head = split === -1 ? arg : arg.slice(0, split);
        const rest = split === -1 ? "" : arg.slice(split + 1).trim();
        const id = moodId(head);
        if (!id) {
          pushNotice("error", `Unknown mood "${arg}". Use friendly, senior, balanced (default) or custom <instructions>.`);
          break;
        }
        let customText;
        if (id === "custom") {
          customText = rest || runtime.moodCustom;
          if (!customText) {
            pushNotice("error", "Custom mood needs instructions. Example: /mood custom Be warm, use short paragraphs, and avoid jargon.");
            break;
          }
        }
        try {
          const result = runtime.setMood(id, id === "custom" ? customText : undefined);
          const nextConfig = { ...runtime.saved, mood: result.mood, moodCustom: result.moodCustom };
          try {
            await saveConfig(runtime.home, nextConfig);
            runtime.saved = nextConfig;
          } catch (error) {
            pushNotice("warn", `Mood set to ${MOOD_META[result.mood]?.name ?? result.mood} for this session, but could not be saved: ${error?.message ?? String(error)}`);
            break;
          }
          const detail = result.mood === "custom" ? ` (${result.moodCustom.length} characters of instructions)` : "";
          pushNotice("success", `Mood set to ${MOOD_META[result.mood]?.name ?? result.mood}${detail}. Communication style only — tools, permissions and rules are unchanged.`);
        } catch (error) {
          pushNotice("error", error?.message ?? String(error));
        }
        break;
      }

      case "undo": {
        if (running) {
          pushNotice("warn", "Cannot undo while the agent is running. Press Esc to interrupt first.");
          break;
        }
        try {
          const result = await runtime.checkpoints.undo();
          if (!result.ok) {
            pushNotice(String(result.reason ?? "").startsWith("Nothing") ? "dim" : "error", result.reason ?? "Nothing to undo.");
            break;
          }
          const parts = [];
          if (result.restored?.length) parts.push(`restored ${result.restored.join(", ")}`);
          if (result.removed?.length) parts.push(`removed ${result.removed.join(", ")}`);
          pushNotice("success", `Undid turn ${result.turnId}${parts.length ? ` — ${parts.join("; ")}` : ""}.`);
          refreshGit();
        } catch (error) {
          pushNotice("error", `Undo failed: ${error?.message ?? String(error)}`);
        }
        break;
      }

      case "diff": {
        try {
          const diff = await runtime.sessionDiff();
          if (diff.files.length === 0) {
            pushNotice("dim", "No file changes recorded in this session.");
          } else {
            dispatch({ type: "push", item: { type: "diff", files: diff.files, additions: diff.additions, deletions: diff.deletions } });
          }
        } catch (error) {
          pushNotice("error", `Could not build diff: ${error?.message ?? String(error)}`);
        }
        break;
      }

      case "compact": {
        if (running) {
          pushNotice("warn", "Cannot compact while the agent is running. Press Esc to interrupt first.");
          break;
        }
        setLocalBusy("Compacting conversation");
        try {
          const result = await runtime.compact();
          if (!result.ok) pushNotice("dim", result.message);
        } catch (error) {
          pushNotice("error", `Compaction failed: ${error?.message ?? String(error)}`);
        } finally {
          setLocalBusy(null);
        }
        break;
      }

      case "init": {
        const target = path.join(cwd, "GHOST.md");
        let exists = false;
        try {
          await fs.access(target);
          exists = true;
        } catch {
          exists = false;
        }
        if (exists) {
          pushNotice("dim", "GHOST.md already exists — left unchanged. Edit it directly, or delete it and run /init again.");
          break;
        }
        try {
          const content = await buildGhostGuide(cwd);
          await fs.writeFile(target, content, "utf8");
          const refreshed = await runtime.reloadProjectContext();
          pushNotice(
            "success",
            `Created GHOST.md (${content.split("\n").length} lines)${refreshed ? " and loaded it into the system prompt" : ""}. Review and edit it to match your conventions.`,
          );
          refreshGit();
        } catch (error) {
          pushNotice("error", `Could not create GHOST.md: ${error?.message ?? String(error)}`);
        }
        break;
      }

      case "resume": {
        if (running) {
          pushNotice("warn", "Cannot switch sessions while the agent is running. Press Esc to interrupt first.");
          break;
        }
        try {
          const sessions = await runtime.listSessions();
          if (sessions.length === 0) {
            pushNotice("dim", "No saved sessions for this workspace yet.");
            break;
          }
          setPicker({
            kind: "resume",
            index: 0,
            items: sessions.map((session) => ({
              key: session.id,
              sessionId: session.id,
              label: session.title || "Untitled session",
              sub: ` · ${session.turns} turn${session.turns === 1 ? "" : "s"} · ${relativeTime(session.updatedAt)} · ${session.id}${session.id === runtime.session.sessionId ? " (current)" : ""}`,
            })),
          });
        } catch (error) {
          pushNotice("error", `Could not list sessions: ${error?.message ?? String(error)}`);
        }
        break;
      }

      case "branch": {
        if (running) {
          pushNotice("warn", "Cannot branch while the agent is running. Press Esc to interrupt first.");
          break;
        }
        const turns = runtime.branchPoints();
        if (turns.length === 0) {
          pushNotice("dim", "No user turns to branch from yet. Send a message first.");
          break;
        }
        setPicker({
          kind: "branch",
          index: turns.length - 1,
          items: turns.map((turn) => ({
            key: turn.id,
            entryId: turn.id,
            label: `${turn.number}. ${turn.preview}`,
            sub: turn.replyPreview ? ` · reply: ${turn.replyPreview}` : "",
          })),
        });
        break;
      }

      case "cost": {
        const summary = runtime.getCostSummary();
        const context = runtime.getContextUsage();
        const lines = [
          `Model: ${summary.model} (${summary.provider})`,
          `Assistant messages: ${summary.turns}`,
          `Tokens: ${formatCount(summary.input)} input · ${formatCount(summary.output)} output · ${formatCount(summary.cacheRead)} cache read · ${formatCount(summary.cacheWrite)} cache write`,
          `Total tokens: ${formatCount(summary.totalTokens)}`,
          `Estimated cost: $${(summary.cost?.total ?? 0).toFixed(4)}`,
          `Context: ${formatTokens(context.used)} / ${formatTokens(context.max)} tokens (${context.percent}%)`,
          `Session: ${runtime.session.sessionId}`,
        ];
        pushNotice("info", lines.join("\n"));
        break;
      }

      case "clear": {
        try {
          const result = await runtime.clearSession();
          if (!result.ok) pushNotice("warn", result.message);
        } catch (error) {
          pushNotice("error", `Could not clear the session: ${error?.message ?? String(error)}`);
        }
        break;
      }

      default:
        pushNotice("error", `Unknown command /${name}. Type /help to see available commands.`);
        break;
    }
  }

  async function confirmPicker(current, entry) {
    setPicker(null);
    if (!current) return;
    if (current.kind === "resume") {
      if (entry.sessionId === runtime.session.sessionId) {
        pushNotice("dim", `Already on session ${entry.sessionId}.`);
        return;
      }
      const result = await runtime.resumeSession(entry.sessionId);
      if (!result.ok) pushNotice("error", result.message);
      return;
    }
    const result = await runtime.branchSession(entry.entryId);
    if (!result.ok) pushNotice("error", result.message);
  }

  async function saveSettings(config, { apply = true } = {}) {
    if (apply) await runtime.applyConfig(config);
    else runtime.saved = config;
    await saveConfig(runtime.home, config);
  }

  function onCtrlC() {
    // Ctrl+C never quits on a single press: the first press interrupts a
    // running task / closes an overlay and arms the exit, the second quits.
    if (exitArmedRef.current) {
      disarmExit();
      gracefulExit();
      return;
    }
    if (picker) setPicker(null);
    if (pendingFeedback) cancelFeedback();
    if (isBusy) handleInterrupt();
    exitArmedRef.current = true;
    setExitHint(true);
    if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    exitTimerRef.current = setTimeout(() => {
      exitArmedRef.current = false;
      exitTimerRef.current = null;
      if (mountedRef.current) setExitHint(false);
    }, 3000);
    exitTimerRef.current.unref?.();
  }

  /* ------------------------------ key routing ----------------------------- */

  useInput((input, key) => {
    if (key.ctrl && (input === "c" || input === "C")) {
      onCtrlC();
      return;
    }
    if (exitHint) disarmExit();
    if (setup) return; // the setup screen handles its own keys

    /* Picker overlay owns the keyboard while open. */
    if (picker) {
      if (key.escape) {
        setPicker(null);
        return;
      }
      if (key.upArrow) {
        setPicker((current) => (current ? { ...current, index: (current.index - 1 + current.items.length) % current.items.length } : current));
        return;
      }
      if (key.downArrow) {
        setPicker((current) => (current ? { ...current, index: (current.index + 1) % current.items.length } : current));
        return;
      }
      if (key.return) {
        const entry = picker.items[picker.index];
        if (entry) void confirmPicker(picker, entry);
        return;
      }
      return;
    }

    /* Reject-feedback mode: PromptBox handles all keys (Esc cancels via callback). */
    if (pendingFeedback) {
      promptRef.current?.handleKey(input, key);
      return;
    }

    /* Inline permission bar: y / a / s / n. */
    if (pendingPermission && input && input.length === 1 && !key.ctrl && !key.meta && !key.escape) {
      const choice = input.toLowerCase();
      if (choice === "y" || choice === "a" || choice === "s" || choice === "n") {
        respondPermission(choice);
        return;
      }
    }

    /* Global keys. */
    if (key.tab && key.shift) {
      runtime.cycleMode();
      return;
    }
    if (key.ctrl && (input === "o" || input === "O")) {
      hardRedraw();
      dispatch({ type: "toggle_expand" });
      return;
    }
    if (key.ctrl && (input === "l" || input === "L")) {
      hardRedraw();
      setTick((value) => value + 1);
      return;
    }
    if (key.escape) {
      const prompt = promptRef.current;
      if (prompt) {
        const hadText = prompt.getValue().length > 0;
        const handled = prompt.handleKey(input, key);
        if (handled) return;
        if (!isBusy && hadText) {
          prompt.clear();
          return;
        }
      }
      if (isBusy) handleInterrupt();
      return;
    }

    promptRef.current?.handleKey(input, key);
  });

  /* ------------------------- optional first prompt ------------------------ */

  const initialPromptRef = useRef(initialPrompt);
  useEffect(() => {
    const prompt = initialPromptRef.current;
    if (!prompt || setup) return undefined; // wait until setup is closed
    initialPromptRef.current = null;
    // Wait one tick so Ink has mounted and the runtime listener is subscribed.
    const timer = setTimeout(() => {
      if (mountedRef.current) handleSubmit(prompt);
    }, 40);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setup]);

  /* --------------------------------- render ------------------------------- */

  const now = Date.now();
  const showActivity = Boolean(localBusy) || (Boolean(info?.running) && state.active.length === 0 && !state.activeShell);
  const activityLabel = localBusy ?? "Working";
  const activityElapsed = info?.running && !localBusy && runStartRef.current ? formatSeconds(Math.max(0, now - runStartRef.current)) : "";

  const activeNodes = state.active.map((block) => {
    if (block.type === "thinking") {
      return html`
        <${Box} key=${block.id} marginTop=${1} flexDirection="column">
          <${ThinkingBlock} text=${block.text} live=${true} durationMs=${Math.max(0, now - block.startedAt)} width=${width} tick=${tick} />
        </${Box}>
      `;
    }
    if (block.type === "text") {
      if (!block.text.trim()) return null;
      return html`
        <${Box} key=${block.id} marginTop=${1} flexDirection="column">
          <${MessageBlock} text=${block.text} width=${width} />
        </${Box}>
      `;
    }
    const permission = block.permission && !block.permission.resolved ? block.permission : null;
    return html`
      <${Box} key=${block.id} marginTop=${1} flexDirection="column">
        <${ToolCard} toolCallId=${block.toolCallId} toolName=${block.toolName} args=${block.args} status=${block.status} result=${block.result} liveOutput=${block.output} permission=${permission} feedbackActive=${Boolean(pendingFeedback && pendingFeedback.id === block.toolCallId)} startedAt=${block.startedAt} durationMs=${block.durationMs ?? 0} expanded=${state.expanded} width=${width} tick=${tick} />
      </${Box}>
    `;
  });

  const staticExpanded = state.expanded;

  return html`
    <${React.Fragment}>
      <${Static} key=${state.epoch} items=${state.items}>
        ${(item) => html`<${HistoryItem} key=${item.id} item=${item} expanded=${staticExpanded} width=${width} />`}
      </${Static}>
      <${Box} flexDirection="column">
        ${activeNodes}
        ${state.activeShell
          ? html`
              <${Box} marginTop=${1} flexDirection="column">
                <${ShellBlock} command=${state.activeShell.command} output=${state.activeShell.output} live=${true} startedAt=${state.activeShell.startedAt} width=${width} tick=${tick} />
              </${Box}>
            `
          : null}
        ${showActivity
          ? html`
              <${Box} marginTop=${1}>
                <${Text} wrap="truncate-end"><${Text} color=${PALETTE.magenta}>${spinnerFrame(tick)}</${Text}><${Text} color=${PALETTE.muted}> ${activityLabel}... ${activityElapsed}</${Text}>${localBusy ? null : html`<${Text} color=${PALETTE.dim}>  Esc to interrupt</${Text}>`}</${Text}>
              </${Box}>
            `
          : null}
        ${picker ? html`<${Picker} picker=${picker} width=${width} />` : null}
        ${setup ? html`<${Setup} runtime=${runtime} onboarding=${setup === "onboarding"} onSave=${saveSettings} onClose=${() => setSetup(null)} width=${width} />` : null}
        <${Box} flexDirection="column" display=${setup ? "none" : "flex"}>
        <${PromptBox} ref=${promptRef} onSubmit=${handleSubmit} onFeedbackSubmit=${submitFeedback} onFeedbackCancel=${cancelFeedback} cwd=${cwd} busy=${isBusy} hint=${exitHint ? "Press Ctrl+C again to quit" : null} width=${width} />
        <${StatusBar} info=${info} git=${git} width=${width} />
        </${Box}>
      </${Box}>
    </${React.Fragment}>
  `;
}

export default App;
