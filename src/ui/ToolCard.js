/**
 * ToolCard.js — scrollback cards for tool calls.
 *
 * Collapsed:   ✓ edit src/ui/App.js (+14 -3)        first 4 output lines
 * Running:     ● read src/core/runtime.js (0.4s)    yellow pulse + elapsed
 * Failed:      ✗ bash npm test (exit 1)             red cross
 * Waiting:     inline permission bar with [y] [a] [s] [n]
 * Ctrl+O:      expands every card (full diff / full output)
 */
import React, { useMemo } from "react";
import { Box, Text } from "ink";
import { html, PALETTE, GLYPH, clip, formatSeconds, stripAnsi } from "./html.js";

const IND = "  ";
const COLLAPSED_LINES = 4;
const PREVIEW_LINES_WHEN_PENDING = 16;
const MAX_EXPANDED_LINES = 600;
const NUM_WIDTH = 4;

/* -------------------------------------------------------------------------- */
/* Unified diff rendering                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Parse a unified diff (from diff.createPatch / createTwoFilesPatch) into
 * renderable lines with old/new line numbers. File headers are skipped because
 * the card header already names the file.
 */
export function parseDiffLines(patch) {
  const out = [];
  let oldNo = 0;
  let newNo = 0;
  const raw = String(patch ?? "").replace(/\r\n?/g, "\n").split("\n");
  for (const line of raw) {
    if (line.startsWith("Index:") || line.startsWith("====") || line.startsWith("--- ") || line.startsWith("+++ ")) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      out.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("\\ No newline")) continue;
    if (line.startsWith("+")) {
      out.push({ kind: "add", oldNo: null, newNo: newNo++, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      out.push({ kind: "del", oldNo: oldNo++, newNo: null, text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      out.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
    }
    // The trailing empty string after the final newline is ignored.
  }
  return out;
}

/** Render one parsed diff line with dim old/new line numbers. */
export function DiffLine({ line, width = 80, indent = IND }) {
  const gutter = NUM_WIDTH * 2 + 1;
  const avail = Math.max(8, width - indent.length - gutter - 3);
  if (line.kind === "hunk") {
    return html`
      <${Text} color=${PALETTE.diffHunk} wrap="truncate-end">${indent}${" ".repeat(gutter)}${clip(line.text, avail + 6)}</${Text}>
    `;
  }
  const oldText = line.oldNo != null ? String(line.oldNo).padStart(NUM_WIDTH) : " ".repeat(NUM_WIDTH);
  const newText = line.newNo != null ? String(line.newNo).padStart(NUM_WIDTH) : " ".repeat(NUM_WIDTH);
  const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
  const color = line.kind === "add" ? PALETTE.diffAdd : line.kind === "del" ? PALETTE.diffDel : PALETTE.muted;
  const background = line.kind === "add" ? PALETTE.diffAddBg : line.kind === "del" ? PALETTE.diffDelBg : undefined;
  return html`
    <${Text} wrap="truncate-end"><${Text} color=${PALETTE.diffMeta}>${indent}${oldText}</${Text}><${Text} color=${PALETTE.subtle}> </${Text}><${Text} color=${PALETTE.diffMeta}>${newText}</${Text}><${Text} color=${PALETTE.subtle}> </${Text}><${Text} color=${color} backgroundColor=${background}>${sign} ${clip(line.text, avail)}</${Text}></${Text}>
  `;
}

/** Standalone diff view used by cards, permission previews and `/diff`. */
export function DiffView({ patch = "", maxLines = COLLAPSED_LINES, expanded = false, width = 80, indent = IND }) {
  const lines = useMemo(() => parseDiffLines(patch), [patch]);
  if (lines.length === 0) return null;
  const limit = expanded ? MAX_EXPANDED_LINES : Math.max(1, maxLines);
  const visible = lines.slice(0, limit);
  const hidden = lines.length - visible.length;
  return html`
    <${Box} flexDirection="column">
      ${visible.map((line, index) => html`<${DiffLine} key=${index} line=${line} width=${width} indent=${indent} />`)}
      ${hidden > 0
        ? html`<${Text} color=${PALETTE.dim}>${indent}${GLYPH.ellipsis} +${hidden} more line${hidden === 1 ? "" : "s"}${expanded ? "" : " (Ctrl+O to expand)"}</${Text}>`
        : null}
    </${Box}>
  `;
}

/* -------------------------------------------------------------------------- */
/* Header summarization                                                       */
/* -------------------------------------------------------------------------- */

function str(value) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : String(value);
}

function firstLine(text, max) {
  return clip(str(text).replace(/\r\n?/g, "\n").split("\n")[0], max);
}

function resultText(result) {
  if (!result) return "";
  if (typeof result.details?.output === "string") return result.details.output;
  if (Array.isArray(result.content)) return result.content.map((part) => part?.text ?? "").join("\n");
  return "";
}

/**
 * True when a tool result is an argument rejection from Pi's schema/JSON
 * validation — the call never executed. These happen when a model emits
 * malformed arguments, most often because the reply ran out of output tokens
 * in the middle of a large `write` payload.
 */
export function isInvalidArgsError(text) {
  const trimmed = String(text ?? "").trimStart();
  return trimmed.startsWith("Invalid arguments for tool ") || trimmed.startsWith("Validation failed for tool ");
}

/** Compact form of an argument-validation error without the echoed raw payload. */
export function summarizeArgsError(text) {
  const lines = stripAnsi(String(text ?? "")).replace(/\r\n?/g, "\n").split("\n");
  const cut = lines.findIndex((line) => /^Received arguments:/i.test(line.trim()));
  const head = (cut >= 0 ? lines.slice(0, cut) : lines.slice(0, 2)).map((line) => line.trim()).filter(Boolean).join(" · ");
  return clip(head, 120);
}

function describeTool({ toolName, args, result, status }) {
  const d = result?.details ?? {};
  const a = args ?? {};
  let target = "";
  let stats = null;
  let note = "";

  switch (toolName) {
    case "read":
      target = str(d.path || a.path);
      if (status === "done" && d.totalLines !== undefined) note = `lines ${d.offset ?? 1}-${d.endLine ?? "?"} of ${d.totalLines}`;
      break;
    case "write":
      target = str(d.path || a.path);
      if (d.additions !== undefined) stats = { additions: d.additions ?? 0, deletions: d.deletions ?? 0 };
      break;
    case "edit":
      target = str(d.path || a.path);
      if (d.additions !== undefined) stats = { additions: d.additions ?? 0, deletions: d.deletions ?? 0 };
      break;
    case "bash":
      target = firstLine(d.command || a.command || "", 120);
      if (d.exitCode !== undefined) {
        note = `exit ${d.exitCode}${d.timedOut ? ", timed out" : ""}${d.aborted ? ", interrupted" : ""}`;
      }
      break;
    case "grep": {
      const pattern = str(d.pattern ?? a.pattern);
      const where = str(d.path ?? a.path ?? "");
      target = `"${clip(pattern, 60)}"${where && where !== "." ? ` in ${where}` : ""}`;
      if (status === "done") {
        const matches = d.matches ?? 0;
        const files = d.files ?? 0;
        note = `${matches} match${matches === 1 ? "" : "es"} in ${files} file${files === 1 ? "" : "s"}`;
      }
      break;
    }
    case "ls":
      target = str(d.path || a.path || ".");
      if (status === "done") {
        const count = (d.entries ?? []).length;
        note = `${count} entr${count === 1 ? "y" : "ies"}`;
      }
      break;
    default:
      target = firstLine(JSON.stringify(a ?? {}), 80);
      break;
  }

  if (status === "error") {
    const rawError = resultText(result);
    if (d.blocked) note = "blocked by plan mode";
    else if (d.rejected) note = d.aborted ? "interrupted" : "rejected";
    else if (toolName === "bash" && d.exitCode !== undefined) note = `exit ${d.exitCode}${d.timedOut ? ", timed out" : ""}${d.aborted ? ", interrupted" : ""}`;
    else if (isInvalidArgsError(rawError)) note = "invalid arguments, not executed";
    else note = clip(firstLine(rawError.replace(/^[a-zA-Z]+:\s*/, ""), 72) || "failed", 72);
  }

  return { target: target || "…", stats, note };
}

/** One-line summary text (also used by tests). */
export function summarizeToolHeader({ toolName, args, result = null, status = "done" }) {
  const { target, stats, note } = describeTool({ toolName, args, result, status });
  const glyph = status === "running" ? GLYPH.dot : status === "error" ? GLYPH.cross : GLYPH.check;
  const statText = stats ? `(+${stats.additions} -${stats.deletions})` : "";
  const suffix = [statText, note ? `(${note})` : ""].filter(Boolean).join(" ");
  return { glyph, text: `${glyph} ${toolName} ${target}${suffix ? ` ${suffix}` : ""}` };
}

/* -------------------------------------------------------------------------- */
/* Body extraction                                                            */
/* -------------------------------------------------------------------------- */

function textLines(text) {
  return stripAnsi(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n+$/, "")
    .split("\n");
}

export function buildBodyItems({ toolName, result, liveOutput, permission, status }) {
  const d = result?.details ?? {};
  const items = [];

  // While waiting for approval, show the diff preview (for write/edit).
  if (status === "running" && permission?.preview?.kind === "diff" && permission.preview.patch) {
    for (const line of parseDiffLines(permission.preview.patch)) items.push({ kind: "diff", line });
    return items;
  }

  // Rejected arguments (invalid JSON / missing fields): never dump the raw
  // payload back into the terminal — explain what happened instead.
  const rawError = resultText(result);
  if (status === "error" && isInvalidArgsError(rawError)) {
    items.push({ kind: "hint", text: "The tool arguments were invalid or incomplete, so this call did not run." });
    const summary = summarizeArgsError(rawError);
    if (summary) items.push({ kind: "argerr", text: summary });
    items.push({ kind: "hint", text: "This usually happens when a reply is cut off at the model's output limit. Retry in smaller steps, or switch models with /model." });
    return items;
  }

  if (toolName === "read") {
    const output = str(d.output);
    if (!output) return items;
    for (const line of textLines(output)) {
      const m = /^(\s*\d+)\| ?(.*)$/.exec(line);
      if (m) items.push({ kind: "read", no: m[1].trim(), text: m[2] });
      else if (/^\[.*\]$/.test(line)) items.push({ kind: "hint", text: line });
      else if (line.length > 0) items.push({ kind: "plain", text: line });
    }
    return items;
  }

  if (toolName === "write" || toolName === "edit") {
    const patch = str(d.patch);
    if (patch) {
      for (const line of parseDiffLines(patch)) items.push({ kind: "diff", line });
    } else if (status === "error") {
      for (const line of textLines(resultText(result))) if (line.trim()) items.push({ kind: "hint", text: line });
    }
    return items;
  }

  if (toolName === "bash") {
    const raw = status === "running" ? liveOutput : d.output;
    let text = str(raw);
    if (text.trim() === "(no output)") text = "";
    if (!text) return items;
    for (const line of textLines(text)) items.push({ kind: "out", text: line });
    return items;
  }

  if (toolName === "grep") {
    const output = str(d.output);
    if (!output) return items;
    for (const line of textLines(output)) {
      if (/^\d+ match/.test(line) || /^No matches found/.test(line)) continue;
      const m = /^(.*?):(\d+): (.*)$/.exec(line);
      if (m) items.push({ kind: "grep", file: m[1], line: m[2], text: m[3] });
      else if (/^\[.*\]$/.test(line)) items.push({ kind: "hint", text: line });
      else if (line.trim()) items.push({ kind: "plain", text: line });
    }
    return items;
  }

  if (toolName === "ls") {
    if (status === "done" && Array.isArray(d.entries) && d.entries.length > 0) {
      for (const entry of d.entries) {
        if (entry && typeof entry === "object") {
          const name = str(entry.name) || "?";
          const dir = Boolean(entry.dir) || entry.type === "dir" || name.endsWith("/");
          items.push({ kind: "ls", text: dir && !name.endsWith("/") ? `${name}/` : name, dir });
        } else {
          const name = str(entry);
          items.push({ kind: "ls", text: name, dir: name.endsWith("/") });
        }
      }
      return items;
    }
    if (status === "done" && Array.isArray(d.entries)) {
      items.push({ kind: "hint", text: "(empty directory)" });
      return items;
    }
    for (const line of textLines(resultText(result))) if (line.trim()) items.push({ kind: "hint", text: line });
    return items;
  }

  for (const line of textLines(resultText(result))) items.push({ kind: "plain", text: line });
  return items;
}

/* -------------------------------------------------------------------------- */
/* Body item rendering                                                        */
/* -------------------------------------------------------------------------- */

function BodyItem({ item, width }) {
  switch (item.kind) {
    case "diff":
      return html`<${DiffLine} line=${item.line} width=${width} indent=${IND} />`;
    case "read": {
      const no = item.no.padStart(4);
      const avail = Math.max(8, width - IND.length - no.length - 3);
      return html`
        <${Text} wrap="truncate-end"><${Text} color=${PALETTE.dim}>${IND}${no}</${Text}><${Text} color=${PALETTE.subtle}> │ </${Text}><${Text} color=${PALETTE.text}>${clip(item.text, avail)}</${Text}></${Text}>
      `;
    }
    case "grep": {
      const avail = Math.max(8, width - IND.length - item.file.length - item.line.length - 4);
      return html`
        <${Text} wrap="truncate-end">${IND}<${Text} color=${PALETTE.blue}>${clip(item.file, Math.max(12, width - 24))}</${Text}><${Text} color=${PALETTE.subtle}>:${item.line}: </${Text}><${Text} color=${PALETTE.text}>${clip(item.text, avail)}</${Text}></${Text}>
      `;
    }
    case "ls": {
      const maxLen = Math.max(8, width - 4);
      return html`
        <${Text} color=${item.dir ? PALETTE.cyan : PALETTE.text} bold=${item.dir} wrap="truncate-end">${IND}${clip(item.text, maxLen)}</${Text}>
      `;
    }
    case "hint":
      return html`<${Text} color=${PALETTE.dim} italic wrap="wrap">${IND}${item.text}</${Text}>`;
    case "argerr":
      return html`<${Text} color=${PALETTE.yellow} wrap="wrap">${IND}${item.text}</${Text}>`;
    case "out":
      return html`<${Text} color=${PALETTE.text} wrap="wrap">${IND}${item.text || " "}</${Text}>`;
    default:
      return html`<${Text} color=${PALETTE.muted} wrap="wrap">${IND}${item.text || " "}</${Text}>`;
  }
}

/* -------------------------------------------------------------------------- */
/* Card                                                                       */
/* -------------------------------------------------------------------------- */

function Stats({ additions, deletions }) {
  return html`<${Text} color=${PALETTE.dim}> (<${Text} color=${PALETTE.diffAdd}>+${additions}</${Text}> <${Text} color=${PALETTE.diffDel}>-${deletions}</${Text}>)</${Text}>`;
}

function permissionStats(permission) {
  const p = permission?.preview;
  if (p && p.kind === "diff" && p.additions !== undefined) return { additions: p.additions, deletions: p.deletions ?? 0 };
  return null;
}

function permissionTitle(permission) {
  const summary = str(permission.summary || permission.preview?.detail || "");
  return clip(summary, 72);
}

export function ToolCard({
  toolCallId,
  toolName,
  args = {},
  status = "running",
  result = null,
  liveOutput = "",
  permission = null,
  feedbackActive = false,
  startedAt = 0,
  durationMs = 0,
  expanded = false,
  width = 80,
  tick = 0,
}) {
  const pending = Boolean(permission) && status === "running";
  const { target, stats, note } = describeTool({ toolName, args, result, status });
  const items = useMemo(
    () => buildBodyItems({ toolName, result, liveOutput, permission, status }),
    [toolName, result, liveOutput, permission, status],
  );

  const tailMode = status === "running" && !pending && toolName === "bash";
  const limit = expanded ? MAX_EXPANDED_LINES : pending ? PREVIEW_LINES_WHEN_PENDING : COLLAPSED_LINES;
  let visible;
  let hidden = 0;
  if (tailMode) {
    visible = items.slice(-COLLAPSED_LINES);
  } else {
    visible = items.slice(0, limit);
    hidden = Math.max(0, items.length - visible.length);
  }

  const elapsed = status === "running" ? formatSeconds(Math.max(0, Date.now() - startedAt)) : "";
  const pulseOn = Math.floor(tick / 2) % 2 === 0;
  const targetBudget = Math.max(8, width - toolName.length - 22);
  const tailTarget = clip(target, targetBudget);

  let header;
  if (status === "running") {
    header = html`
      <${Text} wrap="truncate-end"><${Text} color=${pulseOn ? PALETTE.yellow : PALETTE.dim} bold>${GLYPH.dot}</${Text}><${Text} color=${PALETTE.cyan}> ${toolName} </${Text}><${Text} color=${PALETTE.text}>${tailTarget}</${Text}>${pending ? html`<${Text} color=${PALETTE.yellow}> (awaiting approval)</${Text}>` : html`<${Text} color=${PALETTE.dim}> (${elapsed})</${Text}>`}</${Text}>
    `;
  } else if (status === "error") {
    header = html`
      <${Text} wrap="truncate-end"><${Text} color=${PALETTE.red} bold>${GLYPH.cross}</${Text}><${Text} color=${PALETTE.red}> ${toolName} </${Text}><${Text} color=${PALETTE.text}>${tailTarget}</${Text}>${stats ? html`<${Stats} additions=${stats.additions} deletions=${stats.deletions} />` : null}${note ? html`<${Text} color=${PALETTE.red}> (${note})</${Text}>` : null}</${Text}>
    `;
  } else {
    header = html`
      <${Text} wrap="truncate-end"><${Text} color=${PALETTE.green} bold>${GLYPH.check}</${Text}><${Text} color=${PALETTE.cyan}> ${toolName} </${Text}><${Text} color=${PALETTE.bright}>${tailTarget}</${Text}>${stats ? html`<${Stats} additions=${stats.additions} deletions=${stats.deletions} />` : null}${note ? html`<${Text} color=${PALETTE.dim}> (${note})</${Text}>` : null}</${Text}>
    `;
  }

  const pStats = pending ? permissionStats(permission) : null;

  return html`
    <${Box} flexDirection="column">
      ${header}
      ${visible.map((item, index) => html`<${BodyItem} key=${index} item=${item} width=${width} />`)}
      ${hidden > 0
        ? html`<${Text} color=${PALETTE.dim}>${IND}${GLYPH.ellipsis} +${hidden} more line${hidden === 1 ? "" : "s"}${expanded ? "" : " (Ctrl+O to expand)"}</${Text}>`
        : null}
      ${status === "done" && toolName === "bash" && items.length === 0
        ? html`<${Text} color=${PALETTE.dim}>${IND}(no output)</${Text}>`
        : null}
      ${pending
        ? html`
            <${Box} flexDirection="column" marginTop=${0}>
              <${Text} color=${PALETTE.yellow} wrap="wrap">${IND}<${Text} bold>⚠ Allow </${Text}><${Text} bold color=${PALETTE.bright}>${toolName}</${Text}><${Text} bold> ${permissionTitle(permission)}</${Text}>${pStats ? html`<${Stats} additions=${pStats.additions} deletions=${pStats.deletions} />` : null}<${Text} bold>?</${Text}></${Text}>
              <${Text} wrap="wrap">${IND}<${Text} color=${PALETTE.accent} bold>[y]</${Text}><${Text} color=${PALETTE.muted}> Allow once   </${Text}><${Text} color=${PALETTE.accent} bold>[a]</${Text}><${Text} color=${PALETTE.muted}> Always allow ${toolName} this session   </${Text}><${Text} color=${PALETTE.accent} bold>[s]</${Text}><${Text} color=${PALETTE.muted}> Switch to Auto-Accept   </${Text}><${Text} color=${PALETTE.accent} bold>[n]</${Text}><${Text} color=${PALETTE.muted}> Reject</${Text}></${Text}>
              ${feedbackActive
                ? html`<${Text} color=${PALETTE.yellow} wrap="wrap">${IND}Type optional feedback below and press Enter to reject · Esc to cancel</${Text}>`
                : null}
            </${Box}>
          `
        : null}
    </${Box}>
  `;
}

export default ToolCard;
