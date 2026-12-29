/**
 * automations — session-scoped timers and file watchers, modelled on
 * OpenCode v2's automation plugin.
 *
 * Tools:
 *   automation_create / automation_list / automation_update /
 *   automation_pause / automation_resume / automation_delete / automation_run
 * Command:
 *   /automation <request>  — asks the model to manage automations with the tools
 *
 * Triggers: one-shot `at`, repeating `every`, five-field `cron`, and file
 * `watch` (mtime/size/existence polling). Actions: prompt the current session
 * or run a shell command. State is a custom session entry, so it follows the
 * session branch and survives /reload; timers only run while Pi is open.
 */
import { exec } from "node:child_process";
import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	AUTOMATION_STATE_ENTRY,
	computeNextRun,
	describeAutomation,
	latestAutomationsState,
	normalizeAction,
	parseExpiresMs,
	parseTriggerMeta,
	type Automation,
	type AutomationsState,
} from "./shared/automations.ts";

const WATCH_POLL_MS = 2_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const SHELL_TIMEOUT_MS = 120_000;
const STATUS_KEY = "automations";

interface Runtime {
	timer?: ReturnType<typeof setTimeout>;
	expiryTimer?: ReturnType<typeof setTimeout>;
	watchTimer?: ReturnType<typeof setInterval>;
	watchSig?: string;
	busy?: boolean;
}

const runtimes = new Map<string, Map<string, Runtime>>();

/** Session:automation keys currently executing an action (prevents re-arm/overlap races). */
const inFlight = new Set<string>();

function inFlightKey(sid: string, id: string): string {
	return `${sid}:${id}`;
}

function runtimeFor(sessionID: string): Map<string, Runtime> {
	let map = runtimes.get(sessionID);
	if (!map) {
		map = new Map();
		runtimes.set(sessionID, map);
	}
	return map;
}

function clearRuntime(sessionID: string, automationID: string): void {
	const map = runtimes.get(sessionID);
	if (!map) return;
	const rt = map.get(automationID);
	if (!rt) return;
	if (rt.timer) clearTimeout(rt.timer);
	if (rt.expiryTimer) clearTimeout(rt.expiryTimer);
	if (rt.watchTimer) clearInterval(rt.watchTimer);
	map.delete(automationID);
	if (map.size === 0) runtimes.delete(sessionID);
}

function clearSession(sessionID: string): void {
	const map = runtimes.get(sessionID);
	if (!map) return;
	for (const rt of map.values()) {
		if (rt.timer) clearTimeout(rt.timer);
		if (rt.expiryTimer) clearTimeout(rt.expiryTimer);
		if (rt.watchTimer) clearInterval(rt.watchTimer);
	}
	runtimes.delete(sessionID);
}

function clearAllSessions(): void {
	for (const sessionID of [...runtimes.keys()]) clearSession(sessionID);
}

function sessionId(ctx: ExtensionContext): string | undefined {
	try {
		return ctx.sessionManager.getSessionId() || undefined;
	} catch {
		return undefined;
	}
}

function branchEntries(ctx: ExtensionContext): unknown[] {
	return Array.from(ctx.sessionManager.getBranch() as Iterable<unknown>);
}

function isStaleCtxError(error: unknown): boolean {
	return /stale after session replacement/.test(String(error));
}

function readState(ctx: ExtensionContext): AutomationsState {
	return latestAutomationsState(branchEntries(ctx));
}

function updateStatus(ctx: ExtensionContext, state: AutomationsState): void {
	try {
		if (!ctx.hasUI) return;
		const active = state.automations.filter((auto) => auto.status === "active").length;
		ctx.ui.setStatus(STATUS_KEY, active > 0 ? `⏱ ${active}` : undefined);
	} catch (error) {
		if (!isStaleCtxError(error)) throw error;
	}
}

function notify(ctx: ExtensionContext, text: string, type: "info" | "warning" | "error" = "info"): void {
	try {
		if (ctx.hasUI) ctx.ui.notify(text, type);
	} catch (error) {
		if (!isStaleCtxError(error)) throw error;
	}
}

function findAutomation(state: AutomationsState, id: string): Automation | undefined {
	return state.automations.find((auto) => auto.id === id);
}

function replaceAutomation(state: AutomationsState, next: Automation): AutomationsState {
	return {
		version: 1,
		automations: state.automations.map((auto) => (auto.id === next.id ? next : auto)),
	};
}

function removeAutomation(state: AutomationsState, id: string): AutomationsState {
	return { version: 1, automations: state.automations.filter((auto) => auto.id !== id) };
}

function fileSignature(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

function execShell(command: string, cwd: string, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
	return new Promise((resolve) => {
		exec(
			command,
			{
				cwd,
				timeout: timeoutMs,
				maxBuffer: 1024 * 1024,
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				const text = `${stdout ?? ""}${stderr ?? ""}`.trim();
				const output = text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text;
				if (error) {
					const message =
						typeof (error as { message?: unknown }).message === "string"
							? (error as { message: string }).message
							: String(error);
					resolve({ ok: false, output: output || message });
				} else {
					resolve({ ok: true, output });
				}
			},
		);
	});
}

export default function automations(pi: ExtensionAPI) {
	function writeState(state: AutomationsState): void {
		pi.appendEntry(AUTOMATION_STATE_ENTRY, state);
	}

	function syncSession(ctx: ExtensionContext): void {
		const sid = sessionId(ctx);
		if (!sid) return;
		clearSession(sid);
		let state = readState(ctx);
		const now = Date.now();
		let changed = false;
		const updated = state.automations.map((auto) => {
			if (auto.status !== "active") return auto;
			// Leave in-flight automations alone; fireAutomation re-syncs when it finishes.
			if (inFlight.has(inFlightKey(sid, auto.id))) return auto;
			if (auto.expiresAt !== undefined && now >= auto.expiresAt) {
				changed = true;
				const { nextRunAt: _next, ...rest } = auto;
				return { ...rest, status: "done" as const, updatedAt: now };
			}
			if (auto.trigger.type === "watch") {
				armWatch(ctx, sid, auto);
				return auto;
			}
			const next = computeNextRun(auto.trigger, now);
			if (next === undefined) {
				changed = true;
				const { nextRunAt: _next, ...rest } = auto;
				return { ...rest, status: "done" as const, updatedAt: now };
			}
			if (auto.expiresAt !== undefined && next >= auto.expiresAt) {
				changed = true;
				const { nextRunAt: _next, ...rest } = auto;
				return { ...rest, status: "done" as const, updatedAt: now };
			}
			if (auto.nextRunAt !== next) changed = true;
			const nextAuto = { ...auto, nextRunAt: next };
			armTimer(ctx, sid, nextAuto, next);
			return nextAuto;
		});
		if (changed) {
			state = { version: 1, automations: updated };
			writeState(state);
		}
		updateStatus(ctx, state);
	}

	function armTimer(ctx: ExtensionContext, sid: string, auto: Automation, next: number): void {
		const rt: Runtime = {};
		runtimeFor(sid).set(auto.id, rt);
		const delay = Math.max(0, Math.min(next - Date.now(), MAX_TIMEOUT_MS));
		rt.timer = setTimeout(() => {
			const map = runtimes.get(sid);
			if (map?.get(auto.id) !== rt) return;
			rt.timer = undefined;
			map.delete(auto.id);
			if (Date.now() < next) {
				// Slept only the maximum Node timeout; continue toward `next`.
				try {
					syncSession(ctx);
				} catch (error) {
					if (!isStaleCtxError(error)) console.warn(`[automations] re-arm failed: ${String(error)}`);
				}
				return;
			}
			void fireAutomation(ctx, sid, auto.id).catch((error) => {
				if (!isStaleCtxError(error)) console.warn(`[automations] timer failed: ${String(error)}`);
			});
		}, delay);
		rt.timer.unref?.();
	}

	function armWatch(ctx: ExtensionContext, sid: string, auto: Automation): void {
		if (auto.trigger.type !== "watch") return;
		const path = auto.trigger.path;
		const rt: Runtime = { watchSig: fileSignature(path) };
		runtimeFor(sid).set(auto.id, rt);
		rt.watchTimer = setInterval(() => {
			const map = runtimes.get(sid);
			if (map?.get(auto.id) !== rt || rt.busy) return;
			const sig = fileSignature(path);
			if (sig === rt.watchSig) return;
			rt.watchSig = sig;
			rt.busy = true;
			void fireAutomation(ctx, sid, auto.id).finally(() => {
				rt.busy = false;
			});
		}, WATCH_POLL_MS);
		rt.watchTimer.unref?.();
		armExpiryTimer(ctx, sid, auto, rt);
	}

	function armExpiryTimer(ctx: ExtensionContext, sid: string, auto: Automation, rt: Runtime): void {
		const expiresAt = auto.expiresAt;
		if (expiresAt === undefined) return;
		const delay = Math.max(0, Math.min(expiresAt - Date.now(), MAX_TIMEOUT_MS));
		rt.expiryTimer = setTimeout(() => {
			const map = runtimes.get(sid);
			if (map?.get(auto.id) !== rt) return;
			rt.expiryTimer = undefined;
			try {
				if (Date.now() < expiresAt) {
					// Slept only the maximum Node timeout; re-sync re-arms toward expiresAt.
					syncSession(ctx);
					return;
				}
				const state = readState(ctx);
				const latest = findAutomation(state, auto.id);
				if (!latest || latest.status !== "active") {
					syncSession(ctx);
					return;
				}
				const { nextRunAt: _next, ...rest } = latest;
				const done: Automation = { ...rest, status: "done", updatedAt: Date.now() };
				writeState(replaceAutomation(state, done));
				syncSession(ctx);
			} catch (error) {
				if (!isStaleCtxError(error)) console.warn(`[automations] expiry timer failed: ${String(error)}`);
			}
		}, delay);
		rt.expiryTimer.unref?.();
	}

	async function fireAutomation(ctx: ExtensionContext, sid: string, id: string): Promise<void> {
		const current = sessionId(ctx);
		if (current !== sid) return;
		const key = inFlightKey(sid, id);
		if (inFlight.has(key)) return;
		inFlight.add(key);
		try {
			clearRuntime(sid, id);
			let state = readState(ctx);
			const auto = findAutomation(state, id);
			if (!auto || auto.status !== "active") return;
			const now = Date.now();
			if (auto.expiresAt !== undefined && now >= auto.expiresAt) {
				const { nextRunAt: _next, ...rest } = auto;
				const done: Automation = { ...rest, status: "done", updatedAt: now };
				writeState(replaceAutomation(state, done));
				return;
			}

			let outcome: "completed" | "failed" | "skipped" = "completed";
			let output = "";
			try {
				if (auto.action.type === "prompt") {
					if (ctx.mode === "print" || ctx.mode === "json") {
						outcome = "skipped";
						output = "prompt actions only run in TUI/RPC sessions";
					} else {
						const text = `[automation: ${auto.name}]\n${auto.action.prompt}`;
						if (ctx.isIdle()) pi.sendUserMessage(text);
						else pi.sendUserMessage(text, { deliverAs: "followUp" });
						output = "prompted session";
					}
				} else {
					const result = await execShell(auto.action.command, ctx.cwd, SHELL_TIMEOUT_MS);
					outcome = result.ok ? "completed" : "failed";
					output = result.output || (result.ok ? "ok" : "command failed");
					notify(ctx, `Automation "${auto.name}": ${result.ok ? "ok" : "failed"}${output ? ` — ${output.slice(0, 120)}` : ""}`, result.ok ? "info" : "warning");
				}
			} catch (error) {
				outcome = "failed";
				output = error instanceof Error ? error.message : String(error);
			}

			// Re-read so an update/pause/delete during an async action is respected.
			state = readState(ctx);
			const latest = findAutomation(state, id);
			if (!latest || latest.status !== "active") return;
			const finished = Date.now();
			const isWatch = latest.trigger.type === "watch";
			const nextTriggerRun = isWatch ? undefined : computeNextRun(latest.trigger, finished);
			const expired = latest.expiresAt !== undefined && finished >= latest.expiresAt;
			// An `at` automation stays active after a manual run if its scheduled time is
			// still in the future; otherwise (missed or just fired) it is done.
			const atPending =
				latest.trigger.type === "at" && nextTriggerRun !== undefined && nextTriggerRun > finished;
			const triggerDone =
				latest.trigger.type === "at" ? !atPending : !isWatch && nextTriggerRun === undefined;
			const done = triggerDone || expired;
			const nextExpiresFirst =
				!isWatch && nextTriggerRun !== undefined && latest.expiresAt !== undefined && nextTriggerRun >= latest.expiresAt;
			const next: Automation = {
				...latest,
				runCount: latest.runCount + 1,
				lastRunAt: finished,
				lastOutcome: outcome,
				lastOutput: output,
				updatedAt: finished,
				...(done || nextExpiresFirst
					? { status: "done", nextRunAt: undefined }
					: isWatch
						? { nextRunAt: undefined }
						: { nextRunAt: nextTriggerRun }),
			};
			const cleanNext: Automation = { ...next };
			if (cleanNext.nextRunAt === undefined) delete cleanNext.nextRunAt;
			writeState(replaceAutomation(state, cleanNext));
		} finally {
			inFlight.delete(key);
			try {
				syncSession(ctx);
			} catch (error) {
				if (!isStaleCtxError(error)) console.warn(`[automations] sync after run failed: ${String(error)}`);
			}
		}
	}

	function createAutomation(
		ctx: ExtensionContext,
		params: {
			name: string;
			trigger: unknown;
			action: unknown;
			expires?: string;
		},
	): Automation {
		const now = Date.now();
		const trigger = parseTriggerMeta(params.trigger, now, { cwd: ctx.cwd });
		const action = normalizeAction(params.action);
		if (!action) throw new Error("Action must be a prompt or shell action");
		const name = params.name.trim();
		if (!name) throw new Error("Automation needs a name");
		if (trigger.type === "at" && trigger.at <= now) throw new Error("`at` time must be in the future");
		const expiresAt = parseExpiresMs(params.expires, now, trigger.tz);
		if (expiresAt !== undefined && expiresAt <= now) throw new Error("`expires` must be in the future");
		const first = computeNextRun(trigger, now);
		if (expiresAt !== undefined && first !== undefined && expiresAt <= first) {
			throw new Error("The automation expires before it first runs");
		}
		const id = `aut_${randomUUID().slice(0, 8)}`;
		const auto: Automation = {
			id,
			name,
			trigger,
			action,
			status: "active",
			createdAt: now,
			updatedAt: now,
			...(first !== undefined ? { nextRunAt: first } : {}),
			...(expiresAt !== undefined ? { expiresAt } : {}),
			runCount: 0,
		};
		const state = readState(ctx);
		writeState({ version: 1, automations: [...state.automations, auto] });
		syncSession(ctx);
		return auto;
	}

	const triggerSchema = Type.Union([
		Type.Object({
			type: Type.Literal("at"),
			at: Type.String({ description: 'When to run: "in 20 minutes", an ISO instant, or "2026-10-27T09:00"' }),
			tz: Type.Optional(Type.String({ description: "IANA timezone for wall-clock times, e.g. Europe/Berlin" })),
		}),
		Type.Object({
			type: Type.Literal("every"),
			every: Type.String({ description: 'Repeat interval, e.g. "1 hour", "30m", "7 days"' }),
			tz: Type.Optional(Type.String({ description: "IANA timezone" })),
		}),
		Type.Object({
			type: Type.Literal("cron"),
			cron: Type.String({ description: 'Five-field cron, e.g. "0 9 * * 1-5"' }),
			tz: Type.Optional(Type.String({ description: "IANA timezone, e.g. Europe/Berlin" })),
		}),
		Type.Object({
			type: Type.Literal("watch"),
			path: Type.String({ description: "File or directory path to watch for changes (mtime/size/existence)" }),
		}),
	]);

	const actionSchema = Type.Union([
		Type.Object({
			type: Type.Literal("prompt"),
			prompt: Type.String({ description: "Prompt injected into the current session when the trigger fires" }),
		}),
		Type.Object({
			type: Type.Literal("shell"),
			command: Type.String({ description: "Shell command to run when the trigger fires" }),
		}),
	]);

	pi.registerTool({
		name: "automation_create",
		label: "Create automation",
		description:
			"Create a timer or file watcher for this session: runs a prompt or shell command once at a time, every interval, on a cron schedule, or when a file changes. Use this instead of sleeping, polling, or waiting in a loop.",
		parameters: Type.Object({
			name: Type.String({ description: "Short label shown in lists" }),
			trigger: triggerSchema,
			action: actionSchema,
			expires: Type.Optional(
				Type.String({ description: 'When it stops for good: "in 8 hours", an instant, or a wall-clock time' }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const auto = createAutomation(ctx, params);
			return {
				content: [{ type: "text", text: `Created automation: ${describeAutomation(auto)}` }],
				details: { automation: auto },
			};
		},
	});

	pi.registerTool({
		name: "automation_list",
		label: "List automations",
		description: "List this session's automations with trigger, status, next run, and last result.",
		parameters: Type.Object({
			includeDone: Type.Optional(Type.Boolean({ description: "Also list completed/expired automations" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = readState(ctx);
			const list = params.includeDone
				? state.automations
				: state.automations.filter((auto) => auto.status !== "done");
			return {
				content: [
					{
						type: "text",
						text: list.length === 0 ? "No automations." : list.map(describeAutomation).join("\n"),
					},
				],
				details: { automations: list },
			};
		},
	});

	pi.registerTool({
		name: "automation_update",
		label: "Update automation",
		description:
			"Update an automation in place; omitted fields stay unchanged. A new trigger or expires reactivates a done automation (paused stays paused).",
		parameters: Type.Object({
			id: Type.String({ description: "Automation ID from automation_list" }),
			name: Type.Optional(Type.String()),
			trigger: Type.Optional(triggerSchema),
			action: Type.Optional(actionSchema),
			expires: Type.Optional(
				Type.Union([Type.String(), Type.Literal(false)], {
					description: 'New expiry, or false to remove it',
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = readState(ctx);
			const existing = findAutomation(state, params.id);
			if (!existing) throw new Error(`No automation ${params.id}`);
			const now = Date.now();
			const triggerChanged = params.trigger !== undefined;
			const nextTrigger =
				params.trigger !== undefined
					? parseTriggerMeta(params.trigger, now, { cwd: ctx.cwd })
					: existing.trigger;
			if (triggerChanged && nextTrigger.type === "at" && nextTrigger.at <= now) {
				throw new Error("`at` time must be in the future");
			}
			const nextAction = params.action !== undefined ? normalizeAction(params.action) : existing.action;
			if (!nextAction) throw new Error("Action must be a prompt or shell action");
			const expiresChanged = params.expires !== undefined;
			let expiresAt = existing.expiresAt;
			if (params.expires === false) expiresAt = undefined;
			else if (typeof params.expires === "string") {
				expiresAt = parseExpiresMs(params.expires, now, nextTrigger.tz);
				if (expiresAt !== undefined && expiresAt <= now) throw new Error("`expires` must be in the future");
			}
			const reactivate = existing.status === "done" && (triggerChanged || expiresChanged);
			const status = reactivate ? "active" : existing.status;
			const candidate: Automation = {
				...existing,
				name: typeof params.name === "string" && params.name.trim() ? params.name.trim() : existing.name,
				trigger: nextTrigger,
				action: nextAction,
				status,
				updatedAt: now,
				...(expiresAt !== undefined ? { expiresAt } : {}),
			};
			if (expiresAt === undefined) delete candidate.expiresAt;
			if (status === "active") {
				const next = computeNextRun(nextTrigger, now);
				if (next === undefined && nextTrigger.type !== "watch") {
					throw new Error("Trigger has no future run");
				}
				if (next !== undefined && expiresAt !== undefined && expiresAt <= next) {
					throw new Error("The automation expires before it first runs");
				}
				if (next !== undefined) candidate.nextRunAt = next;
				else delete candidate.nextRunAt;
			} else {
				delete candidate.nextRunAt;
			}
			writeState(replaceAutomation(state, candidate));
			syncSession(ctx);
			return {
				content: [{ type: "text", text: `Updated automation: ${describeAutomation(candidate)}` }],
				details: { automation: candidate },
			};
		},
	});

	pi.registerTool({
		name: "automation_pause",
		label: "Pause automation",
		description: "Pause an automation. It keeps its settings and does not run until resumed.",
		parameters: Type.Object({ id: Type.String({ description: "Automation ID" }) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = readState(ctx);
			const existing = findAutomation(state, params.id);
			if (!existing) throw new Error(`No automation ${params.id}`);
			const next: Automation = { ...existing, status: "paused", updatedAt: Date.now() };
			delete next.nextRunAt;
			writeState(replaceAutomation(state, next));
			syncSession(ctx);
			return {
				content: [{ type: "text", text: `Paused automation: ${describeAutomation(next)}` }],
				details: { automation: next },
			};
		},
	});

	pi.registerTool({
		name: "automation_resume",
		label: "Resume automation",
		description:
			"Resume a paused automation. A missed `at` runs once; repeating timers resume at their next slot; file watches resume watching.",
		parameters: Type.Object({ id: Type.String({ description: "Automation ID" }) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = readState(ctx);
			const existing = findAutomation(state, params.id);
			if (!existing) throw new Error(`No automation ${params.id}`);
			const now = Date.now();
			const next: Automation = { ...existing, status: "active", updatedAt: now };
			const nextRun = computeNextRun(existing.trigger, now);
			if (nextRun !== undefined) next.nextRunAt = nextRun;
			else delete next.nextRunAt;
			writeState(replaceAutomation(state, next));
			syncSession(ctx);
			return {
				content: [{ type: "text", text: `Resumed automation: ${describeAutomation(next)}` }],
				details: { automation: next },
			};
		},
	});

	pi.registerTool({
		name: "automation_delete",
		label: "Delete automation",
		description: "Delete an automation for good.",
		parameters: Type.Object({ id: Type.String({ description: "Automation ID" }) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = readState(ctx);
			if (!findAutomation(state, params.id)) throw new Error(`No automation ${params.id}`);
			writeState(removeAutomation(state, params.id));
			syncSession(ctx);
			return {
				content: [{ type: "text", text: `Deleted automation ${params.id}.` }],
				details: { id: params.id, removed: true },
			};
		},
	});

	pi.registerTool({
		name: "automation_run",
		label: "Run automation now",
		description:
			"Run an active timer automation once now without deleting it. A future `at` automation stays scheduled; file watches run only on change.",
		parameters: Type.Object({ id: Type.String({ description: "Automation ID" }) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = readState(ctx);
			const existing = findAutomation(state, params.id);
			if (!existing) throw new Error(`No automation ${params.id}`);
			if (existing.status !== "active") throw new Error("Resume the automation before running it");
			if (existing.trigger.type === "watch") throw new Error("A watch automation runs only when its file changes");
			const sid = sessionId(ctx);
			if (!sid) throw new Error("No active session");
			await fireAutomation(ctx, sid, params.id);
			const updated = findAutomation(readState(ctx), params.id);
			return {
				content: [
					{
						type: "text",
						text: updated ? describeAutomation(updated) : `Ran automation ${params.id}.`,
					},
				],
				details: { automation: updated },
			};
		},
	});

	pi.registerCommand("automation", {
		description:
			"Manage this session's timers and watchers: /automation <request> (e.g. 'remind me in 20 minutes to check CI')",
		hideSourceTag: true,
		handler: async (args, ctx) => {
			const request = args.trim();
			if (!request || request === "list") {
				const state = readState(ctx);
				ctx.ui.notify(
					state.automations.length === 0
						? "No automations."
						: state.automations.map(describeAutomation).join("\n"),
					"info",
				);
				return;
			}
			const prompt = [
				"Manage this session's automations.",
				"",
				`Request: ${request}`,
				"",
				"Use the automation tools: automation_create to add one, and automation_list, automation_update, automation_pause, automation_resume, automation_delete, or automation_run to manage them. Their descriptions explain triggers and actions. Never sleep or poll in a loop when an automation can wake you later.",
				"",
				"Reply in one line: what changed and when it runs.",
			].join("\n");
			if (ctx.isIdle()) pi.sendUserMessage(prompt);
			else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		try {
			clearAllSessions();
			syncSession(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) console.warn(`[automations] session start failed: ${String(error)}`);
		}
	});

	pi.on("session_tree", async (_event, ctx) => {
		try {
			syncSession(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) console.warn(`[automations] tree navigation failed: ${String(error)}`);
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const sid = sessionId(ctx);
		if (sid) clearSession(sid);
	});
}
