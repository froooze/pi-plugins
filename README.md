# pi-plugins

Personal [pi](https://github.com/earendil-works/pi-mono) packages by [@froooze](https://github.com/froooze) — first-party extensions, bundled third-party extensions, skills, prompt templates, and themes.

Core `pi` fork lives at [`froooze/pi`](https://github.com/froooze/pi) (upstream contributions only). Everything personal lives here so the fork stays clean and easy to rebase.

## 📥 Install

```bash
# whole package (tracks latest on main)
pi install git:github.com/froooze/pi-plugins

# try without installing
pi -e git:github.com/froooze/pi-plugins
```

Project-local (team-shared, auto-installed on startup after trust):

```bash
pi install -l git:github.com/froooze/pi-plugins
```

Pinned (reproducible, stays on tag):

```bash
pi install git:github.com/froooze/pi-plugins@v1
```

## 📑 Contents

| Dir | What |
|-----|------|
| `extensions/` | TypeScript extensions (`.ts`, auto-discovered) — see own extensions below |
| `skills/` | Agent skills (`*/SKILL.md`) — bundled: `ketch` research playbook (vendored from `1broseidon/ketch` v0.18.0, MIT, `skills/ketch/LICENSE`). Five surfaces over the CLI or, when wired with `pi mcp add ketch -- ketch mcp serve`, over MCP through pi's `codemode` (`skills/ketch/references/codemode.md`: read `structuredContent`, filter in JS, triage with a classifier model). Includes the Playwright Firefox sidecar `skills/ketch/scripts/ketch-render.mjs` for JS-rendered pages (HTML → `ketch extract`). Also `automations`: timer/watcher playbook for the `automation_*` tools |
| `prompts/` | Prompt templates (`.md`) |
| `themes/` | TUI themes (`.json`) — currently `dark-white-footer` |

## 🧩 Own extensions

| Extension | What it does |
|-----------|--------------|
| `blackhole-defaults` | Warns when a project-local pi-blackhole config, a `PI_BLACKHOLE_*` env var, a project `settings.json`, or a per-model `compaction.modelOverrides` entry shadows a value enforced by `settings-defaults` |
| `automations` | Session-scoped timers and file watchers (modelled on OpenCode v2's automation plugin): `automation_create/list/update/pause/resume/delete/run` tools + `/automation <request>` command, plus the `automations` skill. Triggers: one-shot `at` (`in 20 minutes`, ISO, or wall-clock with optional `tz`), repeating `every`, five-field `cron`, and file `watch` (mtime/size/existence polling); actions: `prompt` (injects a user message into the session, queued as follow-up when busy) or `shell` (runs a command and records output). State is a custom session entry; timers restore on session start/tree navigation and resume at their next slot; missed `at` runs once. Prompt actions are skipped in `print`/`json` modes |
| `btw` | `/btw [question]` opens a side question in a **forked copy of the current session, in a new terminal window** (`pi --fork …`). The fork is a point-in-time copy of the transcript, is pinned to the current provider/model/thinking level, and streams real thinking/tools; the main session is untouched. `/btw` alone opens Pi's multi-line editor, so formatted questions work (newlines preserved). Terminal auto-detected (tmux, the terminal you're running in, then xfce4-terminal, kitty, wezterm, alacritty, ghostty, konsole, gnome-terminal, x-terminal-emulator, xterm, macOS Terminal); the new window restores this process's environment, `PI_BTW_LAUNCH` overrides with a `{cmd}` template, `PI_BTW_PI` overrides the `pi` binary |
| `colored-footer` | Per-stat colored footer; extension statuses (e.g. 🗜) render inline |
| `compact-code` | Display-only fenced-code-block preview: assistant code blocks longer than 8 lines (default, `PI_CODE_PREVIEW_LINES`, `PI_COMPACT_CODE=off`) are shortened to the first 8 lines plus a truncation notice; only explicitly tagged code fences are touched — untagged fences and `text`/`txt`/`plaintext`/`plain`/`output`/`log` fences are left intact, and full code stays in session/model context |
| `compact-tools` | Collapses every tool call to one human-readable line (`Shell  cargo test …  ✓ 42.9s`, `Read  src/a.ts:10-14`, `Edit  a.ts`); click / Ctrl+O expands to Pi's original per-tool renderer. `PI_COMPACT_TOOLS=off` |
| `compact-thinking` | Display-only thinking preview: flattens assistant thinking to one short line (default 240 chars, `PI_THINKING_PREVIEW_CHARS`, `PI_COMPACT_THINKING=off`) so the transcript keeps the gist without the wall of italic reasoning; full thinking stays in the session/model context. Applies only when thinking blocks are visible (`hideThinkingBlock: false`); a local `hideThinkingBlock: true` stays respected |
| `compact-per-model` | Per-model auto-compact thresholds from `shared/compaction.ts`: 395k for the listed 1M-window models (muse-spark, glm, deepseek V4, Space Bunny Free), 249k fallback for unlisted models, 230k for luna (~85% of its 272k window), 165k for mimo-v2.6-flash-free (82.5% of its 200k window; the 249k fallback would sit above that window) — all below blackhole's 400k backstop on settled runs; blackhole stays the engine |
| `exit` | `/exit` as an alias for Pi's built-in `/quit` — registers a command that calls `ctx.shutdown()`, the same hook `/quit` uses, so no `froooze/pi` fork change is needed (interactive mode exits when idle, or finishes the in-flight turn first) |
| `fff-guard` | Confines FFF indexing to the project cwd (never `/`/`$HOME`; scanning flags declared in `settings-defaults.json`); warns when launched from `/`/`$HOME` and swallows pi-fff's duplicate `FFF init failed` toast for that same case (genuine FFF faults — corrupt DB, broken native binding — still surface; `PI_FFF_GUARD_STRICT=1` keeps the raw error), plus fail-fast `rg`/`fd` fallback hints |
| `goal-loop` | Sticky persistent `/goal` loop: `/goal <objective> --check <command>` creates/stores one complete goal (objective + shell check) and kicks off work (outer quotes around the check are stripped; a missing objective or check is rejected without disturbing an active goal). `/goal status\|pause\|resume\|stop`, `/goal interval <minutes>`, `/goal questions on\|off`, and `/goal check <command>` updates the check on an existing goal (legacy goals without a check). On `agent_settled`, while active and idle, waits the configured interval (default 15 min) then injects a continuation; human input cancels the pending timer. Uses the existing `rpiv-todo` task list (no separate task tree). Stays active through aborts/errors and stalled continuations — waiting with bounded exponential backoff (`maxStalledSpins`, default 3, only controls when the delay steps up) instead of pausing; session start/reload/tree navigation re-arms an active goal, and a timer firing while busy requeues itself. Only an explicit user `/goal pause`, an `Awaiting input:` marker (auto-resumes when the user types), `/goal stop`, or completion ends the loop. Routine open questions (trailing question / awaiting phrase) are answered by the goal agent itself when `answerQuestions` is on (default), with the same explicit marker as the escape hatch for truly critical user-only input. Completion is explicit via `complete_goal`, which requires the stored check command to exit 0 (timeout `checkTimeoutMs`, default 120s) and all `rpiv-todo` tasks to be closed; the check is stored in the goal state and repeated in every continuation/kickoff prompt. TUI-only; state is a custom session entry (`<agentDir>/goal-loop.json` config) |
| `ketch-setup` | `/ketch` status for the [ketch](https://ketch.run) research CLI (resolved binary, `ketch version --json`, `ketch config` backend/keys, `ketch doctor --json` summary incl. problem rows and the blocking exit-5 marker, Playwright Firefox availability) and `/ketch setup`: install **without a Go toolchain** (SHA-256-verified release download against `checksums.txt`, Homebrew, or npm — propose → confirm → run), repair the GOMAXPROCS wrapper this host's 0/0 cgroup quota needs (Go 1.25 container-aware GOMAXPROCS aborts with `procresize: invalid arg`; all extension spawns inject `GOMAXPROCS` defensively anyway), offer Playwright Firefox browser rendering (sidecar — asks before `npm install -g playwright` / `playwright install firefox` when missing), enter optional API keys straight into a spawned `ketch config set` so they never reach the model context or the transcript, then re-run doctor per upstream's confirm step; passive fs-only missing-binary warning once per install (`PI_KETCH_SETUP=off`, `<agentDir>/ketch-setup.json`) |
| `model-hotkeys` | Alt+1…4 OpenCode Go flash model switching (`/model-hotkeys`); bindings in `model-hotkeys.json`, falling back to the bundled copy when no local one exists |
| `model-defaults` | Applies the repo-versioned startup model/thinking default from `model-defaults.json` on fresh sessions; `settings.json` is only written to drop redundant/stale mirrors, and an explicit local value always wins (`/model-defaults`) |
| `local-history` | Per-turn file `/undo`/`/redo` + `/local-history` status via sidecar before-images next to the session file (no git, no tokens, `edit`/`write` only) |
| `muse-spark-reasoning-fix` | Drops encrypted-reasoning replay for Muse Spark on OpenCode gateways |
| `opencode-client-spoof` | Makes OpenCode Zen free-tier models accept Pi: sends the full OpenCode CLI identity (`User-Agent: opencode/<ver>`, `x-opencode-client`, `x-opencode-session`, `x-opencode-request`, `x-opencode-project`) and adds minimal `glob`/`grep` gate tools (gate checks names only, so no duplicated schemas). `PI_OPENCODE_SPOOF_SCOPE=auto\|all\|free\|off`: `auto` (default) also spoofs paid Zen/Go once the provider is OAuth-authenticated, so one account never flips between the `cli` and `pi` identities the Console logs |
| `opencode-login` | OpenCode credentials with **OAuth as the default**: `/login opencode` (+ `opencode-go`, which adopts the Zen account) runs the `opencode console login` device flow; `/login` still lets you pick "Sign in with an API key". Console OAuth routes requests the way OpenCode does — `/api/config` is captured at login, then `oauth.modifyModels` reprojects each provider's built-in `/zen` catalog onto that provider's own console entry — `inference/openai/v1` for Zen, `inference/go/openai/v1` for Go — with its `x-opencode-org-id` header and model whitelist (the `/zen` gateway only takes `oc_sk_…`/`sk-…` keys, so a raw OAuth token there is a 401; Zen and Go share one account/token but have separate endpoints and entitlements). Whitelisted models the bundled catalog has not caught up to are synthesized from the captured `/api/config` definitions, so a newly entitled id still lists. Because the whitelist moves server-side, the projection is re-read once a day at `session_start` and on demand with `/opencode refresh`. `/opencode` shows status/OAuth guidance, `/opencode set <key>` explicitly mirrors one API key to Zen + Go (a bare `/opencode <key>` is refused), plus `copy`/`refresh`/`status` |
| `opencode-session-id` | Fills Pi's session id into extension-initiated one-shot completions so OpenCode/Go get the `x-opencode-session` routing header (e.g. custom compaction/handoff calls that bypass the main agent's `streamFn`); `PI_OPENCODE_ZEN_SPOOF=1` opt-in also spoofs Zen with the same full identity headers (UA + `ses_…`/`msg_…` ids + `x-opencode-project`) and the gate tools with `toolChoice:none`, following `opencode-client-spoof`'s `PI_OPENCODE_SPOOF_SCOPE` |
| `oppi-tools` | Ports the useful tool behaviors from [huggingface/oppi](https://github.com/huggingface/oppi) (Apache-2.0) without its prompt/tool-set replacement: `bash` override with default timeout (300 s, `PI_BASH_TIMEOUT`), background jobs surviving timeouts (output to file, SIGINT to the group then SIGKILL foreground only), 1/3 head + 2/3 tail truncation (`PI_MAX_OUTPUT_CHARS=12000`) with bounded log reads (preview capped in memory; full output saved and old `run-*.log` files pruned after 7 days / 200 MiB per output dir) and `grep`/`sed` hints, CR progress-bar collapse; `edit` returns Pi's changed-lines diff, `write` reports lines/bytes, `read` image notices name the file; honors Pi `shellPath`/`shellCommandPrefix` and `PI_*` session env; `/oppi-tools` status, `PI_OPPI_TOOLS=off` |
| `pi-upgrade` | `/pi-upgrade [--check\|--offline\|--force\|--no-extensions\|--no-pins\|--no-models]` updates everything in one pass: syncs and rebuilds the local `froooze/pi` source checkout (fetch-and-count, fail-open dep install, post-build staleness guard), checks for and updates installed extensions (in-process `pi update --extensions`), advances the bundled-extension fork pins (`pi-blackhole`, `froooze/fff#pi-fff-only`, `froooze/rpiv-mono#rpiv-todo-only`) to their fork branch heads and reinstalls them (`pi update --extensions` installs only the exact pinned commit, so this keeps those forks current on a machine), and refreshes the agent model catalogs (in-process `pi update --models`). The pi checkout is optional — extensions, pins, and catalogs still update without it, and every build/install step honors the configured `npmCommand` (settings) instead of a hardcoded `npm`. `--check` reports pi/extension/pin drift (read-only), `--offline` skips the optional network halves (the pi fetch/pull still runs), and each half has a `--no-*` opt-out; checkout located via `PI_UPGRADE_REPO`, `<agentDir>/pi-upgrade.json`, or auto-derived from the running pi (no baked-in path) |
| `prompt-slim` | Trims per-request system-prompt overhead: compacts pi's `<docs>` section and drops bundled tools' `promptGuidelines` bullets that merely restate their description/schema; `/prompt-slim` status, `PI_PROMPT_SLIM=off\|docs\|guidelines` |
| `settings-defaults` | The single applier for every file-backed plugin default. Writes each target in `settings-defaults.json` through one function: Pi `settings.json` (`retry.maxRetries=6` and `defaultTools=["+codemode"]` backfill — active after `/reload` as of pi 0.99.2; `compaction.keepRecentTokens=80000`, `tuiMode`, `theme` enforce), `pi-blackhole/pi-blackhole-config.json` (engine/tail/backstop/retained-output/memory/status-bar-off), `pi-fff.json` (root/home scanning, env-mirrored), `goal-loop.json` (loop defaults), `rpiv-todo/config.json` (`maxWidgetLines=8` enforced so completed rows stay visible). Applies after `/reload`; `/settings-defaults` status |
| `task-notify` | OS desktop notification when a run settles (`agent_settled`, post-retry/compaction), but stays silent on intermediate `goal-loop` continuations and fires only when the goal actually stops (complete/paused/awaiting input/cleared): Linux `notify-send` → `gdbus` via the freedesktop D-Bus service (works on X11 **and** Wayland, incl. KDE Plasma/KWin, GNOME, XFCE, sway/dunst), macOS `osascript`, Windows PowerShell WinRT toast. `Aborted` runs stay silent; title is the session name (else project folder) and the body carries outcome + duration + source path (~-shortened); toasts linger ~5s. Plays a completion sound with the toast (`sound: "complete"` default; presets `complete`, `message`, `bell`, `warning`, `error`, `off`, or an audio file path; Linux `canberra-gtk-play` → `paplay` → `pw-play` → `ffplay`, macOS `afplay`, Windows `SystemSounds`; best-effort silent fallback). TUI-only; `PI_TASK_NOTIFY=off` / `PI_NOTIFICATIONS=off` opt-outs; `/notify [status\|test\|on\|off\|sound <option>]` (`<agentDir>/task-notify.json`). Position/transparency/colors are daemon-owned, not settable via the API |
| `todo-reconcile` | On `agent_settled`, if the `rpiv-todo` list still has open tasks, injects a follow-up telling the model to finish or reconcile them. Stands down while a `goal-loop` goal is active or paused: the goal owns continuation and shares the same `rpiv-todo` list; resumes for ordinary work after the goal is cleared/completed. Nudges again each time the model keeps making progress (new tool calls/results or a changed todo snapshot), with no cap; stays silent when a nudged model stops without new work, and once the model asks a question (`Awaiting input:` marker, or a trailing question/awaiting phrase) until you reply. TUI-only; aborts, exhausted errors, deferred ops, and headless/subagent/RPC sessions are skipped (`<agentDir>/todo-reconcile.json`: `maxTasksShown`, `detectQuestions`) |

## 🌱 Branching a session: `/tree`, `/fork`, `/clone`, `/btw`

Pi can branch a conversation four ways. `/tree`, `/fork`, and `/clone` are Pi built-ins; `/btw` is this package's extension.

| Command | Branch point | Where the branch lives | Prompt afterward |
|---------|--------------|------------------------|------------------|
| `/tree` | any earlier entry | same session file (a tree node) | — |
| `/fork` | a user message you pick | new session file, same window | selected prompt restored in the editor |
| `/clone` | current tip | new session file, same window | empty editor |
| `/btw` | current tip | new session file, **new terminal window** | `<question>` sent immediately (or the multi-line editor when omitted) |

Pick with two questions:

1. **From where?** an earlier turn (`/tree`, `/fork`) or the current tip (`/clone`, `/btw`).
2. **Where does it go?** stay in the same file (`/tree`), take over this window (`/fork`, `/clone`), or run in parallel (`/btw`).

- `/tree` — keep alternatives together in one session; switching branches can summarize the abandoned one.
- `/fork` — go back to an earlier prompt and take a different path.
- `/clone` — snapshot the current state and continue in the copy; the original stays as a record.
- `/btw` — ask a side question against a point-in-time copy of the current context without disturbing the main session (see the `btw` row above for launcher details).

## 🧭 Model defaults

The startup model/thinking default is centralized in `model-defaults.json`, so it reaches every machine through the git package instead of living in each `~/.pi/agent/settings.json`:

```json
{
  "defaultProvider": "opencode-go",
  "defaultModel": "deepseek-v4.1-flash",
  "defaultThinkingLevel": "low"
}
```

`model-defaults` applies it on a fresh session and never seeds it into `settings.json`. Precedence:

- an explicit local value (e.g. saved with `/model` → Ctrl+S) **always wins**;
- a local value equal to the shared one is removed as redundant;
- a local value equal to the previously propagated shared value (tracked in `<agentDir>/model-defaults.state.json`) is removed as stale, so a centralized update takes effect;
- `--model` / `--provider` / `--thinking` win for that run.

## ⚙️ Settings defaults

Every plugin's file-backed defaults are centralized in `settings-defaults.json`, so they reach every machine through the git package and every target is written by the one shared `applySettingsDefaults` function:

```json
{
  "targets": {
    "settings": {
      "backfill": { "retry.maxRetries": 6, "defaultTools": ["+codemode"] },
      "enforce": {
        "compaction.keepRecentTokens": 80000,
        "tuiMode": "fullscreen",
        "theme": "dark-white-footer"
      }
    },
    "pi-blackhole": {
      "backfill": { "compaction": "auto", "compactionEngine": "blackhole" },
      "enforce": {
        "memory": false,
        "statusBar": false,
        "compactAfterTokens": 400000,
        "retainedToolOutputMaxTokens": 39500,
        "tailBehavior": "pi-default"
      }
    },
    "pi-fff": {
      "backfill": { "enableFsRootScanning": false, "enableHomeDirScanning": false },
      "env": {
        "enableFsRootScanning": "FFF_ENABLE_ROOT_SCAN",
        "enableHomeDirScanning": "FFF_ENABLE_HOME_SCAN"
      }
    },
    "goal-loop": {
      "backfill": {
        "enabled": true,
        "intervalMs": 900000,
        "answerQuestions": true,
        "maxStalledSpins": 3,
        "checkTimeoutMs": 120000
      }
    },
    "rpiv-todo": {
      "enforce": { "maxWidgetLines": 8 }
    }
  }
}
```

`settings-defaults` applies each target at session start (Pi caches `settings.json` at startup, so writes apply after `/reload`; since pi 0.99.2 `/reload` also activates tools newly added to `defaultTools`, so `+codemode` is live after a reload rather than a restart):

- `backfill` — written only when the leaf is absent, so an explicit local value always wins; a local `defaultTools` array therefore replaces ours wholesale rather than merging (`["+codemode"]` is pi's additive form: built-in `read`/`bash`/`edit`/`write` plus `codemode`, which pi otherwise auto-activates only when an MCP server is configured — the `ketch` skill's `references/codemode.md` is what uses it here);
- `enforce` — written whenever the leaf differs, for values that must track the plugin;
- `env` — mirrors a backfilled boolean to an env var (`true`/`false` → `"1"`/`"0"`) only when that var is unset; pi-fff snapshots its config at extension load, so its target is also applied eagerly at import.

Paths are dotted and ids map to fixed files (`settings.json`, `pi-blackhole/pi-blackhole-config.json`, `pi-fff.json`, `goal-loop.json`, `rpiv-todo/config.json`). Missing intermediate objects are created; a malformed local intermediate (e.g. `"retry": "auto"`) is left untouched and reported, never clobbered. `compact-per-model` deliberately keeps its defaults in `shared/compaction.ts` (its file stores only diffs, so seeding it would freeze future default changes); `model-defaults.json` and `model-hotkeys.json` keep their own targeted mechanisms.

## 📦 Bundled extensions

The extensions below ship as pinned npm `dependencies` (auto-resolved on `npm install` after cloning) and are re-exported via the `pi.extensions` manifest. The commit pins in `package.json` are the source of truth; `npm run test:pins` fails if this table drifts from them.

| Extension | Version | What it does |
|-----------|---------|--------------|
| [`@ff-labs/pi-fff`](https://github.com/froooze/fff/tree/pi-fff-only) (fork split of [`dmtrKovalenko/fff`](https://github.com/dmtrKovalenko/fff/tree/main/packages/pi-fff)) | `froooze/fff#18ac372` | FFF-powered fuzzy file/content search; overrides built-in `find`/`grep`, `@`-mention autocomplete, `--fff-*` CLI flags |
| [`@juicesharp/rpiv-todo`](https://github.com/froooze/rpiv-mono/tree/rpiv-todo-only) (fork split of [`juicesharp/rpiv-mono`](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-todo)) | `froooze/rpiv-mono#2de49be` | `todo` tool + `/todos` command with a live overlay that survives `/reload` and compaction |
| [`pi-blackhole`](https://github.com/froooze/pi-blackhole) (fork of [`k0valik/pi-blackhole`](https://github.com/k0valik/pi-blackhole)) | `froooze/pi-blackhole#b7bc15c` | Deterministic `/blackhole` compaction + observational memory (`/blackhole-memory`, `/blackhole-recall`, `recall` tool); replaces LLM `/compact` |

To load only a subset, filter in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/froooze/pi-plugins",
      "extensions": ["extensions/*.ts"],
      "themes": ["+themes/dark-white-footer.json"]
    }
  ]
}
```

## 🎨 Theme: `dark-white-footer`

Copy of the live `~/.pi/agent/themes/dark-white-footer.json`. Tool execution boxes use the terminal's
default background (`toolPendingBg`/`toolSuccessBg`/`toolErrorBg` are `""`), so tool calls render as
plain transcript text without green/red panels; fenced code blocks use normal text color with subtle
borders instead of bright green. Select it via `/settings` or in `settings.json`:

```json
{
  "theme": "dark-white-footer"
}
```

## 🛠️ Develop

Fork this repo to build your own collection, then:

1. Edit/add files locally (`extensions/*.ts`, `skills/*/SKILL.md`, `prompts/*.md`, `themes/*.json`).
2. Test live: copy to `~/.pi/agent/extensions/` or point `pi` at the file:
   ```bash
   pi -e ./extensions/model-hotkeys.ts
   ```
3. Hot-reload a running session with `/reload`.
4. Push to `main` — unpinned installs track latest. Optional: `git tag v1 && git push --tags`.

## 💖 Support

If you'd like to support ongoing development, consider trying [Opencode](https://opencode.ai):

👉 https://opencode.ai

## 📄 License

MIT
