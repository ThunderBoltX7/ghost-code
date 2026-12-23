# Ghost Code

**Ghost Code** is a polished terminal coding agent — a quiet, low-chrome TUI in the spirit of Pi, powered by [`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core), `pi-ai` and `pi-schema`, rendered with [Ink](https://github.com/vadimdemedes/ink).

It reads and edits your files, runs shell commands with approval, searches the workspace, tracks every change with checkpoints, compacts long conversations, and keeps sessions per project — all from a single `ghost` command.

```
❯ explain what src/core/runtime.js does and fix the session bug

  ▸ Thought for 2.1s
  ✓ read src/core/runtime.js (lines 1-120 of 640)
  ✓ grep "append" in src/core
  ✓ edit src/core/runtime.js (+4 -2)
  …

  The session bug was in … I changed … and ran the session tests (12 passed).
```

---

## Requirements

- **Node.js 22.19 or newer** (pure ESM JavaScript — no build step, no TypeScript)
- An API key for a hosted provider, **or** any OpenAI-compatible endpoint (Ollama, LM Studio, vLLM, OpenRouter, Groq, …)

## Quick start

```bash
npm install
npm start                # same as: node src/cli.js
```

Optionally link it globally:

```bash
npm link                 # now `ghost` works anywhere
```

On the **first launch** a short setup screen asks for your provider, API key, model, name, default mode and **agent mood** — how the agent talks to you (or pick **Skip for now**). Everything is saved to `~/.ghost-code/config.json` and can be changed later with `/config` or `/mood`. Command-line flags always override saved settings for that run.

```bash
# interactive TUI (starts in Ask mode)
ghost

# pre-fill the first prompt
ghost "fix the failing tests"

# one-shot print mode: run one prompt, print only the final answer, exit
ghost -p "summarize this repo in 5 bullets"

# prompt from stdin
cat error.log | ghost -p "what is causing this crash?"

# resume the latest session for this folder
ghost -c

# any OpenAI-compatible endpoint
ghost --base-url http://localhost:11434/v1 --model qwen2.5-coder:32b
```

---

## CLI reference

```
ghost [prompt...] [options]       Start the interactive TUI (optional first prompt)
ghost -p [prompt...] [options]    Print mode: run one prompt, print the final answer, exit
echo "prompt" | ghost -p          Read the prompt from stdin
ghost -c                          Continue the latest session in this folder
```

| Option | Description |
| --- | --- |
| `-m, --model <name>` | Model id, or `provider/model`. Defaults per provider (`gpt-4o`, `claude-sonnet-4-6`, `gemini-2.5-pro`, `deepseek-v4-pro`, …) |
| `--provider <name>` | `openai`, `anthropic`, `google`, `deepseek`, `groq`, `openrouter`, `mistral`, `xai`, or `openai-compatible` |
| `--base-url <url>` | Use any OpenAI-compatible endpoint (OpenRouter, Groq, DeepSeek, Ollama, LM Studio, vLLM, …) |
| `--api-key <key>` | API key for this run (overrides environment variables and saved settings) |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high` |
| `-a, --auto, --yolo` | Start in **Auto-Accept** mode (tools run without asking) |
| `--plan` | Start in **Plan** mode (read-only; writes and mutating commands are blocked) |
| `-c, --continue` | Resume the most recent session for the current folder |
| `-p, --print` | Non-interactive print mode (implies Auto-Accept) |
| `-h, --help` | Show help |
| `-v, --version` | Print the version |

`--flag=value` is accepted too; everything after `--` is treated as prompt text.

### Print mode exit codes

| Code | Meaning |
| --- | --- |
| `0` | Completed and printed a final answer |
| `1` | The run failed — model/auth error, empty reply, or an answer cut off at the output limit (partial text is still printed to stdout, the reason goes to stderr) |
| `130` | Interrupted |

Print mode never fails silently: if the model returns nothing visible or runs out of output tokens, a message is written to stderr instead of exiting `0` with empty stdout.

---

## The TUI

The layout has no box borders — only dim hairlines:

- **Scrollback** — header, your prompts, thinking blocks (live spinner while reasoning, then collapsed to `▸ Thought for 2.1s`), assistant Markdown with syntax-highlighted code, tool cards, notices and shell output.
- **Live area** — streaming thinking/text, running tool cards with inline permission bars.
- **Dock** — hairline-framed prompt with `>` (or `!` while typing a shell command), `/` slash palette and `@` file mentions.
- **Status bar** — `Ghost Code · mode · mood`, git branch/dirty state, active model and context usage.

### Keys

| Key | Action |
| --- | --- |
| `Enter` | Send. While the agent is running, steers it mid-turn |
| `Esc` | Interrupt the current run / abort a running `!` shell command / close a popup / clear a typed prompt |
| `Shift+Tab` | Cycle mode: Ask → Auto-Accept → Plan |
| `Ctrl+O` | Expand or collapse thinking traces, diffs and long tool output |
| `Ctrl+L` | Redraw the screen |
| `Ctrl+C` | **Twice to quit.** The first press interrupts a running task (or closes an overlay) and arms exit for ~3 seconds |
| `↑` / `↓` | Move through the slash/mention popup, or browse prompt history |
| `Tab` | Complete the highlighted slash command or `@file` mention |
| `Ctrl+A/E/U/K/W` | Readline-style editing (line start/end, clear before/after cursor, delete word) |

### Slash commands

| Command | What it does |
| --- | --- |
| `/help` | Show commands and shortcuts |
| `/config` | Provider, API key, model, mode, mood and your name (reruns the setup flow) |
| `/model [name]` | Show the active model and available ids, or switch (`name` or `provider/name`; any id the current endpoint serves works) |
| `/mode [ask\|auto\|plan]` | Show or switch the permission mode |
| `/mood [style]` | Show or switch the agent's communication style: `friendly`, `senior`, `balanced` (default) or `custom <instructions>` |
| `/undo` | Restore files changed in the last turn (checkpoint) |
| `/diff` | Show every file change made in this session |
| `/compact` | Summarize older turns and prune verbose tool output |
| `/init` | Create `GHOST.md` with a project guide, and load it into the system prompt |
| `/resume` | Pick a previous session for this folder |
| `/branch` | Fork the conversation from an earlier turn |
| `/cost` | Show token usage and cost for this session |
| `/clear` | Start a fresh session and clear the scrollback |

Typing an exact command such as `/mode` and pressing `Enter` runs it immediately; for partial input `Enter` completes the highlighted command so you can add arguments (e.g. `/mode auto`).

### Moods

A mood changes **how** Ghost Code talks — tone, verbosity, warmth and how much it explains — never what it is allowed to do. Tools, permission modes, safety rules, project instructions and the core system prompt stay exactly the same; the mood is appended as a separate `# Communication style` section after the core prompt and is refreshed live whenever you switch it.

| Mood | How it behaves |
| --- | --- |
| **Friendly** | Warm, encouraging and patient, like a friend pair-programming with you; plain-language explanations without filler or flattery |
| **Senior engineer** | Direct, terse and peer-level; leads with the answer, candid about trade-offs, no spoon-feeding |
| **Balanced** (default) | The blend: friendly but direct — concise and candid without being cold or chatty |
| **Custom** | Your own instructions, e.g. `/mood custom Use short paragraphs, bullet points for steps, and no exclamation marks` |

- `/mood` with no argument shows the current mood, the available styles and any saved custom instructions (even while another mood is active).
- `/mood friendly`, `/mood senior` and `/mood balanced` switch immediately; `/mood custom` re-activates your saved custom instructions, and `/mood custom <instructions>` replaces them. Custom instructions are capped at 4,000 characters and empty instructions fall back to Balanced rather than leaving the agent without a style.
- The active mood is shown in the status bar (`ask mode · balanced`) and saved in `config.json`; the setup screen and `/config` → **Agent mood** offer the same choices. Mood cannot be changed while the agent is running (press `Esc` to interrupt first).

### Special input

- `!command` — run a shell command now without calling the model. Its output is shown in the transcript and added to the conversation context.
- `@path` — mention a file or folder; fuzzy matches are found with `fast-glob` and their contents are attached when you submit.

---

## Permission modes

| Mode | Behaviour |
| --- | --- |
| **Ask** (default) | `read`, `grep`, `ls` and read-only `bash` commands run freely. `write`, `edit` and mutating `bash` commands show an inline permission bar: `[y]` allow once, `[a]` always allow the tool this session, `[s]` switch to Auto-Accept, `[n]` reject (optionally with a note for the model) |
| **Auto-Accept** | Tools run without asking. Still no sandbox — use in folders you trust |
| **Plan** | Read-only exploration. `write`, `edit` and mutating `bash` commands are blocked with guidance to propose a plan instead |

Mode is shown in the status bar and can be changed with `Shift+Tab`, `/mode`, or at launch with `--auto` / `--plan`. Plan-mode command classification is conservative: redirections, `find -delete`, `sed -i`, `git commit/push/checkout/reset/stash`, `rm`, `npm install`, command substitution and hidden chains (e.g. `ls & rm …`) are all treated as mutations.

---

## Tools

| Tool | Description | Limits |
| --- | --- | --- |
| `read` | Read a file with 1-indexed line numbers; page with `offset` and `limit` | 300 lines / 20 KB per call, with a continuation hint |
| `write` | Create or overwrite a file (parent directories are created); records a checkpoint and returns a unified diff | Diff preview capped in the card; full diff on `Ctrl+O` |
| `edit` | Replace an exact, unique block of text (`oldText` → `newText`); fails without touching the file if not found or ambiguous; CRLF files are handled | Records a checkpoint |
| `bash` | Run a shell command in the project directory; streams output; returns exit code, timeout and abort markers | 30 s timeout (`GHOST_BASH_TIMEOUT`), 160 KB output cap |
| `grep` | Regex or literal search across the workspace (ignores `.git`, `node_modules`, `dist`, `build`, …); returns `file:line: match` | 100 matches by default, up to 500 |
| `ls` | List a directory (directories first, `.git` hidden) | 300 entries |

Notes:

- On **Windows** the `bash` tool executes through `cmd.exe` (the system prompt tells the model this, so it prefers `dir`, `type`, `findstr`, or `powershell -NoProfile -Command "…"` over `ls`/`cat`/`grep`).
- A blank or omitted `path` for `ls`/`grep` means the workspace root.
- Every file change is snapshotted by the checkpoint manager so `/undo` can restore modified files and remove files created in the last turn.

---

## Sessions, checkpoints and compaction

- **Sessions** are append-only JSONL transcripts stored per workspace:
  `~/.ghost-code/sessions/<project-hash>/<session-id>.jsonl`
  Each entry is `session`, `user`, `assistant`, `tool_result`, `mode`, `model`, `compaction`, `shell`, `diff`, … `--continue` resumes the newest one; `/resume` picks another; `/branch` forks from any earlier user turn; `/clear` starts fresh.
- **Checkpoints** live in `~/.ghost-code/checkpoints/<project-hash>/` and are grouped by turn. `/undo` restores the newest undoable turn.
- **Compaction**: when context usage is at 92% or more before a new turn (with more than 6 messages in the agent state), older turns are summarized automatically. `/compact` does it on demand. Compaction keeps the system prompt, the latest turns, the list of modified files and project rules; the summary is persisted as a `compaction` entry so resumed sessions stay compact.
- **Retries / steering**: submitting a prompt while the agent is running steers the current turn instead of starting a second one. `Esc` aborts streaming and any pending permission request.

---

## Project instructions

Ghost Code looks for project rules while walking up from the workspace (nearest first, at most 8 levels / home directory, up to 4 files, 24 KB each):

1. `GHOST.md`
2. `AGENTS.md`
3. `CLAUDE.md`

The first file found in each directory wins. Matches are injected into the system prompt as authoritative project instructions. `/init` creates a starter `GHOST.md`; editing it and running `/resume` or starting a new turn reloads the system prompt.

---

## Configuration and environment

Settings saved from the setup screen / `/config` / `/mood` live in `~/.ghost-code/config.json` (written atomically, mode `0600` on POSIX because it can contain API keys): provider, model, default mode, agent mood and custom mood instructions, display name, thinking level, custom endpoint URL and per-provider API keys.

Environment variables (flags/saved settings take precedence where applicable):

| Variable | Purpose |
| --- | --- |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`), `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY` | Provider API keys |
| `OPENAI_BASE_URL` | OpenAI-compatible endpoint (no key needed for localhost) |
| `GHOST_MODEL` | Default model id (also usable as `provider/model`) |
| `GHOST_API_KEY` | Generic API key for the active endpoint |
| `GHOST_MAX_TOKENS` | **Output-token cap override for any model** (see below) |
| `GHOST_CONTEXT_WINDOW` | Context window size used for the usage meter/compaction (default 128k, or the model's catalog value) |
| `GHOST_REASONING=1` | Enable reasoning/thinking for custom or synthesized models |
| `GHOST_BASH_TIMEOUT` | Shell command timeout in seconds (default 30, max 600) |
| `GHOST_QUIET=1` | Suppress light progress lines on stderr in print mode |
| `GHOST_DEBUG=1` | Log listener errors to stderr |

---

## Output limits and troubleshooting

Many free or small models have a low **max output tokens** setting. For example, the `openrouter/free` catalog entry advertises only **4096** output tokens. A single large `write` call for a whole file can exceed that, so the reply is cut off mid-JSON.

Ghost Code handles this instead of appearing to "go silent":

- **Cut-off replies** (`stopReason: "length"`, or OpenRouter's `finish_reason: "tool_calls"` with `native_finish_reason: "length"`):
  a notice appears after the reply — *Response cut off at the model's output limit (4.1k tokens). Type "continue" or ask for a smaller piece — or switch models with /model.* The real `rawStopReason` and `truncated` flag are stored on the session entry.
- **Empty replies** (nothing visible, or thinking only): a notice says so and suggests retrying or switching models. The UI never ends a turn in silence.
- **Rejected tool arguments** (`Invalid arguments for tool "write"` / `Validation failed …`): the tool never ran. The card shows a short explanation instead of echoing the huge truncated JSON, and the model receives a one-turn hint telling it the reply was probably cut off and to split the work into smaller calls. The hint is model-only and is not written to the session log.
- **Print mode** exits `1` with a message on stderr when the final answer is empty or truncated.
- **Raise the cap** for the current/session model with:

  ```bash
  GHOST_MAX_TOKENS=16384 ghost --provider openrouter --model openrouter/free
  ```

  (bounded by what the provider/model actually accepts). Otherwise ask the agent to create large files in pieces, or generate them with a script via `bash`.

Other common messages:

| Message | What it means |
| --- | --- |
| `Model error: 401 …` / `Set OPENAI_API_KEY …` | Missing or wrong API key for the selected provider; rerun `/config` or pass `--api-key` |
| `Model error: 429 …` | Provider rate limit; wait and retry, or switch model/provider |
| `Interrupted.` | You pressed `Esc` or `Ctrl+C` while a turn was running |
| `A shell command is already running…` | A `!` command is still active; press `Esc` to stop it |
| `Nothing to undo` | No undoable checkpointed turn exists in this session |
| `The tool arguments were invalid or incomplete…` | A tool call was rejected before running (see output limits above) |

---

## Development

```bash
npm test         # node --test test/*.test.js
```

The test suite is plain `node:test` and needs no network or real API keys: runtime/CLI tests run against a tiny scripted OpenAI-compatible SSE server (`test/helpers/mock-openai.js`); UI tests render Ink components with `renderToString`.

```
src/
  cli.js              entry point: argument parsing, print mode, TUI boot, signals
  core/
    runtime.js        GhostRuntime: Pi agent setup, model resolution, events, sessions, compaction
    tools.js          read / write / edit / bash / grep / ls, PermissionGate, runShell, plan-mode classifier
    session.js        JSONL session store, replay into Pi messages, /resume, /branch
    checkpoints.js    pre-change snapshots per turn and /undo
    project.js        GHOST.md discovery, git info, system prompt assembly
    mood.js           communication-style definitions, custom text cleanup, style-section layering
    config.js         ~/.ghost-code/config.json load/save
  ui/
    App.js            root Ink component, reducer, event wiring, key routing
    PromptBox.js      prompt dock, slash palette, @mentions, history, reject feedback
    MessageBlock.js   user/assistant markdown, notices, shell output, syntax highlighting
    ToolCard.js       tool cards, permission bar, diffs, friendly argument-error summaries
    ThinkingBlock.js  live thinking spinner and collapsed traces
    StatusBar.js      product/mode/mood · git · model · context usage
    Setup.js          first-run onboarding and /config flows
    html.js           htm bindings, palette, glyphs, pure formatting helpers
test/
  tools.test.js  runtime.test.js  session.test.js  ui.test.js  cli.test.js  regressions.test.js  mood.test.js
  helpers/mock-openai.js
```

Design notes:

- Pure ESM JavaScript, no build step. `"bin": { "ghost": "./src/cli.js" }`.
- Pi's `Agent` loop owns streaming, tool-call parsing/validation and retry/steering; `GhostRuntime` bridges its events to the UI (the UI renders exclusively from runtime events and the session log; there are no parallel copies of conversation state).
- Ink `<Static>` scrollback keeps the dynamic tree tiny; `Ctrl+O` toggles a global "expanded" view without mutating stored content.
- `src/ui/App.js` owns the single `useInput` handler: picker → reject feedback → permission keys → global keys → `PromptBox` (via ref `handleKey`), so key routing stays deterministic across overlays.

## Storage locations

| Path | Contents |
| --- | --- |
| `~/.ghost-code/config.json` | Saved settings and API keys (owner-only permissions) |
| `~/.ghost-code/sessions/<project-hash>/` | JSONL session transcripts for each workspace |
| `~/.ghost-code/checkpoints/<project-hash>/` | File snapshots for `/undo` |

Delete the relevant folder to reset settings, history or checkpoints.

## License

MIT
