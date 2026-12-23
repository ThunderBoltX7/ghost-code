/**
 * html.js — shared `htm` binding, Pi-style palette, glyphs and tiny format helpers.
 *
 * `html` lets every UI module use JSX-like tagged templates with zero build
 * step: htm parses the template and calls React.createElement directly.
 */
import React from "react";
import htm from "htm";

export const html = htm.bind(React.createElement);

/** Low-chrome, high-contrast palette inspired by Pi's terminal aesthetic. */
export const PALETTE = {
  text: "#e6edf3",
  bright: "#ffffff",
  dim: "#5c6773",
  muted: "#8b949e",
  subtle: "#484f58",
  accent: "#67e8f9",
  cyan: "#67e8f9",
  blue: "#79c0ff",
  green: "#4ade80",
  red: "#f87171",
  yellow: "#fbbf24",
  amber: "#fbbf24",
  orange: "#fb923c",
  magenta: "#d2a8ff",
  purple: "#bc8cff",
  code: "#a5d6ff",
  diffAdd: "#7ee787",
  diffAddBg: "#12301f",
  diffDel: "#ffa198",
  diffDelBg: "#3b1519",
  diffHunk: "#79c0ff",
  diffMeta: "#6e7681",
  userBg: "#1c2128",
  selectedBg: "#1f3347",
  promptBg: "#161b22",
};

/** Single-width glyphs used across the interface. */
export const GLYPH = {
  dot: "●",
  dotHollow: "○",
  check: "✓",
  cross: "✗",
  collapse: "▸",
  expand: "▾",
  ellipsis: "…",
  prompt: ">",
  shell: "$",
  steer: "↳",
  bullet: "•",
  arrow: "→",
  hairline: "─",
  bar: "│",
  block: "▌",
  select: "❯",
  promptShell: "$",
};

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerFrame(tick) {
  return SPINNER_FRAMES[Math.abs(Math.floor(tick)) % SPINNER_FRAMES.length];
}

/** Full-width muted horizontal rule. */
export function hairline(width) {
  return GLYPH.hairline.repeat(Math.max(8, Math.floor(width)));
}

/** Remove ANSI escape sequences and stray control characters from captured output. */
export function stripAnsi(text) {
  return String(text ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b[@-_]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

/**
 * Word-wrap plain text to `width` columns, preserving explicit line breaks.
 * Returns an array of lines (no trailing newline).
 */
export function wrapPlain(text, width) {
  const max = Math.max(4, Math.floor(width));
  const result = [];
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  for (const rawLine of source.split("\n")) {
    const line = rawLine.replace(/\t/g, "  ").trimEnd();
    if (line.length <= max) {
      result.push(line);
      continue;
    }
    let current = "";
    for (const word of line.split(" ")) {
      if (current.length === 0) {
        let w = word;
        while (w.length > max) {
          result.push(w.slice(0, max));
          w = w.slice(max);
        }
        current = w;
      } else if (current.length + 1 + word.length <= max) {
        current += ` ${word}`;
      } else {
        result.push(current);
        let w = word;
        while (w.length > max) {
          result.push(w.slice(0, max));
          w = w.slice(max);
        }
        current = w;
      }
    }
    if (current.length > 0) result.push(current);
  }
  return result.length > 0 ? result : [""];
}

/** Rough display width for mixed ASCII/CJK strings (strips ANSI first). */
export function displayWidth(text) {
  return String(stripAnsi(text) ?? "").length;
}

/** Truncate plain text (no ANSI) to a maximum display length. */
export function clip(text, max) {
  const value = String(text ?? "");
  if (max <= 0) return "";
  if (value.length <= max) return value;
  if (max === 1) return "…";
  return value.slice(0, max - 1).trimEnd() + "…";
}

/** Format milliseconds as compact human duration: 420ms, 2.4s, 1m 05s. */
export function formatDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(value / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Seconds with one decimal, e.g. "2.4s" — used by the thinking trace. */
export function formatSeconds(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value >= 60_000) return formatDuration(value);
  return `${(value / 1000).toFixed(1)}s`;
}

/** Format a count with thousands separators. */
export function formatCount(n) {
  const value = Number(n) || 0;
  return value.toLocaleString("en-US");
}

/** Compact token count: 950, 12.4k, 128k, 1.2M. */
export function formatTokens(n) {
  const value = Number(n) || 0;
  const trim = (s) => s.replace(/\.0+$/, "");
  if (value >= 1_000_000) return `${trim((value / 1_000_000).toFixed(1))}M`;
  if (value >= 10_000) return `${trim((value / 1000).toFixed(1))}k`;
  if (value >= 1000) return `${trim((value / 1000).toFixed(1))}k`;
  return String(Math.round(value));
}

/** Mode display metadata for the status bar and notices. */
export const MODE_META = {
  ask: { label: "ask mode", color: PALETTE.dim, name: "Ask Mode", hint: "Ask Mode — write, edit and bash ask for approval." },
  auto: { label: "auto-accept", color: PALETTE.green, name: "Auto-Accept", hint: "Auto-Accept — write, edit and bash run without asking." },
  plan: { label: "plan mode", color: PALETTE.cyan, name: "Plan Mode", hint: "Plan Mode — read-only exploration; writes and mutating commands are blocked." },
};
