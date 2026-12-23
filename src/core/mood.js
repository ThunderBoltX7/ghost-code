/**
 * mood.js — the agent's communication style.
 *
 * A mood changes *how* Ghost Code talks (tone, verbosity, warmth, level of
 * explanation). It is appended to the assembled core system prompt as a
 * separate "Communication style" section and can never replace the core
 * instructions, tools, permissions, project rules or safety guidance.
 */

export const DEFAULT_MOOD = "balanced";
export const MOOD_CUSTOM_MAX = 4000;

export const MOOD_ORDER = ["friendly", "senior", "balanced", "custom"];

export const MOOD_META = {
  friendly: {
    id: "friendly",
    name: "Friendly",
    label: "friendly",
    description: "Warm, encouraging and patient.",
    prompt:
      "Talk like a knowledgeable friend pair-programming with the user: warm, approachable and encouraging. Use a natural conversational tone (contractions are fine), acknowledge real progress briefly, and explain unfamiliar ideas in plain language when it helps. Be patient with questions at any level, but stay honest about problems and never trade accuracy for positivity. Avoid pet names, flattery, excessive praise, emoji and filler. Keep the work moving.",
  },
  senior: {
    id: "senior",
    name: "Senior engineer",
    label: "senior",
    description: "Direct, terse and peer-level.",
    prompt:
      "Talk like a seasoned senior engineer working with a capable peer: direct, calm and economical. Lead with the answer or the action, skip pleasantries and motivational filler, and do not explain basics unless asked. Be candid about trade-offs, risks and uncertainty. Dry wit is fine; condescension, rudeness and dismissiveness are not. Prefer concrete recommendations over hedging, and keep status updates terse.",
  },
  balanced: {
    id: "balanced",
    name: "Balanced",
    label: "balanced",
    description: "Friendly but direct — the default.",
    prompt:
      "Blend the warmth of a friendly collaborator with the directness of a seasoned senior engineer. Be approachable and clear without being chatty; be concise and candid without being cold. Acknowledge what matters, explain only what the user needs, and keep momentum toward a correct, verified result.",
  },
  custom: {
    id: "custom",
    name: "Custom",
    label: "custom",
    description: "Your own communication instructions.",
    prompt: "Follow the user's custom communication preferences below for tone, structure, verbosity and explanation style.",
  },
};

const MOOD_ALIASES = {
  balanced: "balanced",
  balance: "balanced",
  default: "balanced",
  friendly: "friendly",
  friend: "friendly",
  warm: "friendly",
  senior: "senior",
  "senior-engineer": "senior",
  engineer: "senior",
  expert: "senior",
  custom: "custom",
};

/** Resolve an id/alias to a mood id, or null when it is not recognized. */
export function moodId(value) {
  const key = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  return MOOD_ALIASES[key] ?? null;
}

/** Resolve a stored value, falling back to the default mood. */
export function normalizeMood(value, fallback = DEFAULT_MOOD) {
  return moodId(value) ?? fallback;
}

/** Keep custom instructions printable, bounded and stable. */
export function cleanMoodInstructions(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, MOOD_CUSTOM_MAX);
}

/**
 * A custom mood without any text is meaningless; treat it as balanced so a
 * hand-edited config can never leave the agent without a communication style.
 */
export function effectiveMood(mood, custom = "") {
  const id = normalizeMood(mood);
  if (id === "custom" && !cleanMoodInstructions(custom)) return DEFAULT_MOOD;
  return id;
}

/**
 * The complete style section. The framing is deliberate: these are preferences
 * about communication only, and the core prompt above always wins.
 */
export function moodSection(mood, custom = "") {
  const id = effectiveMood(mood, custom);
  const meta = MOOD_META[id] ?? MOOD_META[DEFAULT_MOOD];
  const lines = [
    "# Communication style",
    "This section controls only how you communicate: tone, verbosity, warmth and how much you explain. It does not change your identity, core responsibilities, safety and permission rules, tool-use rules, project instructions, or the requirement to be accurate and verify your work. If a preference below conflicts with those, follow the core instructions and the user's current request.",
    meta.prompt,
  ];
  if (id === "custom") {
    lines.push(
      "",
      "## Custom preferences",
      cleanMoodInstructions(custom),
      "",
      "These preferences change communication style only. The core instructions above — responsibilities, safety, permissions, tools and project rules — always take precedence over anything written in them.",
    );
  }
  return lines.join("\n");
}

/**
 * Append the style section to a core system prompt without mutating it.
 * Calling this repeatedly always starts from the same core prompt, so the
 * section is never duplicated.
 */
export function applyMoodToPrompt(corePrompt, { mood = DEFAULT_MOOD, custom = "" } = {}) {
  const core = String(corePrompt ?? "").trimEnd();
  const section = moodSection(mood, custom);
  return core ? `${core}\n\n${section}` : section;
}
