/**
 * goal-loop — a deliberately small persistent `/goal` loop.
 *
 * One objective, one lifecycle status, and one continuation rule. No task tree
 * (use `rpiv-todo`'s `todo` tool), no ledger, no auditor, no separate sched.
 *
 * Commands:
 *   /goal <objective> --check <command>  start/replace the complete goal
 *   /goal                  show status (same as /goal status)
 *   /goal pause            stop auto-continuations
 *   /goal resume           resume an active/paused goal and kick it off
 *   /goal stop             clear the goal
 *   /goal check <command>  update the check on an existing goal
 *   /goal interval <min>   set the delay between auto-continuations in minutes (0=immediate)
 *   /goal questions on|off control auto-answering of routine open questions
 *
 * Loop policy:
 * - On `agent_settled` while a goal is active and Pi is idle, wait `intervalMs`
 *   then inject one continuation user message. A human input cancels the pending
 *   timer; the loop resumes after that turn if the goal is still active.
 * - If the model ends with a routine open question (trailing question mark or
 *   awaiting phrase) and `answerQuestions` is on, the continuation asks the
 *   model to answer it itself from the goal + repository context and continue.
 * - A question or legacy `Awaiting input:` marker never pauses the goal: the
 *   continuation asks the model to resolve it itself and keep working. Only an
 *   explicit `/goal pause` pauses; human input reactivates legacy paused goals
 *   unless the user explicitly paused them.
 * - Aborts/errors and stalled continuations never kill the goal: they keep it
 *   active and reschedule with bounded exponential backoff. `maxStalledSpins`
 *   only controls when the backoff steps up.
 * - Session start/tree navigation re-arms an active goal instead of dropping
 *   the loop; a timer that fires while busy requeues itself.
 * - Completion is explicit through `complete_goal`, which refuses to finish
 *   while any `rpiv-todo` task is still open, without a stored check, or while
 *   the stored check command exits non-zero.
 *
 * TUI-only, like todo-reconcile: headless/print/RPC sessions must not receive
 * unsolicited turns.
 *
 * Config: `<agentDir>/goal-loop.json` (or `$PI_CODING_AGENT_DIR/goal-loop.json`).
 */
import { exec } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	GOAL_STATE_ENTRY,
	buildContinuation,
	buildKickoff,
	buildQuestionContinuation,
	buildRecoveryContinuation,
	classifyQuestion,
	createGoalState,
	hasProgressSince,
	isNonVoluntaryStop,
	latestGoalState,
	latestOpenTodoTasks,
	lastAssistantInfo,
	parseGoalConfig,
	parseGoalInput,
	type GoalConfig,
	type GoalState,
} from "./shared/goal.ts";

const CONFIG_FILE_NAME = "goal-loop.json";
const STATUS_KEY = "goal-loop";

function configPath(): string {
	const override = process.env.PI_CODING_AGENT_DIR?.trim();
	return join(override || getAgentDir(), CONFIG_FILE_NAME);
}

function readRawConfig(): Record<string, unknown> {
	try {
		if (!existsSync(configPath())) return {};
		const parsed: unknown = JSON.parse(readFileSync(configPath(), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

export function loadConfig(): GoalConfig {
	return parseGoalConfig(readRawConfig());
}

function saveConfig(cfg: GoalConfig): void {
	try {
		mkdirSync(dirname(configPath()), { recursive: true });
		writeFileSync(configPath(), `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
	} catch {
		// Persistence is best effort; the in-memory loop still works.
	}
}

interface Transient {
	timer?: ReturnType<typeof setTimeout>;
	lastBoundaryIndex?: number;
	stalledSpins: number;
	retrySpins: number;
	warnedStall: boolean;
}

const MAX_BACKOFF_MULTIPLIER = 8;

function backoffDelay(baseMs: number, stalledSpins: number, threshold: number): number {
	if (baseMs <= 0 || stalledSpins <= 0) return Math.max(0, baseMs);
	const steps = Math.floor(stalledSpins / Math.max(1, threshold));
	const multiplier = Math.min(2 ** Math.min(steps, 3), MAX_BACKOFF_MULTIPLIER);
	return baseMs * multiplier;
}

interface CheckResult {
	ok: boolean;
	exitCode: number | null;
	output: string;
	timedOut: boolean;
}

const CHECK_OUTPUT_TAIL = 4000;

function runGoalCheck(command: string, cwd: string, timeoutMs: number): Promise<CheckResult> {
	return new Promise((resolve) => {
		exec(
			command,
			{ cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
			(error, stdout, stderr) => {
				const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
				const err = error as (Error & { code?: unknown; killed?: boolean }) | null;
				const exitCode = !error ? 0 : typeof err?.code === "number" ? err.code : null;
				resolve({
					ok: !error,
					exitCode,
					output: output.length > CHECK_OUTPUT_TAIL ? `…${output.slice(-CHECK_OUTPUT_TAIL)}` : output,
					timedOut: Boolean(err?.killed),
				});
			},
		);
	});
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

function isStaleCtxError(e: unknown): boolean {
	return /stale after session replacement/.test(String(e));
}

function shortObjective(objective: string): string {
	const line = objective.split("\n")[0].trim();
	return line.length > 48 ? `${line.slice(0, 48)}…` : line;
}

export default function goalLoop(pi: ExtensionAPI) {
	const states = new Map<string, Transient>();

	function clearTimer(id: string | undefined): void {
		if (!id) return;
		const state = states.get(id);
		if (!state?.timer) return;
		clearTimeout(state.timer);
		state.timer = undefined;
	}

	function resetTransient(id: string | undefined): void {
		if (!id) return;
		const state = states.get(id);
		if (!state) return;
		clearTimer(id);
		state.lastBoundaryIndex = undefined;
		state.stalledSpins = 0;
		state.retrySpins = 0;
		state.warnedStall = false;
	}

	function transient(id: string): Transient {
		let state = states.get(id);
		if (!state) {
			state = { stalledSpins: 0, retrySpins: 0, warnedStall: false };
			states.set(id, state);
		}
		return state;
	}

	function setStatus(ctx: ExtensionContext, text: string | undefined): void {
		try {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, text);
		} catch (e) {
			if (!isStaleCtxError(e)) throw e;
		}
	}

	function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
		try {
			if (ctx.hasUI) ctx.ui.notify(message, type);
		} catch (e) {
			if (!isStaleCtxError(e)) throw e;
		}
	}

	function renderStatus(ctx: ExtensionContext, state: GoalState | undefined): void {
		if (!state || state.status === "cleared") {
			setStatus(ctx, undefined);
			return;
		}
		if (state.status === "active") {
			setStatus(ctx, `goal: ${shortObjective(state.objective)}`);
		} else if (state.status === "paused") {
			setStatus(ctx, `goal paused${state.awaitingInput ? " (waiting input)" : ""}`);
		} else if (state.status === "complete") {
			setStatus(ctx, "goal complete");
		}
	}

	function writeState(ctx: ExtensionContext, next: GoalState): void {
		pi.appendEntry(GOAL_STATE_ENTRY, next);
		renderStatus(ctx, next);
	}

	function updateState(
		ctx: ExtensionContext,
		prev: GoalState,
		patch: Partial<GoalState>,
	): GoalState {
		const next: GoalState = {
			...prev,
			...patch,
			version: 1,
			updatedAt: new Date().toISOString(),
		};
		if (!("pauseReason" in patch)) delete next.pauseReason;
		if (!("awaitingInput" in patch)) delete next.awaitingInput;
		if ("check" in patch && !patch.check) delete next.check;
		writeState(ctx, next);
		return next;
	}

	function pauseForInput(ctx: ExtensionContext, prev: GoalState, reason: string): void {
		updateState(ctx, prev, {
			status: "paused",
			pauseReason: reason,
			awaitingInput: true,
		});
		notify(ctx, `Goal paused: ${reason}. Reply to continue.`, "warning");
	}

	function stopLoopForGoal(ctx: ExtensionContext, id: string | undefined): void {
		clearTimer(id);
		resetTransient(id);
	}

	function scheduleContinuation(
		ctx: ExtensionContext,
		id: string,
		state: GoalState,
		message: string,
		delayMs: number,
	): void {
		clearTimer(id);
		const tr = transient(id);
		tr.timer = setTimeout(() => {
			try {
				if (tr.timer) {
					tr.timer = undefined;
				}
				if (ctx.mode !== "tui") return;
				const current = latestGoalState(branchEntries(ctx));
				if (!current || current.status !== "active") return;
				if (!ctx.isIdle()) {
					scheduleContinuation(ctx, id, current, message, delayMs);
					return;
				}
				pi.sendUserMessage(message);
			} catch (e) {
				if (!isStaleCtxError(e)) {
					console.warn(`[goal-loop] continuation failed: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
		}, delayMs);
		tr.timer.unref?.();
		renderStatus(ctx, state);
	}

	function handleSettle(event: { aborted?: boolean }, ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		if (!ctx.isIdle()) return;
		const id = sessionId(ctx);
		if (!id) return;

		const entries = branchEntries(ctx);
		const state = latestGoalState(entries);
		if (!state || state.status !== "active") {
			stopLoopForGoal(ctx, id);
			renderStatus(ctx, state);
			return;
		}

		const cfg = loadConfig();
		if (!cfg.enabled) {
			clearTimer(id);
			return;
		}

		const tr = transient(id);
		const assistant = lastAssistantInfo(entries);
		if (event.aborted || isNonVoluntaryStop(assistant?.stopReason)) {
			const reason = event.aborted
				? "run aborted"
				: `run stopped (${assistant?.stopReason ?? "unknown"})`;
			tr.retrySpins += 1;
			tr.lastBoundaryIndex = entries.length;
			const delay = backoffDelay(cfg.intervalMs, tr.retrySpins, 1);
			scheduleContinuation(
				ctx,
				id,
				state,
				buildRecoveryContinuation(state.objective, reason, state.check),
				delay,
			);
			return;
		}
		tr.retrySpins = 0;

		const question = classifyQuestion(assistant);
		// `awaiting` is treated like a routine question: the goal agent resolves
		// it itself. It must never pause the loop waiting for pseudo user input.
		const needsAnswer = question === "awaiting" || question === "answerable";
		if (needsAnswer && !cfg.answerQuestions) {
			stopLoopForGoal(ctx, id);
			pauseForInput(ctx, state, "open question (auto-answer disabled)");
			return;
		}

		const progressed =
			tr.lastBoundaryIndex === undefined || hasProgressSince(entries, tr.lastBoundaryIndex);
		tr.stalledSpins = progressed ? 0 : tr.stalledSpins + 1;
		if (progressed) tr.warnedStall = false;
		if (!progressed && tr.stalledSpins === cfg.maxStalledSpins && !tr.warnedStall) {
			tr.warnedStall = true;
			notify(
				ctx,
				`Goal still active after ${tr.stalledSpins} stalled continuations; backing off and continuing.`,
				"warning",
			);
		}

		const message = needsAnswer
			? buildQuestionContinuation(state.objective, state.check)
			: buildContinuation(state.objective, {
					stalledSpins: tr.stalledSpins,
					check: state.check,
				});
		tr.lastBoundaryIndex = entries.length;
		scheduleContinuation(
			ctx,
			id,
			state,
			message,
			backoffDelay(cfg.intervalMs, tr.stalledSpins, cfg.maxStalledSpins),
		);
	}

	pi.registerTool({
		name: "complete_goal",
		label: "Complete goal",
		description:
			"Mark the active /goal objective complete. Call only when the whole goal is satisfied and the stored check command exits 0; include a concise summary of what was done.",
		parameters: Type.Object({
			summary: Type.Optional(Type.String({ description: "Short summary of the completed work" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const entries = branchEntries(ctx);
			const current = latestGoalState(entries);
			if (!current || current.status !== "active") {
				return {
					content: [{ type: "text", text: "No active goal to complete." }],
					details: {},
				};
			}
			const openTasks = latestOpenTodoTasks(entries);
			const checkCommand = current.check;
			const blockers: string[] = [];
			if (openTasks.length > 0) {
				const shown = openTasks
					.slice(0, 10)
					.map((t) => `#${t.id} [${t.status}] ${t.subject}`)
					.join("\n");
				const more = openTasks.length > 10 ? `\n…and ${openTasks.length - 10} more` : "";
				blockers.push(`${openTasks.length} todo task(s) are still open:\n${shown}${more}`);
			}
			if (!checkCommand) {
				blockers.push("no check is stored. Set one with `/goal check <command>`.");
			}
			if (blockers.length > 0) {
				return {
					content: [
						{
							type: "text",
							text: `Goal not marked complete:\n- ${blockers.join("\n- ")}\nFix these, then call complete_goal again.`,
						},
					],
					details: { objective: current.objective, openTasks, check: checkCommand },
				};
			}

			const summary = typeof params.summary === "string" ? params.summary.trim() : "";
			const cfg = loadConfig();
			const checkResult = await runGoalCheck(checkCommand, ctx.cwd, cfg.checkTimeoutMs);
			if (!checkResult.ok) {
				const status = checkResult.timedOut
					? `timed out after ${cfg.checkTimeoutMs}ms`
					: `exited with code ${checkResult.exitCode ?? "unknown"}`;
				const output = checkResult.output ? `\nOutput:\n${checkResult.output}` : "";
				return {
					content: [
						{
							type: "text",
							text: `Goal not marked complete: check ${status}.\nCommand: ${checkCommand}${output}\nFix the failure and call complete_goal again.`,
						},
					],
					details: { objective: current.objective, check: checkCommand, result: checkResult },
				};
			}

			updateState(ctx, current, { status: "complete" });
			return {
				content: [
					{
						type: "text",
						text: `Goal marked complete (check passed: ${checkCommand})${summary ? `: ${summary}` : ""}. Stop now; do not start another tool call.`,
					},
				],
				details: { objective: current.objective, summary, check: checkCommand, result: checkResult },
			};
		},
	});

	const goalCommand = {
		description: "Run a sticky persistent goal loop: /goal <objective> --check <command> (or /goal [status|pause|resume|stop|interval <minutes>|questions on|off|check <cmd>])",
		// Hide Pi's noisy `[u:git:github.com/...]` autocomplete tag for /goal.
		hideSourceTag: true,
		handler: async (args, ctx) => {
			const raw = args.trim();
			const lower = raw.toLowerCase();

			if (!raw || lower === "status") {
				const state = latestGoalState(branchEntries(ctx));
				const cfg = loadConfig();
				const lines = [
					"goal-loop",
					`config: ${configPath()}`,
					`enabled=${cfg.enabled} interval=${cfg.intervalMs / 60_000}min answerQuestions=${cfg.answerQuestions} maxStalledSpins=${cfg.maxStalledSpins} checkTimeoutMs=${cfg.checkTimeoutMs}`,
				];
				if (!state) {
					lines.push("No goal set.");
				} else {
					lines.push(
						`status=${state.status}${state.awaitingInput ? " (awaiting input)" : ""}`,
						`objective: ${state.objective}`,
						...(state.pauseReason ? [`pauseReason: ${state.pauseReason}`] : []),
						`check: ${state.check ?? "(missing)"}`,
					);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (lower === "pause") {
				const state = latestGoalState(branchEntries(ctx));
				if (!state || state.status !== "active") {
					ctx.ui.notify("No active goal to pause.", "warning");
					return;
				}
				stopLoopForGoal(ctx, sessionId(ctx));
				updateState(ctx, state, { status: "paused", pauseReason: "paused by user" });
				ctx.ui.notify("Goal paused.", "info");
				return;
			}

			if (lower === "resume") {
				const state = latestGoalState(branchEntries(ctx));
				if (!state) {
					ctx.ui.notify("No goal to resume. Start one with /goal <objective>.", "warning");
					return;
				}
				const id = sessionId(ctx);
				stopLoopForGoal(ctx, id);
				const next = updateState(ctx, state, { status: "active" });
				ctx.ui.notify("Goal resumed.", "info");
				if (ctx.isIdle() && id) {
					const tr = transient(id);
					tr.lastBoundaryIndex = branchEntries(ctx).length;
					scheduleContinuation(
						ctx,
						id,
						next,
						buildContinuation(next.objective, { check: next.check }),
						0,
					);
				}
				return;
			}

			if (lower === "stop" || lower === "clear") {
				const state = latestGoalState(branchEntries(ctx));
				stopLoopForGoal(ctx, sessionId(ctx));
				if (state) updateState(ctx, state, { status: "cleared", pauseReason: "cleared by user" });
				renderStatus(ctx, undefined);
				ctx.ui.notify("Goal cleared.", "info");
				return;
			}

			const checkMatch = /^check(?:\s+([\s\S]*))?$/i.exec(raw);
			if (checkMatch) {
				const state = latestGoalState(branchEntries(ctx));
				if (!state || (state.status !== "active" && state.status !== "paused")) {
					ctx.ui.notify("No active or paused goal to attach a check to.", "warning");
					return;
				}
				const value = (checkMatch[1] ?? "").trim();
				if (!value) {
					ctx.ui.notify(`check: ${state.check ?? "(none)"}`, "info");
					return;
				}
				if (value.toLowerCase() === "clear" || value.toLowerCase() === "none") {
					ctx.ui.notify("A goal must have a check. Use /goal stop to end the goal or set a new check.", "warning");
					return;
				}
				updateState(ctx, state, { check: value });
				ctx.ui.notify(`Check set: ${value}`, "info");
				return;
			}

			if (lower === "interval" || lower.startsWith("interval ")) {
				const value = raw.slice("interval".length).trim();
				const cfg = loadConfig();
				if (!value) {
					ctx.ui.notify(`goal-loop interval=${cfg.intervalMs / 60_000}min`, "info");
					return;
				}
				const parsed = Number(value);
				if (!Number.isFinite(parsed) || parsed < 0) {
					ctx.ui.notify("Usage: /goal interval <minutes> (0 = immediate)", "error");
					return;
				}
				const next = { ...cfg, intervalMs: Math.round(parsed * 60_000) };
				saveConfig(next);
				ctx.ui.notify(`goal-loop interval=${next.intervalMs / 60_000}min.`, "info");
				return;
			}

			if (lower === "questions" || lower.startsWith("questions ")) {
				const value = raw.slice("questions".length).trim().toLowerCase();
				const cfg = loadConfig();
				if (!value) {
					ctx.ui.notify(`goal-loop answerQuestions=${cfg.answerQuestions}`, "info");
					return;
				}
				if (value !== "on" && value !== "off") {
					ctx.ui.notify("Usage: /goal questions on|off", "error");
					return;
				}
				const next = { ...cfg, answerQuestions: value === "on" };
				saveConfig(next);
				ctx.ui.notify(`goal-loop answerQuestions=${next.answerQuestions}.`, "info");
				return;
			}

			// Start/replace a goal. The spec must be complete: objective + check.
			const parsed = parseGoalInput(raw);
			if (parsed.error) {
				ctx.ui.notify(parsed.error, "error");
				return;
			}
			const id = sessionId(ctx);
			stopLoopForGoal(ctx, id);
			const state: GoalState = { ...createGoalState(parsed.objective ?? raw), check: parsed.check };
			writeState(ctx, state);
			const cfg = loadConfig();
			ctx.ui.notify(
				`Goal started (check: ${state.check}; interval=${cfg.intervalMs / 60_000}min, answerQuestions=${cfg.answerQuestions}).`,
				"info",
			);
			const kickoff = buildKickoff(state.objective, { check: state.check });
			if (ctx.isIdle()) pi.sendUserMessage(kickoff);
			else pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
		},
	};
	pi.registerCommand("goal", goalCommand);

	pi.on("agent_settled", async (event, ctx) => {
		try {
			handleSettle(event, ctx);
		} catch (e) {
			if (!isStaleCtxError(e)) {
				console.warn(`[goal-loop] settle failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	});

	pi.on("input", async (event, ctx) => {
		try {
			if (event.source === "extension") return;
			const id = sessionId(ctx);
			if (!id) return;
			clearTimer(id);
			resetTransient(id);
			const state = latestGoalState(branchEntries(ctx));
			if (state?.status === "paused" && state.pauseReason !== "paused by user") {
				updateState(ctx, state, { status: "active" });
			}
		} catch (e) {
			if (!isStaleCtxError(e)) {
				console.warn(`[goal-loop] input handling failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	});

	function rearmActiveGoal(ctx: ExtensionContext): void {
		const id = sessionId(ctx);
		stopLoopForGoal(ctx, id);
		const entries = branchEntries(ctx);
		const state = latestGoalState(entries);
		renderStatus(ctx, state);
		if (!id || !state || state.status !== "active") return;
		const cfg = loadConfig();
		if (!cfg.enabled || ctx.mode !== "tui") return;
		const tr = transient(id);
		tr.lastBoundaryIndex = entries.length;
		scheduleContinuation(
			ctx,
			id,
			state,
			buildContinuation(state.objective, { check: state.check }),
			cfg.intervalMs,
		);
	}

	pi.on("session_start", async (_event, ctx) => {
		try {
			rearmActiveGoal(ctx);
		} catch (e) {
			if (!isStaleCtxError(e)) {
				console.warn(`[goal-loop] session start failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	});

	pi.on("session_tree", async (_event, ctx) => {
		try {
			rearmActiveGoal(ctx);
		} catch (e) {
			if (!isStaleCtxError(e)) {
				console.warn(`[goal-loop] tree navigation failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const id = sessionId(ctx);
		if (!id) return;
		clearTimer(id);
		states.delete(id);
	});
}
