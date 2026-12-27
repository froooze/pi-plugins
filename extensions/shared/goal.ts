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
	/** Why the goal is paused (user pause, abort, stall, awaiting input). */
	pauseReason?: string;
	/** True when the pause is waiting on a human answer. */
	awaitingInput?: boolean;
}

export interface GoalConfig {
	enabled: boolean;
	/** Delay between an idle settle and the next continuation message. */
	intervalMs: number;
	/** Let the goal agent resolve its own routine open questions. */
	answerQuestions: boolean;
	/** Pause after this many continuations without tool progress. */
	maxStalledSpins: number;
}

export const GOAL_CONFIG_DEFAULTS: GoalConfig = {
	enabled: true,
	intervalMs: 300_000,
	answerQuestions: true,
	maxStalledSpins: 3,
};

type BranchEntry = {
	type?: unknown;
	customType?: unknown;
	data?: unknown;
	message?: {
		role?: unknown;
		content?: unknown;
		stopReason?: unknown;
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
	return {
		version: 1,
		objective,
		status,
		createdAt: timestamp,
		updatedAt,
		...(pauseReason ? { pauseReason } : {}),
		...(raw.awaitingInput === true ? { awaitingInput: true } : {}),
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

export function buildKickoff(objective: string): string {
	return [
		"Goal (autonomous loop):",
		objective.trim(),
		"",
		"Work autonomously toward this goal until it is fully satisfied.",
		"- Track multi-step work with the todo tool and mark each task in_progress/completed as you go.",
		"- Do not stop early for routine decisions: resolve open questions yourself from the objective and repository context, choosing the most reasonable default.",
		"- When the goal is fully done, call complete_goal with a short summary.",
		"- Only if truly critical user-only information is missing, end your response with `Awaiting input: <short reason>`.",
	].join("\n");
}

export function buildContinuation(objective: string, opts: { stalledSpins?: number } = {}): string {
	const stalled =
		opts.stalledSpins && opts.stalledSpins > 0
			? `\nNo tool progress was detected in the last ${opts.stalledSpins} continuation${opts.stalledSpins === 1 ? "" : "s"} — use tools and make concrete progress.`
			: "";
	return [
		"[Goal loop] Continue working toward the active goal:",
		objective.trim(),
		"",
		`Keep going until the goal is fully satisfied; track tasks with the todo tool and update them as you go.${stalled}`,
		"Resolve routine open questions yourself using the objective and repository context. If you truly need user-only information, end with `Awaiting input: <short reason>`. Otherwise, when done, call complete_goal.",
	].join("\n");
}

export function buildQuestionContinuation(objective: string): string {
	return [
		"[Goal loop] Your previous response ended with an open question:",
		objective.trim(),
		"",
		"Answer it yourself from the goal objective and the repository/conversation context, choose the most reasonable default, and continue the work.",
		"Do not wait for routine preferences. If the answer genuinely requires user-only information, end with `Awaiting input: <short reason>`. When the goal is fully satisfied, call complete_goal.",
	].join("\n");
}
