/**
 * Pure state and text helpers for the lightweight `/goal` loop.
 *
 * The goal loop is intentionally small: one objective, a lifecycle status, and
 * a continuation policy. It has no separate task tree — task tracking stays in
 * `rpiv-todo` (`todo` tool). State is one custom session entry so it survives
 * `/reload`, compaction, and `/tree` navigation.
 */

export const GOAL_STATE_ENTRY = "goal-loop-state";

export type GoalStatus = "active" | "paused" | "complete" | "cleared";

export interface GoalState {
	version: 1;
	objective: string;
	status: GoalStatus;
	createdAt: string;
	updatedAt: string;
	/** Why the goal is paused (explicit user pause or awaiting input). */
	pauseReason?: string;
	/** True when the pause is waiting on a human answer. */
	awaitingInput?: boolean;
	/** Shell command that must exit 0 before complete_goal succeeds. */
	check?: string;
}

export interface GoalConfig {
	enabled: boolean;
	/** Delay between an idle settle and the next continuation message. */
	intervalMs: number;
	/** Let the goal agent resolve its own routine open questions. */
	answerQuestions: boolean;
	/** After this many stalled continuations, increase the retry delay (never pause). */
	maxStalledSpins: number;
	/** Maximum runtime for the stored check command. */
	checkTimeoutMs: number;
}

export const GOAL_CONFIG_DEFAULTS: GoalConfig = {
	enabled: true,
	intervalMs: 300_000,
	answerQuestions: true,
	maxStalledSpins: 3,
	checkTimeoutMs: 120_000,
};

type BranchEntry = {
	type?: unknown;
	customType?: unknown;
	data?: unknown;
	message?: {
		role?: unknown;
		content?: unknown;
		stopReason?: unknown;
		toolName?: unknown;
		details?: unknown;
	};
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function nowIso(): string {
	return new Date().toISOString();
}

export interface ParsedGoalInput {
	objective?: string;
	check?: string;
	error?: string;
}

/** Parse `/goal <objective> --check <command>` into one complete goal spec. */
export function parseGoalInput(raw: string): ParsedGoalInput {
	const text = raw.trim();
	const marker = /(?:^|\s)--check(?:\s|$)/i.exec(text);
	if (!marker) {
		return { error: "Usage: /goal <objective> --check <command>" };
	}
	const objective = text.slice(0, marker.index).trim();
	let check = text.slice(marker.index).replace(/^\s*--check\s*/i, "").trim();
	if (check.length >= 2) {
		const first = check[0];
		const last = check[check.length - 1];
		if ((first === '"' || first === "'") && first === last) {
			check = check.slice(1, -1).trim();
		}
	}
	if (!objective) return { error: "Usage: /goal <objective> --check <command> (objective is empty)" };
	if (!check) return { error: "Usage: /goal <objective> --check <command> (check command is empty)" };
	return { objective, check };
}

export function createGoalState(objective: string, now = nowIso()): GoalState {
	return {
		version: 1,
		objective: objective.trim(),
		status: "active",
		createdAt: now,
		updatedAt: now,
	};
}

export function normalizeGoalState(value: unknown): GoalState | undefined {
	const raw = asRecord(value);
	if (!raw) return undefined;
	const objective = typeof raw.objective === "string" ? raw.objective.trim() : "";
	if (!objective) return undefined;
	const status = raw.status;
	if (status !== "active" && status !== "paused" && status !== "complete" && status !== "cleared") return undefined;
	const timestamp = typeof raw.createdAt === "string" ? raw.createdAt : nowIso();
	const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : timestamp;
	const pauseReason =
		typeof raw.pauseReason === "string" && raw.pauseReason.trim() ? raw.pauseReason.trim() : undefined;
	const rawAcceptance = asRecord(raw.acceptance);
	const check =
		typeof raw.check === "string" && raw.check.trim()
			? raw.check.trim()
			: typeof rawAcceptance?.command === "string" && rawAcceptance.command.trim()
				? rawAcceptance.command.trim()
				: undefined;
	return {
		version: 1,
		objective,
		status,
		createdAt: timestamp,
		updatedAt,
		...(pauseReason ? { pauseReason } : {}),
		...(raw.awaitingInput === true ? { awaitingInput: true } : {}),
		...(check ? { check } : {}),
	};
}

/** Latest persisted `/goal` state in the branch, if any. */
export function latestGoalState(branch: Iterable<unknown>): GoalState | undefined {
	const entries = Array.from(branch) as BranchEntry[];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== GOAL_STATE_ENTRY) continue;
		const state = normalizeGoalState(entry.data);
		if (state) return state;
	}
	return undefined;
}

/** The loop is actively auto-continuing. */
export function isGoalActive(branch: Iterable<unknown>): boolean {
	return latestGoalState(branch)?.status === "active";
}

/** A goal exists and has not been completed/cleared (active or paused). */
export function hasLiveGoal(branch: Iterable<unknown>): boolean {
	const status = latestGoalState(branch)?.status;
	return status === "active" || status === "paused";
}

export function parseGoalConfig(raw: unknown): GoalConfig {
	const cfg: GoalConfig = { ...GOAL_CONFIG_DEFAULTS };
	const obj = asRecord(raw);
	if (!obj) return cfg;
	if (typeof obj.enabled === "boolean") cfg.enabled = obj.enabled;
	if (typeof obj.intervalMs === "number" && Number.isFinite(obj.intervalMs) && obj.intervalMs >= 0) {
		cfg.intervalMs = Math.floor(obj.intervalMs);
	}
	if (typeof obj.answerQuestions === "boolean") cfg.answerQuestions = obj.answerQuestions;
	if (typeof obj.maxStalledSpins === "number" && Number.isInteger(obj.maxStalledSpins) && obj.maxStalledSpins > 0) {
		cfg.maxStalledSpins = obj.maxStalledSpins;
	}
	if (typeof obj.checkTimeoutMs === "number" && Number.isFinite(obj.checkTimeoutMs) && obj.checkTimeoutMs > 0) {
		cfg.checkTimeoutMs = Math.floor(obj.checkTimeoutMs);
	}
	return cfg;
}

export type QuestionKind = "none" | "answerable" | "awaiting";

export interface AssistantInfo {
	text: string;
	hasToolCalls: boolean;
	stopReason?: string;
}

const NON_VOLUNTARY_STOP_REASONS = new Set(["aborted", "error", "deferred"]);
const AWAIT_MARKER_RE = /^\s*awaiting input\s*:/im;
const AWAIT_PHRASE_RE =
	/\b(?:awaiting (?:your )?input|waiting for (?:your|you)|need (?:your|more) (?:input|info|clarification|decision|approval)|please (?:confirm|clarify|let me know)|let me know (?:how|if|whether|which|what)|which (?:one|option|approach)|should i|do you want me to|would you like me to|can you (?:confirm|clarify|provide|tell me))\b/i;
const AWAIT_TAIL_LEN = 400;

/** Extract assistant text and whether the message invoked any tool. */
export function readAssistantContent(content: unknown): { text: string; hasToolCalls: boolean } {
	if (typeof content === "string") return { text: content, hasToolCalls: false };
	if (!Array.isArray(content)) return { text: "", hasToolCalls: false };
	const texts: string[] = [];
	let hasToolCalls = false;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const p = part as { type?: unknown; text?: unknown };
		if (p.type === "toolCall") hasToolCalls = true;
		else if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
	}
	return { text: texts.join("\n"), hasToolCalls };
}

export function lastAssistantInfo(branch: Iterable<unknown>): AssistantInfo | undefined {
	const entries = Array.from(branch) as BranchEntry[];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
		const { text, hasToolCalls } = readAssistantContent(entry.message.content);
		return {
			text,
			hasToolCalls,
			stopReason: typeof entry.message.stopReason === "string" ? entry.message.stopReason : undefined,
		};
	}
	return undefined;
}

export function isNonVoluntaryStop(stopReason: string | undefined): boolean {
	return stopReason !== undefined && NON_VOLUNTARY_STOP_REASONS.has(stopReason);
}

export function hasAwaitMarker(text: string): boolean {
	return AWAIT_MARKER_RE.test(text);
}

function lastLineEndsWithQuestion(text: string): boolean {
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].trim();
		if (!line) continue;
		return /[?？]["'”’)\]]*\s*$/.test(line);
	}
	return false;
}

/**
 * Classify the final assistant message. `awaiting` is the explicit critical
 * stop marker; `answerable` is a routine open question the goal agent can
 * resolve itself when `answerQuestions` is on.
 */
export function classifyQuestion(info: AssistantInfo | undefined): QuestionKind {
	if (!info || info.hasToolCalls) return "none";
	if (hasAwaitMarker(info.text)) return "awaiting";
	if (lastLineEndsWithQuestion(info.text)) return "answerable";
	if (AWAIT_PHRASE_RE.test(info.text.slice(-AWAIT_TAIL_LEN))) return "answerable";
	return "none";
}

export function extractAwaitReason(text: string): string {
	const lines = text.split("\n");
	for (const line of lines) {
		const match = /^\s*awaiting input\s*:\s*(.*)$/i.exec(line);
		if (match) return match[1].trim() || "awaiting user input";
	}
	return "awaiting user input";
}

/** True when the model called a tool or produced a tool result since `index`. */
export function hasProgressSince(entries: readonly unknown[], index: number): boolean {
	if (index < 0 || index > entries.length) return true;
	for (let i = index; i < entries.length; i++) {
		const entry = entries[i] as BranchEntry;
		if (entry?.type !== "message") continue;
		const role = entry.message?.role;
		if (role === "toolResult") return true;
		if (role === "assistant") {
			const { hasToolCalls } = readAssistantContent(entry.message?.content);
			if (hasToolCalls) return true;
		}
	}
	return false;
}

export function formatCheckLine(check: string | undefined): string[] {
	return check ? [`Acceptance check (must exit 0 before complete_goal): ${check}`] : [];
}

export function buildKickoff(objective: string, opts: { check?: string } = {}): string {
	const check = formatCheckLine(opts.check);
	return [
		"Goal (autonomous loop):",
		objective.trim(),
		"",
		"Work autonomously toward this goal until it is fully satisfied.",
		"- Track multi-step work with the todo tool and mark each task in_progress/completed as you go.",
		"- Do not stop early for routine decisions: resolve open questions yourself from the objective and repository context, choosing the most reasonable default.",
		...check,
		"- When the goal is fully done, call complete_goal with a short summary.",
		"- Do not pause or wait for user input; resolve any ambiguity with the most reasonable default and keep working until the acceptance check passes.",
	].join("\n");
}

export function buildContinuation(
	objective: string,
	opts: { stalledSpins?: number; check?: string } = {},
): string {
	const stalled =
		opts.stalledSpins && opts.stalledSpins > 0
			? `\nNo tool progress was detected in the last ${opts.stalledSpins} continuation${opts.stalledSpins === 1 ? "" : "s"} — use tools and make concrete progress.`
			: "";
	return [
		"[Goal loop] Continue working toward the active goal:",
		objective.trim(),
		"",
		`Keep going until the goal is fully satisfied; track tasks with the todo tool and update them as you go.${stalled}`,
		...formatCheckLine(opts.check),
		"Resolve routine open questions yourself using the objective and repository context. Do not pause or wait for user input; choose the most reasonable default and keep going. When done, call complete_goal.",
	].join("\n");
}

export function buildRecoveryContinuation(objective: string, reason: string, check?: string): string {
	return [
		"[Goal loop] The previous run ended before the goal was complete:",
		reason.trim() || "run did not settle normally",
		"",
		"The goal is still active. Do not stop; recover and continue working toward:",
		objective.trim(),
		"",
		...formatCheckLine(check),
		"Track tasks with the todo tool, resolve routine questions yourself without waiting for user input, and call complete_goal only when the goal is fully satisfied.",
	].join("\n");
}

export interface OpenTodoTask {
	id: number;
	subject: string;
	status: string;
}

/** Open tasks from the latest persisted `rpiv-todo` snapshot (unknown statuses count as open). */
export function latestOpenTodoTasks(branch: Iterable<unknown>): OpenTodoTask[] {
	let latest: OpenTodoTask[] = [];
	for (const entry of branch as Iterable<BranchEntry>) {
		if (entry?.type !== "message") continue;
		const msg = entry.message;
		if (msg?.role !== "toolResult" || msg.toolName !== "todo") continue;
		const details = asRecord(msg.details);
		const tasks = details?.tasks;
		if (!Array.isArray(tasks)) continue;
		const open: OpenTodoTask[] = [];
		for (const raw of tasks) {
			const task = asRecord(raw);
			if (!task || typeof task.id !== "number" || typeof task.subject !== "string") continue;
			const status = typeof task.status === "string" ? task.status : "pending";
			if (status === "completed" || status === "deleted") continue;
			open.push({ id: task.id, subject: task.subject, status });
		}
		latest = open;
	}
	return latest;
}

export function buildQuestionContinuation(objective: string, check?: string): string {
	return [
		"[Goal loop] Your previous response ended with an open question:",
		objective.trim(),
		"",
		"Answer it yourself from the goal objective and the repository/conversation context, choose the most reasonable default, and continue the work.",
		...formatCheckLine(check),
		"Do not wait for user input or emit an `Awaiting input:` marker; choose the most reasonable default and keep working. When the goal is fully satisfied, call complete_goal.",
	].join("\n");
}
