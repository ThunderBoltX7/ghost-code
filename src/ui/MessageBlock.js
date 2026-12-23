/**
 * MessageBlock.js — transcript message renderers.
 *
 * - Markdown: a dependency-free terminal markdown renderer (headings, lists,
 *   quotes, rules, fenced code blocks highlighted with cli-highlight, inline
 *   code / bold / italic / links).
 * - MessageBlock: assistant text.
 * - UserMessage: user prompt (`> text`), steering messages and attachments.
 * - Notice: system / status notices in the transcript.
 * - ShellBlock: output of `!` shell passthrough commands (live + finished).
 */
import { createRequire } from "node:module";
import React, { useMemo } from "react";
import { Box, Text } from "ink";
import { html, PALETTE, GLYPH, formatDuration, formatSeconds, stripAnsi, spinnerFrame, clip } from "./html.js";

const IND = "  ";
const SHELL_COLLAPSED_LINES = 4;
const SHELL_EXPANDED_LINES = 400;

/* -------------------------------------------------------------------------- */
/* Syntax highlighting                                                        */
/* -------------------------------------------------------------------------- */

/** GitHub-dark-ish token colors for highlighted code. */
const TOKEN_COLORS = {
  keyword: "#ff7b72",
  built_in: "#79c0ff",
  "builtin-name": "#79c0ff",
  type: "#ffa657",
  literal: "#79c0ff",
  number: "#79c0ff",
  regexp: "#a5d6ff",
  string: "#a5d6ff",
  subst: "#e6edf3",
  symbol: "#79c0ff",
  class: "#ffa657",
  function: "#d2a8ff",
  title: "#d2a8ff",
  params: "#e6edf3",
  comment: "#8b949e",
  doctag: "#8b949e",
  meta: "#8b949e",
  "meta-keyword": "#ff7b72",
  "meta-string": "#a5d6ff",
  section: "#79c0ff",
  tag: "#7ee787",
  name: "#7ee787",
  attr: "#79c0ff",
  attribute: "#79c0ff",
  variable: "#ffa657",
  bullet: "#79c0ff",
  code: "#a5d6ff",
  emphasis: "#e6edf3",
  strong: "#e6edf3",
  formula: "#e6edf3",
  link: "#79c0ff",
  quote: "#8b949e",
  "selector-tag": "#7ee787",
  "selector-id": "#d2a8ff",
  "selector-class": "#d2a8ff",
  "selector-attr": "#79c0ff",
  "selector-pseudo": "#79c0ff",
  "template-tag": "#7ee787",
  "template-variable": "#ffa657",
  addition: "#7ee787",
  deletion: "#ffa198",
  default: "#e6edf3",
};

// Marker protocol: the theme functions wrap tokens in control characters
// instead of ANSI escapes. Nested tokens are resolved with a stack, so the
// final React tree uses Ink colors directly (no raw escape codes in layout).
const MARK_OPEN = "\u0001";
const MARK_SEP = "\u0002";
const MARK_CLOSE = "\u0003";

function markerFor(color) {
  return (text) => `${MARK_OPEN}${color}${MARK_SEP}${text}${MARK_CLOSE}`;
}

// cli-highlight is slow to import, so load it on the first code block.
const require = createRequire(import.meta.url);
let highlighter = null;
let theme_ = null;
const highlightCache = new Map();

function loadHighlighter() {
  if (highlighter) return highlighter;
  highlighter = require("cli-highlight");
  theme_ = buildTheme(highlighter.DEFAULT_THEME);
  return highlighter;
}

function buildTheme(DEFAULT_THEME) {
  const theme = {};
  for (const key of Object.keys(DEFAULT_THEME)) {
    theme[key] = markerFor(TOKEN_COLORS[key] ?? TOKEN_COLORS.default);
  }
  for (const [key, color] of Object.entries(TOKEN_COLORS)) {
    if (!theme[key]) theme[key] = markerFor(color);
  }
  return theme;
}

const AUTO_LANGUAGES = [
  "javascript",
  "typescript",
  "json",
  "bash",
  "python",
  "css",
  "xml",
  "markdown",
  "yaml",
  "sql",
  "go",
  "rust",
  "java",
  "c",
  "cpp",
  "diff",
];

/** Parse the marker protocol into lines of `{ text, color }` segments. */
function parseMarked(marked) {
  const lines = [[]];
  const stack = [];
  let buffer = "";
  const currentColor = () => (stack.length > 0 ? stack[stack.length - 1] : null);
  const flush = () => {
    if (buffer) {
      lines[lines.length - 1].push({ text: buffer, color: currentColor() });
      buffer = "";
    }
  };
  for (let i = 0; i < marked.length; i += 1) {
    const ch = marked[i];
    if (ch === MARK_OPEN) {
      flush();
      const sep = marked.indexOf(MARK_SEP, i + 1);
      if (sep === -1) continue;
      stack.push(marked.slice(i + 1, sep));
      i = sep;
    } else if (ch === MARK_CLOSE) {
      flush();
      stack.pop();
    } else if (ch === "\n") {
      flush();
      lines.push([]);
    } else {
      buffer += ch;
    }
  }
  flush();
  return lines;
}

/**
 * Highlight a code block. Returns an array of lines, each an array of
 * `{ text, color }` segments. Unknown or failing languages fall back to plain.
 */
export function highlightCode(code, language = "") {
  const clean = stripAnsi(String(code ?? ""));
  const lang = String(language ?? "").trim().toLowerCase().split(/\s+/)[0] || "";
  const cacheKey = `${lang}\u0000${clean}`;
  const cached = highlightCache.get(cacheKey);
  if (cached) return cached;
  const remember = (lines) => {
    if (highlightCache.size >= 100) highlightCache.delete(highlightCache.keys().next().value);
    highlightCache.set(cacheKey, lines);
    return lines;
  };
  let marked = null;
  try {
    const { highlight, supportsLanguage } = loadHighlighter();
    if (lang) {
      if (supportsLanguage(lang)) {
        marked = highlight(clean, { language: lang, ignoreIllegals: true, theme: theme_ });
      }
    } else if (clean.trim().length > 0) {
      marked = highlight(clean, { languageSubset: AUTO_LANGUAGES, theme: theme_ });
    }
  } catch {
    marked = null;
  }
  if (typeof marked === "string") {
    const parsed = parseMarked(marked);
    // Guard against token wrappers that swallowed newlines incorrectly.
    if (parsed.map((segments) => segments.map((s) => s.text).join("")).join("\n") === clean) return remember(parsed);
  }
  return remember(clean.split("\n").map((line) => (line.length > 0 ? [{ text: line, color: null }] : [])));
}

/* -------------------------------------------------------------------------- */
/* Markdown                                                                   */
/* -------------------------------------------------------------------------- */

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<!\w)__(?![\w]+__(?:\W|$))[^_\n]+__(?!\w)|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\s][^*\n]*\*)/g;

/** Convert a single line of inline markdown into an array of React nodes. */
export function inlineSpans(text, keyPrefix = "s") {
  const nodes = [];
  const source = String(text ?? "");
  let last = 0;
  let index = 0;
  let match;
  INLINE_RE.lastIndex = 0;
  while ((match = INLINE_RE.exec(source)) !== null) {
    if (match.index > last) nodes.push(source.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${index}`;
    index += 1;
    if (token.startsWith("`")) {
      nodes.push(html`<${Text} key=${key} color=${PALETTE.code}>${token.slice(1, -1)}</${Text}>`);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(html`<${Text} key=${key} bold color=${PALETTE.bright}>${token.slice(2, -2)}</${Text}>`);
    } else if (token.startsWith("~~")) {
      nodes.push(html`<${Text} key=${key} strikethrough color=${PALETTE.dim}>${token.slice(2, -2)}</${Text}>`);
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link) {
        nodes.push(
          html`<${React.Fragment} key=${key}><${Text} color=${PALETTE.accent} underline>${link[1]}</${Text}><${Text} color=${PALETTE.dim}> (${link[2]})</${Text}></${React.Fragment}>`,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("*")) {
      nodes.push(html`<${Text} key=${key} italic>${token.slice(1, -1)}</${Text}>`);
    } else {
      nodes.push(token);
    }
    last = match.index + token.length;
  }
  if (last < source.length) nodes.push(source.slice(last));
  return nodes;
}

const FENCE_RE = /^\s*(```+|~~~+)\s*([\w.+#-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const UL_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

/** Parse markdown into block descriptors. */
export function parseMarkdownBlocks(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const markerChar = fence[1][0];
      const fenceLen = fence[1].length;
      const lang = fence[2] || "";
      const code = [];
      i += 1;
      while (i < lines.length) {
        const closeRe = new RegExp(`^\\s*${markerChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        code.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lang, code: code.join("\n") });
      continue;
    }

    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", lines: quote });
      continue;
    }

    const bullet = UL_RE.exec(line);
    if (bullet) {
      const items = [];
      while (i < lines.length) {
        const m = UL_RE.exec(lines[i]);
        if (m) {
          items.push({ indent: m[1].replace(/\t/g, "  ").length, marker: m[2], text: m[3] });
          i += 1;
        } else if (items.length > 0 && /^\s+\S/.test(lines[i]) && !FENCE_RE.test(lines[i])) {
          items[items.length - 1].text += ` ${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: "list", items });
      continue;
    }

    // Paragraph: consecutive plain lines (hard line breaks preserved).
    const paragraph = [];
    while (i < lines.length) {
      const current = lines[i];
      if (
        /^\s*$/.test(current) ||
        FENCE_RE.test(current) ||
        HEADING_RE.test(current) ||
        HR_RE.test(current) ||
        /^\s{0,3}>\s?/.test(current) ||
        UL_RE.test(current)
      ) {
        break;
      }
      paragraph.push(current);
      i += 1;
    }
    if (paragraph.length === 0) {
      paragraph.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: "paragraph", lines: paragraph });
  }

  return blocks;
}

/** Render terminal markdown into Ink elements. */
export function Markdown({ text = "", width = 80 }) {
  const source = String(text ?? "");
  const blocks = useMemo(() => parseMarkdownBlocks(source), [source]);

  if (blocks.length === 0) return null;

  return html`
    <${Box} flexDirection="column">
      ${blocks.map((block, bi) => {
        const key = `b${bi}`;
        const top = bi === 0 ? 0 : 1;

        if (block.type === "code") {
          const lines = highlightCode(block.code, block.lang);
          return html`
            <${Box} key=${key} flexDirection="column" marginTop=${top}>
              ${lines.map((segments, li) => html`
                <${Text} key=${li} wrap="wrap">${IND}${segments.length === 0 ? " " : segments.map((seg, si) => (seg.color ? html`<${Text} key=${si} color=${seg.color}>${seg.text}</${Text}>` : seg.text))}</${Text}>
              `)}
            </${Box}>
          `;
        }

        if (block.type === "heading") {
          const mark = "#".repeat(block.level);
          const bold = block.level <= 3;
          const size = block.level === 1 ? PALETTE.bright : block.level === 2 ? PALETTE.bright : PALETTE.text;
          return html`
            <${Box} key=${key} marginTop=${top}>
              <${Text} bold=${bold} color=${size} wrap="wrap"><${Text} color=${block.level <= 2 ? PALETTE.accent : PALETTE.dim}>${mark} </${Text}>${inlineSpans(block.text, key)}</${Text}>
            </${Box}>
          `;
        }

        if (block.type === "hr") {
          return html`
            <${Box} key=${key} marginTop=${top}>
              <${Text} color=${PALETTE.subtle}>${"─".repeat(Math.max(12, Math.min(width - 4, 72)))}</${Text}>
            </${Box}>
          `;
        }

        if (block.type === "quote") {
          return html`
            <${Box} key=${key} flexDirection="column" marginTop=${top}>
              ${block.lines.map((line, li) => html`
                <${Text} key=${li} wrap="wrap"><${Text} color=${PALETTE.subtle}>${IND}│ </${Text}><${Text} color=${PALETTE.muted} italic>${inlineSpans(line, `${key}-${li}`)}</${Text}></${Text}>
              `)}
            </${Box}>
          `;
        }

        if (block.type === "list") {
          return html`
            <${Box} key=${key} flexDirection="column" marginTop=${top}>
              ${block.items.map((item, li) => {
                const ordered = /\d/.test(item.marker);
                const marker = ordered ? item.marker : GLYPH.bullet;
                const pad = " ".repeat(Math.min(6, item.indent));
                return html`
                  <${Text} key=${li} wrap="wrap">${IND}${pad}<${Text} color=${PALETTE.accent}>${marker}</${Text}> ${inlineSpans(item.text, `${key}-${li}`)}</${Text}>
                `;
              })}
            </${Box}>
          `;
        }

        // Paragraph.
        return html`
          <${Box} key=${key} flexDirection="column" marginTop=${top}>
            ${block.lines.map((line, li) => html`
              <${Text} key=${li} color=${PALETTE.text} wrap="wrap">${inlineSpans(line, `${key}-${li}`)}</${Text}>
            `)}
          </${Box}>
        `;
      })}
    </${Box}>
  `;
}

/** Assistant text block. */
export function MessageBlock({ text = "", width = 80 }) {
  const clean = String(text ?? "").replace(/^\n+|\n+$/g, "");
  if (!clean.trim()) return null;
  return html`<${Markdown} text=${clean} width=${width} />`;
}

/* -------------------------------------------------------------------------- */
/* User messages                                                              */
/* -------------------------------------------------------------------------- */

export function UserMessage({ text = "", attachments = [], steer = false }) {
  const clean = String(text ?? "");
  if (steer) {
    return html`
      <${Text} wrap="wrap"><${Text} color=${PALETTE.dim}>${IND}${GLYPH.steer} </${Text}><${Text} color=${PALETTE.muted} italic>${clean}</${Text}></${Text}>
    `;
  }
  const lines = clean.split(/\r?\n/);
  const files = Array.isArray(attachments) ? attachments : [];
  return html`
    <${Box} flexDirection="column">
      ${lines.map((line, index) => html`
        <${Text} key=${index} wrap="wrap">${index === 0 ? html`<${Text} color=${PALETTE.accent} bold>${GLYPH.prompt} </${Text}>` : IND}<${Text} color=${PALETTE.bright} bold>${line || " "}</${Text}></${Text}>
      `)}
      ${files.length > 0
        ? html`<${Text} color=${PALETTE.dim} wrap="truncate-end">${IND}${GLYPH.bullet} ${files.length} file${files.length === 1 ? "" : "s"} attached: ${files.join(", ")}</${Text}>`
        : null}
    </${Box}>
  `;
}

/* -------------------------------------------------------------------------- */
/* Notices                                                                    */
/* -------------------------------------------------------------------------- */

const NOTICE_TONES = {
  dim: { color: PALETTE.dim, mark: "" },
  info: { color: PALETTE.blue, mark: GLYPH.bullet },
  success: { color: PALETTE.green, mark: GLYPH.check },
  warn: { color: PALETTE.yellow, mark: "!" },
  error: { color: PALETTE.red, mark: GLYPH.cross },
};

export function Notice({ tone = "dim", text = "", width = 80 }) {
  const meta = NOTICE_TONES[tone] ?? NOTICE_TONES.dim;
  const lines = String(text ?? "").split(/\r?\n/);
  return html`
    <${Box} flexDirection="column">
      ${lines.map((line, index) => {
        const prefix = index === 0 ? (meta.mark ? html`<${Text} bold>${meta.mark} </${Text}>` : "") : IND;
        return html`<${Text} key=${index} color=${meta.color} wrap="wrap">${prefix}${line || " "}</${Text}>`;
      })}
    </${Box}>
  `;
}

/* -------------------------------------------------------------------------- */
/* `!` shell passthrough                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Render captured shell output. Used both for the live streaming block while a
 * `!` command runs and for the finished entry in the scrollback.
 */
export function ShellBlock({
  command = "",
  output = "",
  exitCode = 0,
  durationMs = 0,
  timedOut = false,
  aborted = false,
  live = false,
  expanded = false,
  width = 80,
  tick = 0,
  startedAt = 0,
}) {
  const clean = stripAnsi(output).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  const lines = clean.length > 0 ? clean.split("\n") : [];
  const hasOutput = lines.length > 0;
  const elapsed = live ? formatSeconds(Math.max(0, Date.now() - startedAt)) : formatSeconds(durationMs);

  // Live streaming shows the newest output (tail); finished blocks show the
  // first lines with a "+N more lines" hint unless globally expanded.
  let visible;
  let hidden = 0;
  if (live) {
    visible = hasOutput ? lines.slice(-SHELL_COLLAPSED_LINES) : [];
  } else if (expanded) {
    visible = lines.slice(0, SHELL_EXPANDED_LINES);
    hidden = Math.max(0, lines.length - visible.length);
  } else {
    visible = lines.slice(0, SHELL_COLLAPSED_LINES);
    hidden = Math.max(0, lines.length - visible.length);
  }

  const failed = exitCode !== 0 || timedOut || aborted;
  const pulseOn = Math.floor(tick / 2) % 2 === 0;

  return html`
    <${Box} flexDirection="column">
      ${live
        ? html`<${Text} wrap="truncate-end"><${Text} color=${pulseOn ? PALETTE.yellow : PALETTE.dim}>${GLYPH.dot}</${Text}><${Text} color=${PALETTE.amber}> ${GLYPH.shell} </${Text}><${Text} color=${PALETTE.bright} bold>${clip(command, Math.max(10, width - 22))}</${Text}><${Text} color=${PALETTE.dim}> (${elapsed})</${Text}></${Text}>`
        : html`<${Text} wrap="truncate-end"><${Text} color=${failed ? PALETTE.red : PALETTE.green} bold>${failed ? GLYPH.cross : GLYPH.check}</${Text}><${Text} color=${PALETTE.amber}> ${GLYPH.shell} </${Text}><${Text} color=${PALETTE.text} bold>${clip(command, Math.max(10, width - 30))}</${Text}><${Text} color=${PALETTE.dim}> (exit ${exitCode}${timedOut ? ", timed out" : ""}${aborted ? ", interrupted" : ""} · ${formatDuration(durationMs)})</${Text}></${Text}>`}
      ${visible.map((line, index) => html`<${Text} key=${index} color=${live ? PALETTE.muted : PALETTE.text} wrap="wrap">${IND}${line || " "}</${Text}>`)}
      ${!live && !hasOutput ? html`<${Text} color=${PALETTE.dim}>${IND}(no output)</${Text}>` : null}
      ${hidden > 0
        ? html`<${Text} color=${PALETTE.dim}>${IND}${GLYPH.ellipsis} +${hidden} more line${hidden === 1 ? "" : "s"} ${expanded ? "" : "(Ctrl+O to expand)"}</${Text}>`
        : null}
    </${Box}>
  `;
}

export default MessageBlock;
