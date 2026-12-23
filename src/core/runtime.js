/**
 * runtime.js — Pi runtime for Ghost Code.
 *
 * Wraps @earendil-works/pi-agent-core (Agent) wired to @earendil-works/pi-ai.
 * Handles multi-provider model routing (built-in catalog + any OpenAI-compatible
 * endpoint via --base-url / OPENAI_BASE_URL), mid-run steering, JSONL session
 * persistence, checkpoints and `/compact` context compaction.
 *
 * The runtime is UI-agnostic: it emits plain events that the Ink app reduces
 * into scrollback + live regions.
 */
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { Agent } from "@earendil-works/pi-agent-core";
import { createProvider, createModels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import * as openaiCompletions from "@earendil-works/pi-ai/api/openai-completions";
import { createTools, PermissionGate, MODES, DEFAULT_BASH_TIMEOUT_MS, normalizeMode, displayPath, makeUnifiedPatch } from "./tools.js";
import { CheckpointManager, newTurnId } from "./checkpoints.js";
import {
  SessionStore,
  buildMessagesFromEntries,
  addUsage,
  emptyUsage,
  shellContextText,
  projectHash,
  previewText,
  compactionBlockText,
  listSessions,
} from "./session.js";
import { loadProjectContext } from "./project.js";
import { loadConfig, cleanName } from "./config.js";
import { DEFAULT_MOOD, applyMoodToPrompt, cleanMoodInstructions, effectiveMood, moodId, normalizeMood } from "./mood.js";

export const DEFAULT_MODELS = {
  openai: "gpt-4o",
  anthropic: "claude-sonnet-4-6",
  google: "gemini-2.5-pro",
  deepseek: "deepseek-v4-pro",
  groq: "qwen/qwen3.8-27b",
  openrouter: "anthropic/claude-sonnet-4.6",
  mistral: "codestral-latest",
  xai: "grok-4.5",
};

export const PROVIDER_ENV_VARS = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  groq: ["GROQ_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  xai: ["XAI_API_KEY"],
};

const PROVIDER_ORDER = ["openai", "anthropic", "google", "deepseek", "groq", "openrouter", "mistral", "xai"];
const CUSTOM_PROVIDER_ID = "openai-compatible";

const COMPACTION_SYSTEM_PROMPT = [
  "You compress coding-agent conversations into dense handoff summaries.",
  "Preserve: the user's goals and constraints, decisions made, concrete findings, file paths, symbols, commands and their results, errors, and open work.",
  "Omit: conversational filler, repeated tool output, and raw file contents.",
  "Write plain text with short headed sections. Be specific and factual. Never invent anything that is not in the transcript.",
].join("\n");

/**
 * Guidance appended (for the model only) to tool results whose arguments were
 * rejected before execution — typically a tool call cut off by the model's
 * output token limit. It is injected by `transformContext` so the stored
 * transcript and session log stay untouched.
 */
const TRUNCATED_TOOL_ARGS_HINT =
  "[Ghost hint] The arguments above were rejected (invalid JSON or missing fields). This usually means the reply hit the model's output token limit mid-call. Do not resend the same oversized call: split large files into smaller `write`/`edit` steps (or generate the file with a script via `bash`), then continue.";

function looksLikeToolArgsError(text) {
  const trimmed = String(text ?? "").trimStart();
  if (!trimmed || trimmed.includes("[Ghost hint]")) return false;
  return trimmed.startsWith("Invalid arguments for tool ") || trimmed.startsWith("Validation failed for tool ");
}

/**
 * True when an assistant message stopped because it ran out of output tokens.
 * `stopReason === "length"` is the direct signal; OpenRouter (and some other
 * providers) report a truncated reply as `tool_calls`/`stop` instead and only
 * expose the cut in `rawStopReason` (e.g. "tool_calls.length").
 */
export function isOutputLimitStop(message) {
  if (!message) return false;
  if (message.stopReason === "length") return true;
  const raw = String(message.rawStopReason ?? "").toLowerCase();
  if (!raw) return false;
  return /(^|[._])length$/.test(raw) || /max_(output_|completion_)?tokens/.test(raw);
}

export function isLocalEndpoint(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return ["localhost", "127.0.0.1", "0.0.0.0", "::1", "host.docker.internal"].includes(host) || host.endsWith(".local");
  } catch {
    return false;
  }
}

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part) return "";
      if (part.type === "text") return part.text ?? "";
      if (part.type === "thinking") return part.thinking ?? "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function createCustomApiKeyAuth(envNames, baseUrl, explicitKey = null) {
  return {
    name: "API key",
    resolve: async ({ ctx, credential }) => {
      if (credential?.key) return { auth: { apiKey: credential.key }, source: "stored credential" };
      // `--api-key` always wins over ambient environment variables.
      const explicit = typeof explicitKey === "function" ? explicitKey() : explicitKey;
      if (explicit) return { auth: { apiKey: explicit }, source: "--api-key" };
      for (const name of envNames) {
        const value = await ctx.env(name);
        if (value) return { auth: { apiKey: value }, source: name };
      }
      if (isLocalEndpoint(baseUrl)) return { auth: { apiKey: "local" }, source: "local endpoint (no key required)" };
      return undefined;
    },
  };
}

function modeSystemNote(mode, previous) {
  if (mode === "plan") {
    return "MODE CHANGE: the user switched to PLAN MODE. You may only explore with read, grep, ls and read-only bash. write, edit and mutating bash are blocked automatically. Produce a concrete implementation plan instead of making changes.";
  }
  if (mode === "auto") {
    return "MODE CHANGE: the user switched to AUTO-ACCEPT mode. write, edit and bash calls now run without asking for confirmation. Stay careful and verify your changes.";
  }
  if (previous === "plan") {
    return "MODE CHANGE: the user left PLAN MODE and returned to ASK MODE. You may now propose and make changes; write, edit and bash will ask the user for approval.";
  }
  return "MODE CHANGE: the user switched to ASK MODE. write, edit and bash calls require explicit user approval before they run.";
}

export class GhostRuntime {
  /**
   * @param {object} options
   * @param {string} [options.cwd]
   * @param {string} [options.model]
   * @param {string} [options.provider]
   * @param {string} [options.baseUrl]
   * @param {string} [options.apiKey]
   * @param {string} [options.mode]
   * @param {string} [options.thinking]
   * @param {string} [options.mood]
   * @param {string} [options.moodCustom]
   * @param {boolean} [options.continueLatest]
   * @param {string} [options.sessionId]
   * @param {string} [options.home]
   * @param {Map<string,string>} [options.env] Extra environment variables for resolution.
   * @param {boolean} [options.autoCompact]
   */
  constructor(options = {}) {
    this.options = options;
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.home = options.home ?? os.homedir();
    this.env = { ...process.env, ...(options.env ? Object.fromEntries(options.env) : {}) };
    this.autoCompact = options.autoCompact !== false;
    this.listeners = new Set();
    this.running = false;
    this.currentTurnId = null;
    this.lastContextTokens = 0;
    this.contextOverhead = 0;
    this.usage = emptyUsage();
    this.context = null;
    this.session = null;
    this.agent = null;
    this.model = null;
    this.models = null;
    this.mood = DEFAULT_MOOD;
    this.moodCustom = "";
    this._customEndpoints = new Map();
    this._pendingModeNote = null;
    this._initialized = false;
    this._lastSummaryUsage = null;
  }

  /** Create and initialize a runtime. */
  static async create(options = {}) {
    const runtime = new GhostRuntime(options);
    await runtime.init();
    return runtime;
  }

  /* ------------------------------ events -------------------------------- */

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type, payload = {}) {
    const event = { type, ...payload };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        // Listener errors are reported but never allowed to break the agent loop.
        if (process.env.GHOST_DEBUG) console.error("[ghost] listener error:", error);
      }
    }
  }

  /* ------------------------------- init --------------------------------- */

  async init() {
    this.models = builtinModels();
    this.saved = await loadConfig(this.home);
    this.mode = normalizeMode(this.options.mode ?? this.saved.mode ?? "ask");
    this.mood = normalizeMood(this.options.mood ?? this.saved.mood ?? DEFAULT_MOOD);
    this.moodCustom = cleanMoodInstructions(this.options.moodCustom ?? this.saved.moodCustom ?? "");
    this.mood = effectiveMood(this.mood, this.moodCustom);

    await this._initSession();
    this.context = await this._loadContext(this.mode);

    this.checkpoints = new CheckpointManager({
      cwd: this.cwd,
      rootDir: path.join(this.home, ".ghost-code", "checkpoints", projectHash(this.cwd)),
    });

    this.gate = new PermissionGate({
      mode: this.mode,
      onRequest: (request) => this.emit("permission_request", { request }),
      onModeChange: (next) => this._onModeChanged(next),
    });

    const { tools } = createTools({
      cwd: this.cwd,
      gate: this.gate,
      checkpoints: this.checkpoints,
      bashTimeoutMs: parsePositiveInt(this.env.GHOST_BASH_TIMEOUT ? Number(this.env.GHOST_BASH_TIMEOUT) * 1000 : null, DEFAULT_BASH_TIMEOUT_MS),
    });
    this.tools = tools;

    this.model = this._applyOutputLimitOverride(this._resolveInitialModel());

    const replay = buildMessagesFromEntries(this.session.entries);
    this.usage = replay.usageTotals;
    this.lastContextTokens = this._estimateTokens(replay.messages);

    this.agent = new Agent({
      initialState: {
        systemPrompt: this.context.systemPrompt,
        model: this.model,
        thinkingLevel: this._initialThinkingLevel(),
        tools,
        messages: replay.messages,
      },
      streamFn: (model, context, streamOptions) => this.models.streamSimple(model, context, this._withApiKey(model, streamOptions)),
      transformContext: async (messages) => this._transformContext(messages),
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      toolExecution: "sequential",
      sessionId: this.session.sessionId,
      onPayload: (payload) => payload,
    });

    this.agent.subscribe((event) => this._onAgentEvent(event));

    // Restore session-level overrides (model + mode) recorded after the header.
    for (const entry of this.session.entries) {
      if (entry.type === "mode" && entry.mode) {
        this.gate.mode = normalizeMode(entry.mode);
        this.mode = this.gate.mode;
      }
    }
    for (let i = this.session.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.session.entries[i];
      if (entry.type === "model" && entry.model) {
        try {
          this._applyModelSpec(entry.provider && entry.provider !== this.model.provider ? `${entry.provider}/${entry.model}` : entry.model, { silent: true });
        } catch {
          // The stored model may require credentials that are not configured anymore.
        }
        break;
      }
    }

    this._lastMode = this.mode;
    // Refresh git state and emit the initial snapshot.
    this._initialized = true;
    this.emit("state", { state: this.describeState() });
  }

  async _initSession() {
    this.session = new SessionStore({ cwd: this.cwd, home: this.home });
    const requested = this.options.sessionId;
    if (requested) {
      await this.session.load(requested);
      return;
    }
    if (this.options.continueLatest) {
      const sessions = await this.session.list();
      if (sessions.length > 0) {
        try {
          await this.session.load(sessions[0].id);
          return;
        } catch {
          // Unreadable newest session — fall through and start a fresh one.
        }
      }
    }
    await this.session.create({ model: this._modelLabelForHeader() });
  }

  _modelLabelForHeader() {
    const spec = this.options.model || this.env.GHOST_MODEL || this.saved.model || "";
    if (spec) return spec;
    const provider = this.options.provider || this.saved.provider || this._detectProvider();
    return DEFAULT_MODELS[provider] ?? null;
  }

  _detectProvider() {
    for (const provider of PROVIDER_ORDER) {
      const vars = PROVIDER_ENV_VARS[provider] ?? [];
      if (vars.some((name) => this.env[name])) return provider;
    }
    return "openai";
  }

  /* --------------------------- model resolution ------------------------- */

  /**
   * Register or update an OpenAI-compatible endpoint provider and add a model
   * descriptor to its catalog. pi-ai snapshots a provider's model list at
   * creation time, so the provider is rebuilt whenever the catalog changes.
   */
  _registerCustomModel(spec) {
    const { providerId, baseUrl, apiKeyEnvNames, id } = spec;
    let endpoint = this._customEndpoints.get(providerId);
    if (!endpoint || endpoint.baseUrl !== baseUrl) {
      endpoint = {
        providerId,
        baseUrl,
        apiKeyEnvNames,
        auth: createCustomApiKeyAuth(apiKeyEnvNames, baseUrl, () => this._apiKeyFor({ provider: providerId, baseUrl })),
        models: [],
      };
      this._customEndpoints.set(providerId, endpoint);
    }
    const existing = endpoint.models.find((m) => m.id === id);
    if (existing) return existing;

    const descriptor = {
      id,
      name: spec.name ?? id,
      api: "openai-completions",
      provider: providerId,
      baseUrl,
      reasoning: Boolean(spec.reasoning),
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: spec.contextWindow ?? parsePositiveInt(this.env.GHOST_CONTEXT_WINDOW, 128_000),
      maxTokens: spec.maxTokens ?? parsePositiveInt(this.env.GHOST_MAX_TOKENS, 8192),
    };
    endpoint.models.push(descriptor);

    const provider = createProvider({
      id: providerId,
      name: providerId === CUSTOM_PROVIDER_ID ? "OpenAI-compatible endpoint" : providerId,
      baseUrl,
      auth: { apiKey: endpoint.auth },
      models: [...endpoint.models],
      api: { "openai-completions": openaiCompletions },
    });
    this.models.setProvider(provider);
    return descriptor;
  }

  _initialThinkingLevel() {
    const saved = this.model?.reasoning ? this.saved.thinking : undefined;
    const requested = String(this.options.thinking ?? saved ?? "").toLowerCase();
    if (["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(requested)) return requested;
    return this.model?.reasoning ? "medium" : "off";
  }

  _resolveInitialModel() {
    // Precedence: command line, then saved settings, then environment detection.
    const flagProvider = this.options.provider ? String(this.options.provider).toLowerCase() : null;
    const useSaved = !this.options.baseUrl && this.saved.provider && (!flagProvider || flagProvider === this.saved.provider);
    const saved = useSaved ? this.saved : {};
    const explicitProvider = flagProvider || saved.provider || null;
    const explicitModel = this.options.model || this.env.GHOST_MODEL || saved.model || null;
    const explicitBaseUrl = this.options.baseUrl || (saved.provider === CUSTOM_PROVIDER_ID ? saved.baseUrl : null);
    const envBaseUrl = useSaved ? null : this.env.OPENAI_BASE_URL || null;
    const useCustom = Boolean(explicitBaseUrl) || (Boolean(envBaseUrl) && (!explicitProvider || explicitProvider === "openai" || explicitProvider === CUSTOM_PROVIDER_ID));

    if (useCustom) return this._resolveCustomEndpoint({ providerId: explicitProvider, modelId: explicitModel, baseUrl: explicitBaseUrl || envBaseUrl });

    const provider = explicitProvider || this._detectProvider();
    const providerKnown = this.models.getProvider(provider) !== undefined;
    if (!providerKnown) {
      const known = this.models
        .getProviders()
        .map((p) => p.id)
        .filter((id) => !id.includes("image"))
        .slice(0, 24)
        .join(", ");
      throw new Error(`Unknown provider "${provider}". Known providers include: ${known}. For a custom OpenAI-compatible endpoint use --base-url.`);
    }

    const modelId = explicitModel || DEFAULT_MODELS[provider] || this.models.getModels(provider)[0]?.id;
    let model = this.models.getModel(provider, modelId);

    if (!model && !explicitProvider) {
      // The model may belong to another provider in the catalog.
      const elsewhere = this.models.getProviders().flatMap((p) => p.getModels()).find((m) => m.id === modelId);
      if (elsewhere) model = elsewhere;
    }
    if (!model) {
      model = this._synthesizeModelForProvider(provider, modelId);
    }
    return model;
  }

  _resolveCustomEndpoint({ providerId, modelId, baseUrl }) {
    const finalProvider = providerId && !["openai", "custom", CUSTOM_PROVIDER_ID].includes(providerId) ? providerId : CUSTOM_PROVIDER_ID;
    const resolvedBase = String(baseUrl).replace(/\/+$/, "");
    const apiKeyEnvNames = ["GHOST_API_KEY", ...(PROVIDER_ENV_VARS[finalProvider] ?? []), "OPENAI_API_KEY"];
    const finalModelId = modelId || DEFAULT_MODELS[finalProvider] || DEFAULT_MODELS.openai;
    const reasoning = /^(1|true|yes|on)$/i.test(String(this.env.GHOST_REASONING ?? ""));
    return this._registerCustomModel({
      providerId: finalProvider,
      baseUrl: resolvedBase,
      apiKeyEnvNames: [...new Set(apiKeyEnvNames)],
      id: finalModelId,
      reasoning,
    });
  }

  _synthesizeModelForProvider(providerId, modelId) {
    const provider = this.models.getProvider(providerId);
    const template = provider?.getModels?.()[0];
    if (!template) throw new Error(`No models are available for provider "${providerId}".`);
    return {
      id: modelId,
      name: modelId,
      api: template.api,
      provider: providerId,
      baseUrl: provider.baseUrl ?? template.baseUrl,
      reasoning: false,
      input: template.input ?? ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: parsePositiveInt(this.env.GHOST_CONTEXT_WINDOW, template.contextWindow ?? 128_000),
      maxTokens: parsePositiveInt(this.env.GHOST_MAX_TOKENS, Math.min(template.maxTokens ?? 8192, 16384)),
    };
  }

  /**
   * Hot-swap the model mid-session. Accepts "model", "provider/model", or a
   * bare id. Unknown ids on the current provider (or custom endpoint) are
   * synthesized so any model the endpoint serves can be used.
   *
   * @param {string} spec
   * @param {{ silent?: boolean }} [options]
   */
  setModel(spec, { silent = false } = {}) {
    const model = this._applyModelSpec(spec, { silent });
    if (!silent) {
      this.session.append("model", { model: model.id, provider: model.provider });
      this.emit("model_changed", { model });
      this.emit("state", { state: this.describeState() });
    }
    return model;
  }

  _applyModelSpec(rawSpec, { silent = false } = {}) {
    const spec = String(rawSpec ?? "").trim();
    if (!spec) throw new Error("Usage: /model <name|provider/name>");
    const current = this.model;

    // 1. Same provider catalog lookup (covers openrouter ids that contain "/").
    const currentProviderModels = this.models.getProvider(current.provider)?.getModels?.() ?? [];
    let next = currentProviderModels.find((m) => m.id === spec);

    // 2. provider/model.
    if (!next && spec.includes("/")) {
      const slash = spec.indexOf("/");
      const maybeProvider = spec.slice(0, slash).toLowerCase();
      const maybeModel = spec.slice(slash + 1);
      if (this.models.getProvider(maybeProvider)) {
        next = this.models.getModel(maybeProvider, maybeModel);
        if (!next) {
          const template = this.models.getModels(maybeProvider)[0];
          if (template) next = this._synthesizeModelForProvider(maybeProvider, maybeModel);
        }
      }
    }

    // 3. Search every provider in the catalog.
    if (!next) {
      next = this.models.getProviders().flatMap((p) => p.getModels()).find((m) => m.id === spec);
    }

    // 4. Unknown id: support any model served by the current provider/endpoint.
    if (!next) {
      const endpoint = this._customEndpoints.get(current.provider);
      if (endpoint) {
        next = this._registerCustomModel({
          providerId: endpoint.providerId,
          baseUrl: endpoint.baseUrl,
          apiKeyEnvNames: endpoint.apiKeyEnvNames,
          id: spec,
          reasoning: current.reasoning,
        });
      } else if (this.models.getProvider(current.provider)) {
        next = this._synthesizeModelForProvider(current.provider, spec);
      } else {
        throw new Error(`Unknown model "${spec}". Use /model to see available models.`);
      }
    }

    next = this._applyOutputLimitOverride(next);
    this.model = next;
    this.agent.state.model = next;
    if (next.reasoning && this.agent.state.thinkingLevel === "off") this.agent.state.thinkingLevel = "medium";
    if (!next.reasoning && this.agent.state.thinkingLevel !== "off") this.agent.state.thinkingLevel = "off";
    this.lastContextTokens = Math.min(this.lastContextTokens, next.contextWindow || this.lastContextTokens);
    if (!silent) this.emit("state", { state: this.describeState() });
    return next;
  }

  /* ----------------------------- settings ------------------------------- */

  /** API key for a model: --api-key, then the saved key, then GHOST_API_KEY. */
  _apiKeyFor(model) {
    if (this.options.apiKey) return this.options.apiKey;
    const saved = this.saved ?? {};
    // A key saved for a custom endpoint is only sent to that endpoint.
    const sameServer = model.provider !== CUSTOM_PROVIDER_ID || model.baseUrl === saved.baseUrl;
    return (sameServer && saved.apiKeys?.[model.provider]) || this.env.GHOST_API_KEY || null;
  }

  _withApiKey(model, options = {}) {
    const apiKey = this._apiKeyFor(model);
    return apiKey ? { ...options, apiKey } : options;
  }

  /**
   * `GHOST_MAX_TOKENS` raises (or lowers) the output-token cap for any model.
   * Useful for routers like `openrouter/free` whose catalog entry advertises a
   * tiny 4096-token output limit that cuts off large `write` calls.
   */
  _applyOutputLimitOverride(model) {
    if (!model) return model;
    const limit = parsePositiveInt(this.env.GHOST_MAX_TOKENS, 0);
    if (!limit || model.maxTokens === limit) return model;
    return { ...model, maxTokens: limit };
  }

  /**
   * Context transform run before every request. Adds a model-only hint after a
   * tool call whose arguments were rejected before execution (usually because
   * the reply hit the output token limit and the JSON was cut off). The stored
   * messages and session log are left untouched.
   */
  _transformContext(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    // A parallel batch of tool calls ends the transcript with consecutive
    // toolResult messages; annotate every rejected call in that trailing run.
    let start = messages.length;
    while (start > 0 && messages[start - 1]?.role === "toolResult") start -= 1;
    if (start === messages.length) return messages;

    let changed = false;
    const next = messages.slice();
    for (let i = start; i < messages.length; i += 1) {
      const message = messages[i];
      if (!Array.isArray(message.content)) continue;
      if (!message.content.some((part) => part?.type === "text" && looksLikeToolArgsError(part.text))) continue;
      next[i] = { ...message, content: [...message.content, { type: "text", text: TRUNCATED_TOOL_ARGS_HINT }] };
      changed = true;
    }
    return changed ? next : messages;
  }

  async _loadContext(mode) {
    const context = await loadProjectContext({ cwd: this.cwd, mode });
    const name = cleanName(this.saved.name);
    if (name) context.systemPrompt += `\n\nThe user's name is ${name}.`;
    // Keep the core prompt intact and append the style layer separately, so a
    // mood can only change communication — never tools, permissions or rules.
    context.coreSystemPrompt = context.systemPrompt;
    context.systemPrompt = applyMoodToPrompt(context.coreSystemPrompt, { mood: this.mood, custom: this.moodCustom });
    return context;
  }

  /** Switch to newly saved settings without restarting. */
  async applyConfig(config) {
    if (this.running || this.agent.state.isStreaming) throw new Error("Cannot change settings while the agent is running.");
    const previous = {
      saved: this.saved,
      options: this.options,
      models: this.models,
      endpoints: this._customEndpoints,
      ghostModel: this.env.GHOST_MODEL,
      mood: this.mood,
      moodCustom: this.moodCustom,
    };
    this.saved = config;
    // Settings chosen in the app replace this run's command-line and environment choices.
    this.options = { ...this.options, model: undefined, provider: undefined, baseUrl: undefined, apiKey: undefined, thinking: undefined };
    delete this.env.GHOST_MODEL;
    this.models = builtinModels();
    this._customEndpoints = new Map();
    let model;
    try {
      model = this._applyOutputLimitOverride(this._resolveInitialModel());
    } catch (error) {
      Object.assign(this, {
        saved: previous.saved,
        options: previous.options,
        models: previous.models,
        _customEndpoints: previous.endpoints,
        mood: previous.mood,
        moodCustom: previous.moodCustom,
      });
      this.env.GHOST_MODEL = previous.ghostModel;
      throw error;
    }
    const changed = model.id !== this.model.id || model.provider !== this.model.provider;
    this.model = model;
    this.agent.state.model = model;
    this.agent.state.thinkingLevel = model.reasoning ? this._initialThinkingLevel() : "off";
    if (changed) this.session.append("model", { model: model.id, provider: model.provider });
    const previousMood = this.mood;
    if (config.mood !== undefined) this.mood = normalizeMood(config.mood);
    if (config.moodCustom !== undefined) this.moodCustom = cleanMoodInstructions(config.moodCustom);
    this.mood = effectiveMood(this.mood, this.moodCustom);
    if (config.mode) this.setMode(config.mode);
    await this.reloadProjectContext();
    if (previousMood !== this.mood) this.emit("mood", { mood: this.mood, moodCustom: this.moodCustom });
    this.emit("state", { state: this.describeState() });
  }

  /* ------------------------------ mode ---------------------------------- */

  setMode(mode) {
    const next = this.gate.setMode(mode);
    return next;
  }

  /* ------------------------------- mood --------------------------------- */

  /**
   * Change the communication style. Only the appended style section is rebuilt;
   * the core system prompt and every rule in it stay exactly the same.
   *
   * @param {string} mood friendly | senior | balanced | default | custom
   * @param {string} [custom] custom communication instructions
   */
  setMood(mood, custom) {
    if (this.running || this.agent?.state?.isStreaming) throw new Error("Cannot change the agent mood while it is running. Press Esc to interrupt first.");
    const id = moodId(mood);
    if (!id) throw new Error(`Unknown mood "${mood}". Choose friendly, senior, balanced or custom.`);
    const text = custom === undefined ? this.moodCustom : cleanMoodInstructions(custom);
    if (id === "custom" && !text) throw new Error("Custom mood needs instructions. Use /mood custom <instructions>.");
    this.mood = id;
    this.moodCustom = text;
    if (this.context?.coreSystemPrompt) {
      this.context = {
        ...this.context,
        systemPrompt: applyMoodToPrompt(this.context.coreSystemPrompt, { mood: this.mood, custom: this.moodCustom }),
      };
      this._refreshSystemMessage();
    }
    this.emit("mood", { mood: this.mood, moodCustom: this.moodCustom });
    this.emit("state", { state: this.describeState() });
    return { mood: this.mood, moodCustom: this.moodCustom };
  }

  cycleMode() {
    return this.gate.cycleMode();
  }

  _onModeChanged(next) {
    this.mode = next;
    this.session.append("mode", { mode: next });
    const note = modeSystemNote(next, this._lastMode);
    this._lastMode = next;
    if (this.agent && !this.agent.state.isStreaming) {
      try {
        this.agent.state.messages = [...this.agent.state.messages, { role: "system", content: note, timestamp: Date.now() }];
      } catch {
        // Appending an advisory note is best-effort.
      }
    }
    this.emit("mode", { mode: next });
    this.emit("state", { state: this.describeState() });
  }

  /* ----------------------------- run loop ------------------------------- */

  /**
   * Submit a user message. When the agent is busy the text is queued as a
   * steering message via `agent.steer()` and injected by Pi right after the
   * current tool call — the active run is never killed.
   *
   * @param {string} text
   * @param {{ attachments?: Array<{ path: string, content?: string, error?: string }> }} [options]
   */
  async runTurn(text, options = {}) {
    const displayText = String(text ?? "").trim();
    const attachments = options.attachments ?? [];
    if (!displayText && attachments.length === 0) return { ok: false, steered: false, reason: "empty" };

    const fullText = composeUserMessage(displayText, attachments);
    const attachmentPaths = attachments.map((a) => a.path);
    // A message sent during auto-compaction waits for it instead of starting a second run.
    if (this._compaction) await this._compaction.catch(() => undefined);
    const busy = this.running || this.agent.state.isStreaming;

    if (busy) {
      const message = { role: "user", content: fullText, timestamp: Date.now() };
      this.agent.steer(message);
      this.session.append("user", { text: displayText, fullText, attachments: attachmentPaths, steer: true });
      this.emit("user", { text: displayText, attachments: attachmentPaths, steer: true });
      this.emit("steer", { text: displayText });
      return { ok: true, steered: true };
    }

    if (this.autoCompact) {
      const usage = this.getContextUsage();
      const messageCount = this.agent.state.messages.length;
      if (usage.percent >= 92 && messageCount > 6) {
        this.emit("notice", { tone: "dim", text: `Context is ${usage.percent}% full — compacting automatically…` });
        try {
          this._compaction = this.compact({ auto: true });
          await this._compaction;
        } catch (error) {
          this.emit("notice", { tone: "warn", text: `Auto-compaction failed: ${error.message}` });
        } finally {
          this._compaction = null;
        }
      }
    }

    this.currentTurnId = newTurnId();
    this.checkpoints.setActiveTurn(this.currentTurnId);
    this.session.append("user", { text: displayText, fullText, attachments: attachmentPaths });
    this.emit("user", { text: displayText, attachments: attachmentPaths });

    this.running = true;
    this.emit("state", { state: this.describeState() });
    try {
      await this.agent.prompt(fullText);
      return { ok: true, steered: false };
    } catch (error) {
      this.running = false;
      this.emit("run_error", { message: error?.message ?? String(error) });
      this.emit("state", { state: this.describeState() });
      return { ok: false, steered: false, error: error?.message ?? String(error) };
    } finally {
      this.running = false;
      this.checkpoints.setActiveTurn(null);
      this.currentTurnId = null;
      await this.session.flush();
    }
  }

  /** Interrupt the active run and reject any pending permission prompts. */
  abort() {
    try {
      this.gate?.cancelAll("Interrupted by user while waiting for permission.");
    } catch {
      /* ignore */
    }
    if (this.agent && (this.running || this.agent.state.isStreaming)) {
      try {
        this.agent.abort();
        this.emit("interrupt_requested");
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  resolvePermission(id, decision) {
    return this.gate.respond(id, decision);
  }

  _onAgentEvent(event) {
    switch (event.type) {
      case "agent_start":
        this.emit("run_start");
        break;
      case "message_start":
        // Nothing to do: streaming deltas carry everything the UI needs.
        break;
      case "message_update": {
        const e = event.assistantMessageEvent;
        if (!e) break;
        switch (e.type) {
          case "thinking_start":
            this.emit("thinking_start", { contentIndex: e.contentIndex });
            break;
          case "thinking_delta":
            if (e.delta) this.emit("thinking_delta", { delta: e.delta });
            break;
          case "thinking_end":
            this.emit("thinking_end", { content: e.content ?? "" });
            break;
          case "text_start":
            this.emit("text_start", { contentIndex: e.contentIndex });
            break;
          case "text_delta":
            if (e.delta) this.emit("text_delta", { delta: e.delta });
            break;
          case "text_end":
            this.emit("text_end", { content: e.content ?? "" });
            break;
          case "toolcall_start":
            this.emit("toolcall_start", { contentIndex: e.contentIndex, toolCall: e.partial?.content?.[e.contentIndex] ?? null });
            break;
          case "toolcall_delta":
            // Argument streaming is intentionally not shown; the card appears
            // once the tool call is complete and starts executing.
            break;
          case "toolcall_end":
            this.emit("toolcall_ready", { toolCall: e.toolCall });
            break;
          case "done":
          case "error":
            break;
          default:
            break;
        }
        break;
      }
      case "message_end": {
        const message = event.message;
        if (message?.role === "assistant") this._finalizeAssistant(message);
        break;
      }
      case "tool_execution_start":
        this.emit("tool_start", { toolCallId: event.toolCallId, toolName: event.toolName, args: event.args ?? {} });
        break;
      case "tool_execution_update":
        this.emit("tool_update", { toolCallId: event.toolCallId, toolName: event.toolName, partialResult: event.partialResult });
        break;
      case "tool_execution_end": {
        const result = event.result ?? {};
        const details = result.details ?? {};
        const content = Array.isArray(result.content) ? result.content : [];
        const cleanDetails = stripStreamingFlag(details);
        this.session.append("tool_result", {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          content,
          details: cleanDetails,
          isError: Boolean(event.isError),
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        });
        this.emit("tool_end", {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          result: { content, details: cleanDetails, isError: Boolean(event.isError) },
          isError: Boolean(event.isError),
          durationMs: event.durationMs,
        });
        this.emit("state", { state: this.describeState() });
        break;
      }
      case "turn_end":
        this.emit("turn_end");
        break;
      case "agent_end": {
        this.running = false;
        this.emit("run_end", {});
        void this.session.flush();
        // Pi flips `state.isStreaming` to false only after agent_end listeners
        // settle (in `finishRun()`), so publish the idle state afterwards.
        setTimeout(() => {
          if (!this.running) this.emit("state", { state: this.describeState() });
        }, 0);
        break;
      }
      default:
        break;
    }
  }

  _finalizeAssistant(message) {
    const content = Array.isArray(message.content)
      ? message.content.map((block) => {
          if (block.type === "text") return { type: "text", text: block.text ?? "" };
          if (block.type === "thinking") return { type: "thinking", thinking: block.thinking ?? "" };
          if (block.type === "toolCall") return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments ?? {} };
          return null;
        }).filter(Boolean)
      : [];

    const usage = message.usage ?? emptyUsage();
    addUsage(this.usage, usage);

    const contextTokens = (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    if (contextTokens > 0) this.lastContextTokens = contextTokens;

    const rawStopReason = typeof message.rawStopReason === "string" && message.rawStopReason ? message.rawStopReason : null;
    const truncated = isOutputLimitStop(message);
    // A reply with only thinking (or nothing at all) and no tool calls leaves
    // the user with nothing actionable unless the UI points it out.
    const empty = !content.some((block) => (block.type === "text" && block.text.trim()) || block.type === "toolCall");

    this.session.append("assistant", {
      content,
      usage,
      api: message.api,
      provider: message.provider,
      model: message.model,
      stopReason: message.stopReason,
      ...(rawStopReason ? { rawStopReason } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
    });

    this.emit("assistant_message", {
      message,
      content,
      usage,
      stopReason: message.stopReason,
      rawStopReason,
      truncated,
      empty,
      errorMessage: message.errorMessage ?? null,
      model: message.model,
    });
    this.emit("state", { state: this.describeState() });
  }

  /* ----------------------------- compaction ----------------------------- */

  /**
   * Summarize older conversation turns and prune verbose tool output while
   * keeping the most recent turns, file modification history and project
   * rules (the leading system prompt is never touched).
   *
   * @param {{ auto?: boolean, keepRecentTurns?: number }} [options]
   */
  async compact({ auto = false, keepRecentTurns = 3 } = {}) {
    if (!this.agent || this.agent.state.isStreaming || this.running) {
      return { ok: false, message: "Cannot compact while the agent is running. Press Esc to interrupt first." };
    }
    const all = this.agent.state.messages;
    const systemMessage = all[0]?.role === "system" ? all[0] : null;
    const rest = systemMessage ? all.slice(1) : [...all];
    const userIndices = rest.map((m, i) => (m.role === "user" && !isSystemNote(m) ? i : -1)).filter((i) => i >= 0);

    const keep = Math.max(1, Math.min(keepRecentTurns, Math.max(1, userIndices.length - 1)));
    const canSplit = userIndices.length > keep + 1;
    const cutIndex = canSplit ? userIndices[userIndices.length - keep] : 0;
    const older = rest.slice(0, cutIndex);
    const recentRaw = rest.slice(cutIndex);

    // Prune verbose tool results in the retained window.
    let prunedChars = 0;
    let prunedBlocks = 0;
    const recent = recentRaw.map((m) => {
      if (m.role !== "toolResult" || !Array.isArray(m.content)) return m;
      let changed = false;
      const content = m.content.map((part) => {
        if (part?.type !== "text" || typeof part.text !== "string" || part.text.length <= 3000) return part;
        changed = true;
        prunedBlocks += 1;
        const removed = part.text.length - 1600;
        prunedChars += removed;
        return { ...part, text: part.text.slice(0, 1600) + `\n… [tool output pruned during compaction: ${removed} characters removed]` };
      });
      return changed ? { ...m, content } : m;
    });

    if (older.length === 0 && prunedBlocks === 0) {
      return { ok: false, message: "Conversation is short — nothing to compact yet." };
    }
    if (recent.length === 0) {
      return { ok: false, message: "Nothing recent to keep after compaction; try again after a few more turns." };
    }

    const tokensBefore = Math.max(this.lastContextTokens || 0, this._estimateTokens(all));
    const modifiedFiles = collectModifiedFiles(older);
    const fallbackSummary = buildDeterministicSummary(older, modifiedFiles);

    let summaryBody = null;
    let method = "digest";
    let summaryUsage = null;
    if (older.length > 0) {
      const llm = await this._summarizeWithModel(older, modifiedFiles, fallbackSummary);
      if (llm?.text) {
        summaryBody = llm.text;
        method = "model";
        summaryUsage = llm.usage ?? null;
      }
    }
    if (!summaryBody) summaryBody = fallbackSummary;
    if (!summaryBody) summaryBody = "Earlier turns were compacted. No additional summary was available.";

    // Guarantee the file modification history survives regardless of the summarizer.
    const fileSection = formatModifiedFiles(modifiedFiles);
    if (fileSection && !summaryBody.includes(fileSection)) summaryBody = `${summaryBody.trim()}\n\n${fileSection}`;

    const summaryText = [
      `Earlier conversation summary (${older.length} older message${older.length === 1 ? "" : "s"} compacted, ${recent.length} recent message${recent.length === 1 ? "" : "s"} kept, method: ${method}):`,
      "",
      summaryBody.trim(),
    ].join("\n");

    // Locate the session entry that starts the retained window so resume skips the same history.
    const userEntries = this.session.entries.filter((e) => e.type === "user" && String(e.text ?? "").trim().length > 0);
    const recentUserCount = recent.filter((m) => m.role === "user" && !isSystemNote(m) && !String(m.content).startsWith("[Shell command run")).length;
    const cutEntry = userEntries[userEntries.length - recentUserCount] ?? null;

    const summaryMessage = { role: "user", content: compactionBlockText({ summary: summaryText }), timestamp: Date.now() };
    const rebuilt = [...(systemMessage ? [systemMessage] : []), summaryMessage, ...recent];
    this.agent.state.messages = rebuilt;

    const tokensAfter = this._estimateTokens(rebuilt) + this.contextOverhead;
    this.lastContextTokens = tokensAfter;
    if (summaryUsage) addUsage(this.usage, summaryUsage);

    const message = `Compacted ${older.length} older message${older.length === 1 ? "" : "s"} (${method} summary). Context: ${formatTokens(tokensBefore)} → ${formatTokens(tokensAfter)} tokens.`;
    const stats = {
      ok: true,
      method,
      olderMessages: older.length,
      keptMessages: recent.length,
      prunedBlocks,
      prunedChars,
      tokensBefore,
      tokensAfter,
      savedPercent: tokensBefore > 0 ? Math.max(0, Math.round(((tokensBefore - tokensAfter) / tokensBefore) * 100)) : 0,
      files: modifiedFiles.map((f) => f.path),
      auto,
      message,
    };
    this.session.append("compaction", {
      summary: summaryText,
      cutBeforeEntryId: cutEntry?.id ?? null,
      tokensBefore,
      tokensAfter,
      method,
      auto,
    });
    await this.session.flush();
    this.emit("compacted", { stats });
    this.emit("state", { state: this.describeState() });
    return stats;
  }

  async _summarizeWithModel(older, modifiedFiles, fallbackSummary) {
    if (older.length === 0) return null;
    const transcript = buildCompactionDigest(older, modifiedFiles).slice(0, 48_000);
    const prompt = [
      "Summarize the following earlier portion of a coding-agent conversation into a handoff summary for the same agent, which will continue the work with only your summary plus the most recent turns.",
      "Use these sections when relevant: Goal, What was done, Key findings, Files modified, Commands & results, Open questions / next steps.",
      "Be concrete and compact (max ~350 words). Do not invent facts.",
      modifiedFiles.length > 0 ? `\nFiles modified in this portion: ${modifiedFiles.map((f) => f.path + (f.created ? " (created)" : "")).join(", ")}` : "",
      "\n--- CONVERSATION TO SUMMARIZE ---",
      transcript,
      "\n--- FALLBACK DIGEST (for reference) ---",
      fallbackSummary.slice(0, 4000),
    ].join("\n");

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45_000);
      timer.unref?.();
      try {
        const result = await this.models.completeSimple(
          this.model,
          { systemPrompt: COMPACTION_SYSTEM_PROMPT, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
          this._withApiKey(this.model, { maxTokens: 1400, signal: controller.signal }),
        );
        if (result && result.stopReason !== "error" && result.stopReason !== "aborted") {
          const text = contentToText(result.content).trim();
          if (text) return { text, usage: result.usage ?? null };
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall back to the deterministic digest.
    }
    return null;
  }

  /* -------------------------- session switching ------------------------- */

  /** Replace the leading system message with a freshly built project prompt. */
  _refreshSystemMessage() {
    if (!this.agent || this.agent.state.isStreaming) return false;
    const messages = this.agent.state.messages;
    const first = messages[0];
    const prompt = this.context?.systemPrompt ?? "";
    if (!prompt) return false;
    if (first?.role === "system") {
      this.agent.state.messages = [{ ...first, content: prompt }, ...messages.slice(1)];
    } else {
      this.agent.state.messages = [
        { role: "system", content: prompt, ...(first?.toolsAdded ? { toolsAdded: first.toolsAdded } : {}), timestamp: Date.now() },
        ...messages,
      ];
    }
    return true;
  }

  /**
   * Re-read GHOST.md / AGENTS.md / CLAUDE.md and git state, then refresh the
   * system prompt of the live agent (used after `/init`).
   */
  async reloadProjectContext() {
    this.context = await this._loadContext(this.gate?.mode ?? this.mode);
    return this._refreshSystemMessage();
  }

  async _applySession(store) {
    const replay = buildMessagesFromEntries(store.entries);
    const systemMessage = this.agent.state.messages[0]?.role === "system" ? this.agent.state.messages[0] : null;
    this.agent.state.messages = [...(systemMessage ? [systemMessage] : []), ...replay.messages];
    this.usage = replay.usageTotals;
    this.lastContextTokens = this._estimateTokens(replay.messages);
    this.session = store;
    this.agent.sessionId = store.sessionId;
    this.currentTurnId = null;
    this.checkpoints.setActiveTurn(null);
    // Restore recorded mode/model of the loaded session.
    for (const entry of store.entries) {
      if (entry.type === "mode" && entry.mode) {
        this.gate.mode = normalizeMode(entry.mode);
        this.mode = this.gate.mode;
        this.emit("mode", { mode: this.mode });
      }
    }
    this._lastMode = this.mode;
    for (let i = store.entries.length - 1; i >= 0; i -= 1) {
      const entry = store.entries[i];
      if (entry.type === "model" && entry.model) {
        try {
          const spec = entry.provider && entry.provider !== this.model.provider ? `${entry.provider}/${entry.model}` : entry.model;
          this._applyModelSpec(spec, { silent: true });
        } catch {
          // Keep the current model when the saved one cannot be resolved.
        }
        break;
      }
    }
    // Rebuild the system prompt so project rules + the restored mode are current.
    try {
      this.context = await this._loadContext(this.gate.mode);
      this._refreshSystemMessage();
    } catch {
      // Keep the previous prompt on failure.
    }
    return replay;
  }

  /** `/resume <id>` — switch to another stored session. */
  async resumeSession(sessionId) {
    if (this.running || this.agent.state.isStreaming) return { ok: false, message: "Cannot switch sessions while the agent is running." };
    const store = new SessionStore({ cwd: this.cwd, home: this.home });
    try {
      await store.load(sessionId);
    } catch (error) {
      return { ok: false, message: error.message };
    }
    await this._applySession(store);
    this.emit("session_loaded", { reason: "resume", sessionId: store.sessionId, entries: store.entries });
    this.emit("state", { state: this.describeState() });
    return { ok: true, sessionId: store.sessionId, message: `Resumed session ${store.sessionId}.` };
  }

  /** `/branch <entryId>` — fork from just before the given user turn. */
  async branchSession(entryId) {
    if (this.running || this.agent.state.isStreaming) return { ok: false, message: "Cannot branch while the agent is running." };
    const parent = this.session;
    let child;
    try {
      child = await parent.forkBefore(entryId);
    } catch (error) {
      return { ok: false, message: error.message };
    }
    await this._applySession(child);
    this.emit("session_loaded", { reason: "branch", sessionId: child.sessionId, entries: child.entries, parentSession: parent.sessionId });
    this.emit("state", { state: this.describeState() });
    return { ok: true, sessionId: child.sessionId, message: `Branched into new session ${child.sessionId}. Continue on the new branch when ready.` };
  }

  /** `/clear` — start a fresh session while keeping the current model and mode. */
  async clearSession() {
    if (this.running || this.agent.state.isStreaming) return { ok: false, message: "Cannot clear while the agent is running. Press Esc to interrupt first." };
    this.agent.reset();
    // `reset()` keeps previously appended mode notes; rebuild a clean baseline prompt.
    this._refreshSystemMessage();
    const fresh = await this.session.fresh({ model: this.model?.id ?? null });
    this.session = fresh;
    this.agent.sessionId = fresh.sessionId;
    this.usage = emptyUsage();
    this.lastContextTokens = this._estimateTokens(this.agent.state.messages);
    this.currentTurnId = null;
    this.checkpoints.setActiveTurn(null);
    this.gate.resetSessionGrants();
    this.emit("session_loaded", { reason: "clear", sessionId: fresh.sessionId, entries: fresh.entries });
    this.emit("state", { state: this.describeState() });
    return { ok: true, message: "Started a fresh session." };
  }

  /** List sessions for the `/resume` picker. */
  async listSessions() {
    return listSessions({ dir: this.session.dir });
  }

  /** User turns available for `/branch`. */
  branchPoints() {
    return this.session.userTurns();
  }

  /**
   * Record the output of a `!` shell passthrough so the next prompt can
   * reference it, without spending an LLM turn now.
   */
  async addShellContext({ command, output, exitCode }) {
    const clipped = String(output ?? "").trim().slice(0, 6000);
    this.session.append("shell", { command, output: clipped, exitCode, inject: true });
    await this.session.flush();
    // Make the output available to the very next prompt without spending an LLM turn now.
    if (this.agent && !this.agent.state.isStreaming) {
      try {
        const message = { role: "user", content: shellContextText({ command, output: clipped, exitCode }), timestamp: Date.now() };
        this.agent.state.messages = [...this.agent.state.messages, message];
        this.lastContextTokens = this.lastContextTokens + this._estimateTokens([message]);
      } catch {
        // Context injection is best effort; the session entry still records the command.
      }
    }
  }

  /** Remove the most recent `!` shell context injection (used by /undo? reserved). */
  async forgetShellContext() {
    // Kept for symmetry; shell entries remain as an audit trail in the session file.
  }

  /* ------------------------------ /diff --------------------------------- */

  /**
   * Build a cumulative diff of every file modified during this session.
   * Uses checkpoint snapshots when available (true pre-session content) and
   * falls back to git for files without snapshots.
   */
  async sessionDiff() {
    const manifests = await this.checkpoints.history();
    const firstSnapshotByFile = new Map();
    for (const manifest of [...manifests].reverse()) {
      for (const entry of manifest.files) {
        if (!firstSnapshotByFile.has(entry.path)) firstSnapshotByFile.set(entry.path, { manifest, entry });
      }
    }

    const files = [];
    for (const [rel, { manifest, entry }] of firstSnapshotByFile) {
      const abs = path.resolve(this.cwd, rel);
      let before = "";
      let existsNow = true;
      try {
        if (entry.existed && entry.backup) before = await fs.readFile(path.join(this.checkpoints.rootDir, manifest.turnId, entry.backup), "utf8");
      } catch {
        before = "";
      }
      let after = "";
      try {
        after = await fs.readFile(abs, "utf8");
      } catch {
        existsNow = false;
      }
      if (existsNow && before === after) continue;
      const { patch, additions, deletions } = makeUnifiedPatch(rel, before, after);
      files.push({ path: rel, created: !entry.existed, deleted: !existsNow, additions, deletions, patch });
    }
    return { files, additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
  }

  /* ----------------------------- observability -------------------------- */

  _estimateTokens(messages) {
    let chars = 0;
    for (const m of messages ?? []) {
      if (!m) continue;
      if (typeof m.content === "string") chars += m.content.length;
      else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part?.type === "text") chars += (part.text ?? "").length;
          else if (part?.type === "thinking") chars += (part.thinking ?? "").length;
          else if (part?.type === "toolCall") chars += JSON.stringify(part.arguments ?? {}).length + (part.name ?? "").length;
        }
      }
    }
    return Math.ceil(chars / 4);
  }

  getContextUsage() {
    const max = this.model?.contextWindow || 128_000;
    if (this.contextOverhead === 0 && this.agent) {
      const sys = this.agent.state.messages[0]?.role === "system" ? contentToText(this.agent.state.messages[0].content) : "";
      this.contextOverhead = Math.ceil(sys.length / 4);
    }
    const estimated = this.lastContextTokens || this._estimateTokens(this.agent?.state?.messages) + this.contextOverhead;
    const used = Math.max(0, Math.round(estimated));
    return { used, max, percent: Math.max(0, Math.round((used / max) * 100)) };
  }

  getCostSummary() {
    return {
      ...JSON.parse(JSON.stringify(this.usage)),
      turns: this.agent ? this.agent.state.messages.filter((m) => m.role === "assistant").length : 0,
      model: this.model?.id ?? "unknown",
      provider: this.model?.provider ?? "unknown",
    };
  }

  describeState() {
    const context = this.getContextUsage();
    return {
      model: this.model,
      modelId: this.model?.id ?? "unknown",
      provider: this.model?.provider ?? "unknown",
      mode: this.gate?.mode ?? this.mode,
      mood: this.mood,
      running: Boolean(this.running || this.agent?.state?.isStreaming),
      sessionId: this.session?.sessionId ?? null,
      sessionFile: this.session?.filePath ?? null,
      usage: this.usage,
      context,
      cwd: this.cwd,
    };
  }

  async shutdown() {
    try {
      this.gate?.cancelAll("Session closed.");
    } catch {
      /* ignore */
    }
    try {
      await this.session?.flush();
    } catch {
      /* ignore */
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isSystemNote(message) {
  return message?.role === "user" && typeof message.content === "string" && message.content.startsWith("[Compacted conversation summary");
}

function stripStreamingFlag(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return details ?? {};
  if (!("streaming" in details)) return details;
  const { streaming: _streaming, ...rest } = details;
  return rest;
}

/** Compose the model-facing user message including any attached file contents. */
export function composeUserMessage(text, attachments = []) {
  if (!attachments || attachments.length === 0) return text;
  const blocks = [];
  for (const file of attachments) {
    if (file.error) {
      blocks.push(`<attached-file path="${file.path}" error="${file.error}" />`);
    } else {
      const content = String(file.content ?? "");
      const clipped = content.length > 40_000 ? content.slice(0, 40_000) + "\n… [truncated]" : content;
      blocks.push(`<attached-file path="${file.path}">\n${clipped}\n</attached-file>`);
    }
  }
  return [text, "", ...blocks].join("\n").trim();
}

const MENTION_RE = /(?:^|\s)@([^\s]+)/g;

/**
 * Extract `@path` mentions from a user message and read the referenced files
 * (or directory listings) so they can be attached to the prompt context.
 * Non-existent targets are returned with an `error` so the model knows the
 * mention could not be resolved (the text itself is left untouched).
 *
 * @param {string} text
 * @param {string} [cwd]
 * @param {{ maxFiles?: number, maxFileBytes?: number, maxDirEntries?: number }} [options]
 * @returns {Promise<Array<{ path: string, content?: string, error?: string }>>}
 */
export async function collectMentions(text, cwd, options = {}) {
  const { maxFiles = 12, maxFileBytes = 512 * 1024, maxDirEntries = 200 } = options;
  const root = path.resolve(cwd ?? process.cwd());
  const source = String(text ?? "");
  const tokens = [];
  MENTION_RE.lastIndex = 0;
  let match;
  while ((match = MENTION_RE.exec(source)) !== null) {
    const token = match[1].replace(/[.,;:!?)\]]+$/, "");
    if (token && !tokens.includes(token)) tokens.push(token);
    if (tokens.length >= maxFiles) break;
  }

  const attachments = [];
  for (const token of tokens) {
    const normalized = token.replace(/\\/g, "/");
    const abs = path.isAbsolute(normalized) ? normalized : path.resolve(root, normalized);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      attachments.push({ path: token, error: "not found" });
      continue;
    }
    if (stat.isDirectory()) {
      try {
        const entries = await fs.readdir(abs, { withFileTypes: true });
        const names = entries
          .filter((entry) => entry.name !== ".git" && entry.name !== "node_modules")
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          .sort((a, b) => a.localeCompare(b));
        const shown = names.slice(0, maxDirEntries);
        const note = names.length > shown.length ? `\n… +${names.length - shown.length} more entries` : "";
        attachments.push({ path: token, content: `(directory listing of ${token}/)\n${shown.join("\n")}${note}` });
      } catch (error) {
        attachments.push({ path: token, error: error.message });
      }
      continue;
    }
    if (!stat.isFile()) {
      attachments.push({ path: token, error: "not a regular file" });
      continue;
    }
    if (stat.size > maxFileBytes) {
      attachments.push({ path: token, error: `file is too large (${stat.size} bytes)` });
      continue;
    }
    try {
      const buffer = await fs.readFile(abs);
      if (buffer.includes(0)) {
        attachments.push({ path: token, error: "binary file" });
        continue;
      }
      attachments.push({ path: token, content: buffer.toString("utf8") });
    } catch (error) {
      attachments.push({ path: token, error: error.message });
    }
  }
  return attachments;
}

export function formatTokens(n) {
  const value = Number(n) || 0;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(Math.round(value));
}

/** Collect write/edit targets from a portion of the transcript. */
function collectModifiedFiles(messages) {
  const map = new Map();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (block.type !== "toolCall") continue;
      if (block.name === "write") {
        const p = block.arguments?.path;
        if (p && !map.has(p)) map.set(p, { path: p, created: false, actions: new Set(["write"]) });
        else if (p) map.get(p).actions.add("write");
      } else if (block.name === "edit") {
        const p = block.arguments?.path;
        if (p && !map.has(p)) map.set(p, { path: p, created: false, actions: new Set(["edit"]) });
        else if (p) map.get(p).actions.add("edit");
      }
    }
  }
  return [...map.values()].map((f) => ({ path: f.path, created: f.created, actions: [...f.actions] }));
}

function formatModifiedFiles(files) {
  if (!files || files.length === 0) return "";
  return ["Files modified in earlier turns:", ...files.map((f) => `- ${f.path} (${f.actions.join(", ")})`)].join("\n");
}

/** Compact transcript digest used for both LLM summarization and the fallback summary. */
function buildCompactionDigest(messages, modifiedFiles) {
  const lines = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = contentToText(m.content).trim();
      if (text) lines.push(`USER:\n${text.slice(0, 1800)}`);
    } else if (m.role === "assistant") {
      const parts = [];
      for (const block of m.content ?? []) {
        if (block.type === "text" && block.text?.trim()) parts.push(`ASSISTANT: ${block.text.trim().slice(0, 1400)}`);
        else if (block.type === "toolCall") parts.push(`TOOL CALL ${block.name}(${previewText(JSON.stringify(block.arguments ?? {}), 220)})`);
      }
      lines.push(parts.join("\n"));
    } else if (m.role === "toolResult") {
      const d = m.details ?? {};
      let summary = "";
      if (d.kind === "bash") summary = `bash \`${previewText(d.command ?? "", 160)}\` → exit ${d.exitCode}${d.timedOut ? " (timeout)" : ""}; ${previewText(d.output ?? "", 260)}`;
      else if (d.kind === "edit" || d.kind === "write") summary = `${d.kind} ${d.path} (+${d.additions ?? 0} -${d.deletions ?? 0})`;
      else if (d.kind === "read") summary = `read ${d.path} (lines ${d.offset}-${d.endLine} of ${d.totalLines})`;
      else if (d.kind === "grep") summary = `grep /${d.pattern}/ → ${d.matches} match(es) in ${d.files} file(s)`;
      else if (d.kind === "ls") summary = `ls ${d.path} → ${(d.entries ?? []).length} entries`;
      else summary = previewText(contentToText(m.content), 200);
      if (d.rejected || d.blocked) summary += " [REJECTED/BLOCKED by user]";
      lines.push(`TOOL RESULT: ${summary}`);
    }
  }
  if (modifiedFiles?.length) {
    lines.push(`MODIFIED FILES: ${modifiedFiles.map((f) => f.path).join(", ")}`);
  }
  return lines.join("\n");
}

/** Deterministic extractive summary used when no model summary is available. */
function buildDeterministicSummary(messages, modifiedFiles) {
  const userTexts = [];
  const assistantTexts = [];
  const commands = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = contentToText(m.content).trim();
      if (text && !isSystemNote(m)) userTexts.push(previewText(text, 220));
    } else if (m.role === "assistant") {
      const text = (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(" ").trim();
      if (text) assistantTexts.push(previewText(text, 260));
    } else if (m.role === "toolResult" && m.details?.kind === "bash") {
      commands.push(`\`${previewText(m.details.command ?? "", 120)}\` → exit ${m.details.exitCode}`);
    }
  }
  const sections = [];
  if (userTexts.length) {
    sections.push("User requests:", ...userTexts.slice(-8).map((t) => `- ${t}`));
  }
  if (assistantTexts.length) {
    sections.push("", "Key assistant findings / decisions:", ...assistantTexts.slice(-5).map((t) => `- ${t}`));
  }
  if (commands.length) {
    sections.push("", "Commands run:", ...commands.slice(-8).map((c) => `- ${c}`));
  }
  if (modifiedFiles.length) sections.push("", formatModifiedFiles(modifiedFiles));
  return sections.join("\n").trim() || "No substantive earlier content.";
}

export { MODES, displayPath };
export default GhostRuntime;
