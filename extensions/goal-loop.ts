/**
 * goal-loop — a deliberately small persistent `/goal` loop.
 *
 * One objective, one lifecycle status, and one continuation rule. No task tree
 * (use `rpiv-todo`'s `todo` tool), no ledger, no auditor, no separate sched.
 *
 * Commands:
 *   /goal <objective>       start or replace the goal and kick off work
 *   /goal                  show status (same as /goal status)
 *   /goal pause            stop auto-continuations
 *   /goal resume           resume an active/paused goal and kick it off
 *   /goal stop             clear the goal
 *   /goal interval <ms>    set the delay between auto-continuations (0=immediate)
 *   /goal questions on|off control auto-answering of routine open questions
 *
 * Loop policy:
 * - On `agent_settled` while a goal is active and Pi is idle, wait `intervalMs`
 *   then inject one continuation user message. A human input cancels the pending
 *   timer; the loop resumes after that turn if the goal is still active.
 * - If the model ends with a routine open question (trailing question mark or
 *   awaiting phrase) and `answerQuestions` is on, the continuation asks the
 *   model to answer it itself from the goal + repository context and continue.
 * - An explicit `Awaiting input:` marker is a hard stop: the goal pauses
 *   awaiting a human answer and auto-resumes when the user types.
 * - Completion is explicit through the `complete_goal` tool. Abort/error pauses
 *   the goal. `maxStalledSpins` consecutive continuations without a tool call
 *   pause the goal rather than spinning forever.
 *
 * TUI-only, like todo-reconcile: headless/print/RPC sessions must not receive
 * unsolicited turns.
 *
 * Config: `<agentDir>/goal-loop.json` (or `$PI_CODING_AGENT_DIR/goal-loop.json`).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	GOAL_STATE_ENTRY,
	buildContinuation,
	buildKickoff,
	buildQuestionContinuation,
	classifyQuestion,
	createGoalState,
	extractAwaitReason,
	hasProgressSince,
	isNonVoluntaryStop,
	latestGoalState,
	lastAssistantInfo,
	parseGoalConfig,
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
	}

	function transient(id: string): Transient {
		let state = states.get(id);
		if (!state) {
			state = { stalledSpins: 0 };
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
				if (ctx.mode !== "tui" || !ctx.isIdle()) return;
				const current = latestGoalState(branchEntries(ctx));
				if (!current || current.status !== "active") return;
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

		const assistant = lastAssistantInfo(entries);
		if (event.aborted || isNonVoluntaryStop(assistant?.stopReason)) {
			const reason = event.aborted
				? "run aborted"
				: `run stopped (${assistant?.stopReason ?? "unknown"})`;
			stopLoopForGoal(ctx, id);
			updateState(ctx, state, { status: "paused", pauseReason: reason });
			notify(ctx, `Goal paused: ${reason}.`, "warning");
			return;
		}

		const question = classifyQuestion(assistant);
		if (question === "awaiting") {
			stopLoopForGoal(ctx, id);
			pauseForInput(ctx, state, extractAwaitReason(assistant?.text ?? ""));
			return;
		}
		if (question === "answerable" && !cfg.answerQuestions) {
			stopLoopForGoal(ctx, id);
			pauseForInput(ctx, state, "open question (auto-answer disabled)");
			return;
		}

		const tr = transient(id);
		const progressed =
			tr.lastBoundaryIndex === undefined || hasProgressSince(entries, tr.lastBoundaryIndex);
		tr.stalledSpins = progressed ? 0 : tr.stalledSpins + 1;
		if (tr.stalledSpins >= cfg.maxStalledSpins) {
			stopLoopForGoal(ctx, id);
			updateState(ctx, state, {
				status: "paused",
				pauseReason: `no progress after ${tr.stalledSpins} continuations`,
			});
			notify(ctx, `Goal paused: no tool progress after ${tr.stalledSpins} continuations.`, "warning");
			return;
		}

		const message =
			question === "answerable"
				? buildQuestionContinuation(state.objective)
				: buildContinuation(state.objective, { stalledSpins: tr.stalledSpins });
		tr.lastBoundaryIndex = entries.length;
		scheduleContinuation(ctx, id, state, message, cfg.intervalMs);
	}

	pi.registerTool({
		name: "complete_goal",
		label: "Complete goal",
		description:
			"Mark the active /goal objective complete. Call only when the whole goal is satisfied; include a concise summary of what was done.",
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
			const summary = typeof params.summary === "string" ? params.summary.trim() : "";
			updateState(ctx, current, { status: "complete" });
			return {
				content: [
					{
						type: "text",
						text: `Goal marked complete${summary ? `: ${summary}` : ""}. Stop now; do not start another tool call.`,
					},
				],
				details: { objective: current.objective, summary },
			};
		},
	});

	const goalCommand = {
		description: "Run a lightweight persistent goal loop: /goal [status|pause|resume|stop|interval <ms>|questions on|off|<objective>]",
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
					`enabled=${cfg.enabled} intervalMs=${cfg.intervalMs} answerQuestions=${cfg.answerQuestions} maxStalledSpins=${cfg.maxStalledSpins}`,
				];
				if (!state) {
					lines.push("No goal set.");
				} else {
					lines.push(
						`status=${state.status}${state.awaitingInput ? " (awaiting input)" : ""}`,
						`objective: ${state.objective}`,
						...(state.pauseReason ? [`pauseReason: ${state.pauseReason}`] : []),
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
					scheduleContinuation(ctx, id, next, buildContinuation(next.objective), 0);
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

			if (lower === "interval" || lower.startsWith("interval ")) {
				const value = raw.slice("interval".length).trim();
				const cfg = loadConfig();
				if (!value) {
					ctx.ui.notify(`goal-loop intervalMs=${cfg.intervalMs}`, "info");
					return;
				}
				const parsed = Number(value);
				if (!Number.isFinite(parsed) || parsed < 0) {
					ctx.ui.notify("Usage: /goal interval <milliseconds> (0 = immediate)", "error");
					return;
				}
				const next = { ...cfg, intervalMs: Math.floor(parsed) };
				saveConfig(next);
				ctx.ui.notify(`goal-loop intervalMs=${next.intervalMs}.`, "info");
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

			// Start/replace a goal.
			const id = sessionId(ctx);
			stopLoopForGoal(ctx, id);
			const state = createGoalState(raw);
			writeState(ctx, state);
			const cfg = loadConfig();
			ctx.ui.notify(
				`Goal started (intervalMs=${cfg.intervalMs}, answerQuestions=${cfg.answerQuestions}).`,
				"info",
			);
			const kickoff = buildKickoff(raw);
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
			if (state?.status === "paused" && state.awaitingInput) {
				updateState(ctx, state, { status: "active" });
			}
		} catch (e) {
			if (!isStaleCtxError(e)) {
				console.warn(`[goal-loop] input handling failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		try {
			const id = sessionId(ctx);
			stopLoopForGoal(ctx, id);
			renderStatus(ctx, latestGoalState(branchEntries(ctx)));
		} catch (e) {
			if (!isStaleCtxError(e)) {
				console.warn(`[goal-loop] session start failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	});

	pi.on("session_tree", async (_event, ctx) => {
		try {
			const id = sessionId(ctx);
			stopLoopForGoal(ctx, id);
			renderStatus(ctx, latestGoalState(branchEntries(ctx)));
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
