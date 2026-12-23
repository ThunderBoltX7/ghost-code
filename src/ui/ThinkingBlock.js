/**
 * ThinkingBlock.js — the model's reasoning trace.
 *
 * Live:    ⠋ Thinking... 2.4s  (+ up to 4 dim preview lines of the newest thought)
 * Done:    ▸ Thought for 2.4s   (collapsed; Ctrl+O expands every trace)
 */
import React from "react";
import { Text } from "ink";
import { html, PALETTE, GLYPH, spinnerFrame, formatSeconds, wrapPlain } from "./html.js";

const IND = "  ";
const MAX_EXPANDED_LINES = 400;
const PREVIEW_LINES = 4;

export function ThinkingBlock({ text = "", live = false, durationMs = 0, expanded = false, width = 80, tick = 0 }) {
  if (live) {
    const elapsed = formatSeconds(durationMs);
    const budget = Math.max(12, width - 4);
    const wrapped = wrapPlain(String(text ?? "").trim(), budget);
    const tail = wrapped.slice(-PREVIEW_LINES).filter((line, index, arr) => !(line === "" && (index === 0 || index === arr.length - 1)));
    return html`
      <${React.Fragment}>
        <${Text} wrap="truncate-end"><${Text} color=${PALETTE.magenta}>${spinnerFrame(tick)}</${Text}><${Text} color=${PALETTE.muted}> Thinking... ${elapsed}</${Text}></${Text}>
        ${tail.map((line, index) => html`<${Text} key=${index} color=${PALETTE.dim} wrap="truncate-end">${IND}${line || " "}</${Text}>`)}
      </${React.Fragment}>
    `;
  }

  const label = durationMs > 0 ? `Thought for ${formatSeconds(durationMs)}` : "Thought";

  if (!expanded) {
    return html`<${Text} color=${PALETTE.dim} wrap="truncate-end">${IND}${GLYPH.collapse} <${Text} italic>${label}</${Text}></${Text}>`;
  }

  const allLines = wrapPlain(String(text ?? "").trim(), Math.max(20, width - 4));
  const lines = allLines.slice(0, MAX_EXPANDED_LINES);
  return html`
    <${React.Fragment}>
      <${Text} color=${PALETTE.muted} wrap="truncate-end">${IND}${GLYPH.expand} <${Text} italic>${label}</${Text}></${Text}>
      ${lines.map((line, index) => html`<${Text} key=${index} color=${PALETTE.dim} italic wrap="wrap">${IND}${line || " "}</${Text}>`)}
      ${allLines.length > lines.length ? html`<${Text} color=${PALETTE.dim}>${IND}${GLYPH.ellipsis} +${allLines.length - lines.length} more lines</${Text}>` : null}
    </${React.Fragment}>
  `;
}

export default ThinkingBlock;
