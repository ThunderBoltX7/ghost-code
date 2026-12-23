/**
 * Setup.js — first-run welcome screen and the `/config` menu.
 *
 * Each step is either a filterable list or a text field. Onboarding walks
 * through all of them; `/config` opens a menu and runs only the chosen ones,
 * saving after each change.
 */
import React, { useEffect, useReducer, useRef } from "react";
import { Box, Text, useInput } from "ink";
import { html, PALETTE, GLYPH, MODE_META, clip } from "./html.js";
import { DEFAULT_MODELS, PROVIDER_ENV_VARS, isLocalEndpoint } from "../core/runtime.js";
import { cleanName } from "../core/config.js";
import { DEFAULT_MOOD, MOOD_META, MOOD_ORDER, cleanMoodInstructions, normalizeMood } from "../core/mood.js";

const CUSTOM = "openai-compatible";
const ROWS = 8;

const PROVIDERS = [
  ["openrouter", "OpenRouter"],
  ["openai", "OpenAI"],
  ["anthropic", "Anthropic"],
  ["google", "Google Gemini"],
  ["deepseek", "DeepSeek"],
  ["groq", "Groq"],
  ["mistral", "Mistral"],
  ["xai", "xAI"],
  [CUSTOM, "Custom endpoint (Ollama, LM Studio, vLLM…)"],
];

const THINKING = ["off", "low", "medium", "high"];

const MENU = [
  { value: "provider", label: "Provider, API key and model", steps: ["provider", "baseUrl", "apiKey", "model"] },
  { value: "model", label: "Model", steps: ["model"] },
  { value: "mode", label: "Agent mode", steps: ["mode"] },
  { value: "mood", label: "Agent mood (communication style)", steps: ["mood", "moodCustom"] },
  { value: "thinking", label: "Reasoning level", steps: ["thinking"] },
  { value: "name", label: "Your name", steps: ["name"] },
  { value: "close", label: "Close" },
];

const ONBOARDING = ["welcome", "name", "provider", "baseUrl", "apiKey", "model", "mode", "mood", "moodCustom", "thinking", "done"];

const mask = (key) => (key.length <= 8 ? "•".repeat(key.length) : `${"•".repeat(12)}${key.slice(-4)}`);

/** Model ids offered for a provider; custom endpoints are asked directly. */
async function listModels(runtime, draft) {
  if (draft.provider !== CUSTOM) {
    const ids = (runtime.models?.getModels?.(draft.provider) ?? []).map((m) => m.id);
    const preferred = DEFAULT_MODELS[draft.provider];
    return preferred ? [preferred, ...ids.filter((id) => id !== preferred)] : ids;
  }
  const key = draft.apiKeys?.[CUSTOM];
  const response = await fetch(`${draft.baseUrl}/models`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return [];
  const body = await response.json();
  return (body.data ?? []).map((m) => m.id).filter(Boolean);
}

export function Setup({ runtime, onboarding = false, onSave, onClose, width = 80 }) {
  const [, rerender] = useReducer((n) => n + 1, 0);
  // Keys can arrive faster than renders, so the live state is kept in a ref.
  const ref = useRef(null);
  if (!ref.current) {
    const saved = runtime.saved ?? {};
    ref.current = {
      draft: {
        ...saved,
        apiKeys: { ...saved.apiKeys },
        provider: runtime.model?.provider ?? saved.provider,
        model: runtime.model?.id ?? saved.model,
        baseUrl: saved.baseUrl ?? (runtime.model?.provider === CUSTOM ? runtime.model.baseUrl : undefined),
        mode: runtime.gate?.mode ?? saved.mode ?? "ask",
        mood: normalizeMood(saved.mood ?? runtime.mood ?? DEFAULT_MOOD),
        moodCustom: saved.moodCustom ?? runtime.moodCustom ?? "",
        thinking: saved.thinking ?? "medium",
      },
      steps: onboarding ? ONBOARDING : null,
      at: 0,
      text: "",
      index: 0,
      models: [],
      loading: false,
      error: "",
      status: "",
      busy: false,
    };
  }
  const state = ref.current;
  const { draft } = state;
  const step = state.steps ? state.steps[state.at] : "menu";

  const enter = (patch) => {
    Object.assign(state, { text: "", index: 0, error: "" }, patch);
    const next = state.steps ? state.steps[state.at] : "menu";
    if (next === "provider") state.index = Math.max(0, PROVIDERS.findIndex(([id]) => id === draft.provider));
    if (next === "name") state.text = draft.name ?? "";
    if (next === "baseUrl") state.text = draft.baseUrl ?? "http://localhost:11434/v1";
    if (next === "mode") state.index = Math.max(0, ["ask", "auto", "plan"].indexOf(draft.mode));
    if (next === "mood") state.index = Math.max(0, MOOD_ORDER.indexOf(draft.mood));
    if (next === "moodCustom") state.text = draft.moodCustom ?? "";
    if (next === "thinking") state.index = Math.max(0, THINKING.indexOf(draft.thinking));
    rerender();
  };

  // Load the model list whenever the model step opens.
  useEffect(() => {
    if (step !== "model") return undefined;
    let alive = true;
    state.loading = true;
    state.models = [];
    rerender();
    listModels(runtime, draft)
      .catch(() => [])
      .then((models) => {
        if (!alive) return;
        state.models = models;
        state.loading = false;
        rerender();
      });
    return () => {
      alive = false;
    };
  }, [step]);

  const options = () => {
    if (step === "welcome") return [{ value: "start", label: "Get started" }, { value: "skip", label: "Skip for now" }];
    if (step === "menu") return MENU;
    if (step === "provider") return PROVIDERS.map(([value, label]) => ({ value, label }));
    if (step === "mode") return ["ask", "auto", "plan"].map((value) => ({ value, label: MODE_META[value].hint }));
    if (step === "mood") return MOOD_ORDER.map((value) => ({ value, label: `${MOOD_META[value].name} — ${MOOD_META[value].description}` }));
    if (step === "thinking") return THINKING.map((value) => ({ value, label: value }));
    if (step === "done") return [{ value: "finish", label: "Start coding" }];
    if (step === "model") {
      const typed = state.text.trim();
      const query = typed.toLowerCase();
      const found = state.models.filter((id) => id.toLowerCase().includes(query)).map((id) => ({ value: id, label: id }));
      if (typed && !state.models.includes(typed)) found.push({ value: typed, label: `Use custom model "${typed}"` });
      return found;
    }
    return null; // text field
  };

  const save = async () => {
    state.busy = true;
    rerender();
    try {
      await onSave({ ...draft, onboarded: true });
      state.status = "Saved.";
      return true;
    } catch (error) {
      state.error = error?.message ?? String(error);
      return false;
    } finally {
      state.busy = false;
      rerender();
    }
  };

  const advance = async () => {
    let at = state.at + 1;
    // Skip steps that only apply to the current choice (custom endpoint URL,
    // custom mood instructions), so enter() always lands on a real step.
    while (
      at < state.steps.length &&
      ((state.steps[at] === "baseUrl" && draft.provider !== CUSTOM) ||
        (state.steps[at] === "moodCustom" && draft.mood !== "custom"))
    ) {
      at += 1;
    }
    // Onboarding saves before the summary; `/config` saves at the end of a flow.
    if (onboarding ? state.steps[at] === "done" : at >= state.steps.length) {
      if (!(await save())) return;
      if (!onboarding) return enter({ steps: null, at: 0 });
    }
    enter({ at });
  };

  const back = () => {
    if (!state.steps) return onClose();
    let at = state.at - 1;
    while (
      at >= 0 &&
      ((state.steps[at] === "baseUrl" && draft.provider !== CUSTOM) ||
        (state.steps[at] === "moodCustom" && draft.mood !== "custom"))
    ) {
      at -= 1;
    }
    if (at >= 0) return enter({ at });
    if (onboarding) return finishSkipped();
    // Leaving a flow discards its unsaved edits.
    Object.assign(draft, runtime.saved ?? {}, { apiKeys: { ...runtime.saved?.apiKeys } });
    draft.provider = runtime.model?.provider;
    draft.model = runtime.model?.id;
    return enter({ steps: null, at: 0 });
  };

  // Skipping only records that the welcome screen was seen.
  const finishSkipped = async () => {
    try {
      await onSave({ ...runtime.saved, onboarded: true }, { apply: false });
    } catch {
      // Not being able to save only means the screen shows again next time.
    }
    onClose();
  };

  const choose = async (value) => {
    state.status = "";
    if (step === "welcome") return value === "skip" ? finishSkipped() : advance();
    if (step === "menu") {
      const item = MENU.find((m) => m.value === value);
      return item.steps ? enter({ steps: item.steps, at: 0 }) : onClose();
    }
    if (step === "done") return onClose();
    if (step === "provider" && value !== draft.provider) draft.model = undefined;
    draft[step] = value;
    return advance();
  };

  const submitText = () => {
    const text = state.text.trim();
    if (step === "name") {
      draft.name = cleanName(text);
      return advance();
    }
    if (step === "moodCustom") {
      const custom = cleanMoodInstructions(text);
      if (!custom) {
        state.error = "Write at least one instruction for the custom mood (Esc to go back).";
        return rerender();
      }
      draft.moodCustom = custom;
      draft.mood = "custom";
      return advance();
    }
    if (step === "baseUrl") {
      const url = text.replace(/\/+$/, "");
      if (!/^https?:\/\/[^\s/]+/i.test(url)) {
        state.error = "Enter a URL starting with http:// or https://";
        return rerender();
      }
      // Never carry a key over to a different server.
      if (url !== draft.baseUrl) delete draft.apiKeys[CUSTOM];
      draft.baseUrl = url;
      return advance();
    }
    // API key
    const key = text.replace(/\s+/g, "");
    if (key) draft.apiKeys[draft.provider] = key;
    else if (!draft.apiKeys[draft.provider] && !envKey() && draft.provider !== CUSTOM && !isLocalEndpoint(draft.baseUrl)) {
      state.error = "An API key is needed for this provider (Esc to go back).";
      return rerender();
    }
    return advance();
  };

  const envKey = () => (PROVIDER_ENV_VARS[draft.provider] ?? []).find((name) => runtime.env?.[name]);

  useInput((input, key) => {
    if (state.busy || (key.ctrl && input === "c")) return;
    if (key.escape) return void back();
    const list = options();
    if (list) {
      if (key.upArrow || key.downArrow) {
        const count = Math.max(1, list.length);
        state.index = (state.index + (key.upArrow ? -1 : 1) + count) % count;
        return rerender();
      }
      if (key.return) {
        const picked = list[Math.min(state.index, list.length - 1)];
        return picked ? void choose(picked.value) : undefined;
      }
      if (step !== "model") return;
    } else if (key.return) {
      return void submitText();
    }
    if (key.backspace || key.delete) state.text = state.text.slice(0, -1);
    else if (key.ctrl && input === "u") state.text = "";
    else if (input && !key.ctrl && !key.meta && !key.tab) state.text += input.replace(/[\u0000-\u001f\u007f]|\[20[01]~/g, "");
    else return;
    state.index = 0;
    state.error = "";
    rerender();
  });

  const moodName = () => (MOOD_META[normalizeMood(draft.mood)] ?? MOOD_META[DEFAULT_MOOD]).name;
  const titles = {
    welcome: "Welcome to Ghost Code",
    menu: "Settings",
    name: "What should I call you?",
    provider: "Choose your provider",
    baseUrl: "Endpoint URL",
    apiKey: `Paste your ${draft.provider} API key`,
    model: "Choose a model, or type any model id",
    mode: "How should the agent work?",
    mood: "How should the agent talk to you?",
    moodCustom: "Custom communication instructions",
    thinking: "Reasoning level (used by reasoning models)",
    done: `All set${draft.name ? `, ${draft.name}` : ""}!`,
  };
  const notes = {
    welcome: "A terminal coding agent. Setup takes about a minute.",
    menu: `${draft.provider} · ${draft.model ?? "no model"} · ${draft.mode} mode · ${moodName()} mood`,
    mood: "Changes how the agent talks only — tools, permissions, safety and project rules stay the same.",
    moodCustom: "Tone, verbosity and how much explanation you want. Style only — core behavior stays the same.",
    name: "Optional. Press Enter to skip.",
    apiKey: draft.apiKeys[draft.provider]
      ? `Enter keeps the saved key ${mask(draft.apiKeys[draft.provider])}`
      : envKey()
        ? `Enter uses ${envKey()} from your environment`
        : draft.provider === CUSTOM
          ? "Press Enter if your server needs no key."
          : "Stored on this computer in ~/.ghost-code/config.json",
    done: `${draft.provider} · ${draft.model} · ${draft.mode} mode · ${moodName()} mood. Change anytime with /config or /mood.`,
  };

  const list = options();
  const index = list ? Math.min(state.index, Math.max(0, list.length - 1)) : 0;
  const start = list ? Math.max(0, Math.min(index - 3, list.length - ROWS)) : 0;
  const field = step === "apiKey" ? mask(state.text) : state.text;

  return html`
    <${Box} flexDirection="column" marginTop=${1} borderStyle="round" borderColor=${PALETTE.accent} paddingX=${1} width=${Math.min(width, 84)}>
      <${Text} color=${PALETTE.bright} bold>${titles[step]}</${Text}>
      ${notes[step] ? html`<${Text} color=${PALETTE.muted}>${notes[step]}</${Text}>` : null}
      ${!list || step === "model"
        ? html`<${Text} wrap="truncate-start"><${Text} color=${PALETTE.accent}>${GLYPH.prompt} </${Text}>${field}<${Text} inverse> </${Text}></${Text}>`
        : null}
      ${list
        ? list.slice(start, start + ROWS).map(
            (item, i) => html`<${Text} key=${item.value} wrap="truncate-end" color=${start + i === index ? PALETTE.accent : PALETTE.text}>${start + i === index ? `${GLYPH.select} ` : "  "}${clip(item.label, Math.max(16, Math.min(width, 84) - 8))}</${Text}>`,
          )
        : null}
      ${step === "model" && state.loading ? html`<${Text} color=${PALETTE.dim}>Loading models…</${Text}>` : null}
      ${state.error ? html`<${Text} color=${PALETTE.red}>${state.error}</${Text}>` : null}
      ${state.status && step === "menu" ? html`<${Text} color=${PALETTE.green}>${state.status}</${Text}>` : null}
      <${Text} color=${PALETTE.dim}>${list ? "↑↓ select · " : ""}Enter confirm · Esc ${step === "menu" ? "close" : "back"}</${Text}>
    </${Box}>
  `;
}
