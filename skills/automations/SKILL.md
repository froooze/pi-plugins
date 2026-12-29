---
name: automations
description: Start a timer or watcher in this Pi session with the automation tools. Use when the user asks to schedule, remind, repeat, check back later, run something on a cron schedule, or watch a file for changes instead of sleeping, waiting, or polling.
version: 0.1.0
license: MIT
---

# Automations (timers and watchers)

Pi has no background daemon. Automations are session-scoped: a timer or watcher
registered here wakes **this** session while Pi is running, and is restored when
the session is reopened.

Use the tools instead of sleeping or polling in a loop:

- **`automation_create`** — `name`, `trigger`, and `action`.
  - `trigger` is one of:
    - `{ type: "at", at: "in 20 minutes" | "2026-10-27T09:00" | ISO, tz? }`
    - `{ type: "every", every: "1 hour" | "30m" | "2 days", tz? }`
    - `{ type: "cron", cron: "0 9 * * 1-5", tz? }` (five fields: minute hour day-of-month month day-of-week)
    - `{ type: "watch", path: "src/app.ts" }` (file or directory; polls mtime, size, and existence)
  - `action` is one of:
    - `{ type: "prompt", prompt: "..." }` — injected into the session as a user message, triggering a turn
    - `{ type: "shell", command: "..." }` — runs a fixed shell command and records its output
  - optional `expires`: `"in 8 hours"`, an instant, or a wall-clock time; stops the automation for good.
- **`automation_list`** — show IDs, triggers, status, next run, and last output.
- **`automation_update`** — change name/trigger/action/expires in place.
- **`automation_pause` / `automation_resume` / `automation_delete`** — manage by ID.
- **`automation_run`** — run an active timer once now; file watches run only on change.

The human can also use `/automation <request>` or `/automation list`.

## When to use

- "remind me in 20 minutes", "check back in an hour", "every morning at 9", "run this every 30 minutes", "tell me when `path` changes".
- Use `at` for a one-shot, `every` for a fixed interval from now, `cron` for wall-clock schedules, and `watch` for filesystem changes.
- Prefer `prompt` actions when the model should continue work or report back; use `shell` for side-effect commands (tests, notifications, scripts).
- Do not use `sleep`, `while true`, or `--watch` loops for this; create an automation instead.

## Notes

- Timers are restored on session start; repeated timers resume at their next slot, and a missed `at` runs once on resume.
- `prompt` actions are skipped in `print`/`json` (headless) modes.
- State lives in the session branch, so `/tree` navigation restores that branch's automations.
