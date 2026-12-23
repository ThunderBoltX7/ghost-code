/**
 * StatusBar.js — the single-line status row below the prompt's bottom hairline.
 *
 *   Ghost Code · ask mode                  git:(main*) · gpt-4o · 12.4k / 128k tok (10%)
 *
 * Left:  product name + permission mode (ask = dim, auto-accept = green, plan = cyan)
 * Right: git branch with dirty marker, active model, context usage
 */
import React from "react";
import { Text } from "ink";
import { html, PALETTE, MODE_META, formatTokens, clip } from "./html.js";
import { DEFAULT_MOOD, MOOD_META, normalizeMood } from "../core/mood.js";

const MOOD_COLORS = {
  friendly: PALETTE.green,
  senior: PALETTE.blue,
  balanced: PALETTE.accent,
  custom: PALETTE.magenta,
};

/** `git:(main*)` style label; `*` marks a dirty working tree. */
export function formatGitLabel(git) {
  if (!git?.isRepo) return null;
  const branch = git.branch || "HEAD";
  return `git:(${branch}${git.dirty ? "*" : ""})`;
}

export function StatusBar({ info, git, width = 80 }) {
  const W = Math.max(30, Math.floor(width));
  const modeKey = info?.mode ?? "ask";
  const mode = MODE_META[modeKey] ?? MODE_META.ask;
  const model = String(info?.modelId ?? "no model");
  const context = info?.context ?? { used: 0, max: 128000, percent: 0 };
  const percent = Math.max(0, Math.round(context.percent ?? 0));
  const contextColor = percent >= 90 ? PALETTE.red : percent >= 70 ? PALETTE.yellow : PALETTE.dim;
  const tokenLabel = `${formatTokens(context.used)} / ${formatTokens(context.max)} tok (${percent}%)`;

  const product = "Ghost Code";
  // Older callers/tests may omit mood; the live runtime always supplies it.
  const mood = info?.mood ? (MOOD_META[normalizeMood(info.mood)] ?? MOOD_META[DEFAULT_MOOD]) : null;
  const leftLen = product.length + 3 + mode.label.length + (mood ? 3 + mood.label.length : 0);
  const gitLabel = formatGitLabel(git);
  let gitVisible = Boolean(gitLabel);
  let modelLabel = model;

  const rightLen = (visible) => (visible ? gitLabel.length + 3 : 0) + modelLabel.length + 3 + tokenLabel.length;
  const fits = (visible) => leftLen + 1 + rightLen(visible) <= W;

  if (!fits(gitVisible)) gitVisible = false;
  if (!fits(false)) {
    const budget = W - leftLen - 1 - 3 - tokenLabel.length;
    modelLabel = clip(modelLabel, Math.max(4, budget));
  }
  if (!fits(false)) {
    // Extremely narrow terminal: let Ink truncate the model + token tail naturally.
  }

  const rightWidth = rightLen(gitVisible);
  const pad = Math.max(1, W - leftLen - rightWidth);

  // Dirty marker inside `git:(...)`: split so the `*` can be amber.
  let gitBranch = "";
  let gitDirty = false;
  let gitPrefix = "";
  let gitSuffix = "";
  if (gitVisible && gitLabel) {
    gitPrefix = gitLabel.slice(0, gitLabel.length - 1); // "git:(main" or "git:(main*"
    gitSuffix = ")";
    if (git.dirty) {
      gitDirty = true;
      gitBranch = gitPrefix.slice(0, -1);
    } else {
      gitBranch = gitPrefix;
    }
  }

  // Every child is a keyed element so React never warns about list children.
  const parts = [
    html`<${Text} key="product" color=${PALETTE.bright} bold>${product}</${Text}>`,
    html`<${Text} key="sep-left" color=${PALETTE.subtle}> · </${Text}>`,
    html`<${Text} key="mode" color=${mode.color}>${mode.label}</${Text}>`,
  ];
  if (mood) {
    parts.push(
      html`<${Text} key="sep-mood" color=${PALETTE.subtle}> · </${Text}>`,
      html`<${Text} key="mood" color=${MOOD_COLORS[mood.id] ?? PALETTE.accent}>${mood.label}</${Text}>`,
    );
  }
  parts.push(html`<${Text} key="pad">${" ".repeat(pad)}</${Text}>`);
  if (gitVisible) {
    parts.push(html`<${Text} key="git-branch" color=${PALETTE.blue}>${gitBranch}</${Text}>`);
    if (gitDirty) parts.push(html`<${Text} key="git-dirty" color=${PALETTE.amber} bold>*</${Text}>`);
    parts.push(html`<${Text} key="git-suffix" color=${PALETTE.blue}>${gitSuffix}</${Text}>`);
    parts.push(html`<${Text} key="git-sep" color=${PALETTE.subtle}> · </${Text}>`);
  }
  parts.push(html`<${Text} key="model" color=${PALETTE.cyan}>${modelLabel}</${Text}>`);
  parts.push(html`<${Text} key="sep-right" color=${PALETTE.subtle}> · </${Text}>`);
  parts.push(html`<${Text} key="tokens" color=${contextColor}>${tokenLabel}</${Text}>`);

  return html`<${Text} wrap="truncate-end">${parts}</${Text}>`;
}

export default StatusBar;
