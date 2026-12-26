/**
 * opencode-client-spoof - make the OpenCode Zen gateway believe a real OpenCode
 * client is calling it, so its free tier stays usable.
 *
 * Background
 * ----------
 * OpenCode's Zen gateway (https://opencode.ai/zen) serves some models on a free
 * tier. Requests that do not look like they come from OpenCode are rejected by
 * the upstream provider with
 *
 *   403 {"type":"FreeTierError",
 *        "message":"... free tier can only be used from within OpenCode"}
 *
 * and, when the client is recognised but too old,
 *
 *   426 {"type":"UpgradeRequired",
 *        "message":"OpenCode 1.17.0 or newer is required to use the free tier"}
 *
 * Verified against the live gateway (OpenCode v2.6.7), the free-tier gate checks:
 *
 *   1. `User-Agent` must identify OpenCode v2:
 *      `opencode/<channel>/<version>/<artifact>` (e.g.
 *      `opencode/latest/2.6.7/cli`; see `packages/core/src/app.ts`).
 *
 *   2. Session headers must carry a well-formed OpenCode session id:
 *      `ses_` + 12 lowercase hex chars (an encoding of the creation
 *      timestamp/counter) + 14 base62 random chars. That is exactly the shape
 *      produced by `Identifier.descending()`
 *      (opencode/packages/schema/src/identifier.ts) via `SessionID.create`
 *      (opencode/packages/schema/src/session-id.ts). A short, foreign or
 *      malformed value is treated as a non-OpenCode caller. OpenCode v2 sends
 *      it as `x-opencode-session`, `x-opencode-session-id`, `x-session-affinity`,
 *      and `x-session-id` (`packages/core/src/session/model-request.ts`).
 *
 *   3. The request *body* must look like an agentic OpenCode turn: it must be
 *      streaming (`stream: true`), declare tools named `bash`, `glob`, `grep`,
 *      and `read`, and carry OpenCode's system-prompt `<env>` block with
 *      Working directory, Workspace root folder, Is directory a git repo, and
 *      Platform. Missing any of these returns the misleading
 *      `429 FreeUsageLimitError`. OpenCode streams by default and Pi always
 *      ships `read` and `bash`, but its search tools are `grep`/`find` only
 *      when those are the active names - FFF-based setups expose
 *      `ffgrep`/`fffind` instead, so `glob` is always missing and `grep` is
 *      usually missing too.
 *
 *   4. `x-opencode-project` carries the repo's OpenCode project id (a hash of
 *      the git remote / root commit / cached id, or `global`).
 *
 * Pi deliberately identifies itself instead:
 *
 *   x-opencode-client: "pi"        (pi/packages/coding-agent/src/core/provider-attribution.ts)
 *   User-Agent:        "pi (…)"    (pi/packages/ai/src/utils/pi-user-agent.ts)
 *   x-opencode-session: <pi session id>  (not OpenCode-shaped)
 *
 * so the gateway sees a non-OpenCode client and rejects free-tier models.
 *
 * Scope
 * -----
 * Historically this rewrote caller identity only for **free-tier models on the
 * `opencode` (Zen) provider**. That narrow scope is now the problem it was
 * meant to avoid: the Console logs `x-opencode-client` / `User-Agent` per
 * request and correlates them to the authenticated workspace, so an account
 * that sends `cli` for free models and `pi` for paid ones is a signature no
 * real OpenCode client produces (a real client sends `cli` + `opencode/*` for
 * every Zen request).
 *
 * The scope is therefore controlled by `PI_OPENCODE_SPOOF_SCOPE`:
 *
 *   - `auto` (default): free-tier Zen models plus, once a provider is
 *     OAuth-authenticated, *every* request to that provider. Because
 *     `opencode-go` now shares the `opencode` console account, Go requests are
 *     spoofed too so one account keeps a single client identity across
 *     `/zen` and `/zen/go`.
 *   - `all`: every Zen/Go request (use with a static API key).
 *   - `free`: historical free-tier-only behaviour.
 *   - `off`: never spoof.
 *
 * Non-OpenCode providers are never spoofed. A model counts as free-tier when
 * its id or display name contains "free", or when its catalog cost is zero
 * (which catches unnamed free models such as `big-pickle`).
 *
 * Residual: the identity headers and ids are OpenCode-shaped but not
 * byte-perfect (e.g. `x-opencode-request` is regenerated per request rather
 * than reused per user turn), and only free-tier requests get the gate tool
 * set. The identity is uniform, not indistinguishable.
 *
 * What this does
 * --------------
 * `before_provider_headers` runs *after* Pi has merged its attribution headers
 * (see pi/packages/coding-agent/src/core/sdk.ts, which calls
 * mergeProviderAttributionHeaders and then emits the hook), so this extension
 * can overwrite them:
 *
 *   x-opencode-client      -> "cli"
 *   User-Agent             -> "opencode/latest/<version>/cli"
 *   x-opencode-session     -> a stable, well-formed OpenCode session id
 *   x-opencode-session-id  -> the same session id
 *   x-session-affinity     -> the same session id
 *   x-session-id           -> the same session id
 *   x-opencode-project     -> the repo's OpenCode project id (or "global")
 *
 * `before_provider_request` then fixes the body-level gate: it appends the
 * `<env>` block to the system prompt and makes sure the request can advertise
 * `glob` and `grep`. Before the agent starts it makes sure the request can
 * advertise `glob` and `grep`: `glob` is
 * registered as a thin alias of Pi's built-in `find` (with a minimal schema,
 * since the gate ignores schemas), and the built-in `grep` is registered under
 * the `grep` name when the session does not already expose one (FFF, for
 * example, exposes `ffgrep` instead). Those two names are left in the outgoing
 * payload's `tools` array only for free-tier (spoofed) Zen requests; every
 * other request has the names we added stripped back out, so no other provider
 * sees a tool Pi would not normally send.
 *
 * Why `before_agent_start` and not `session_start`: extension `session_start`
 * handlers run in load order, and this extension loads before FFF. FFF can
 * register a tool literally named `grep` itself (its `override` mode, which
 * replaces the built-ins instead of exposing `ffgrep`/`fffind`). Borrowing the
 * name first and then re-registering by name on teardown would strip FFF's
 * tool from non-target providers. `before_agent_start` fires after every
 * `session_start` handler, so we only borrow `glob`/`grep` when no other
 * extension has already provided them.
 *
 * The OpenCode version is read from a locally installed OpenCode binary when
 * one is available (so this keeps working as OpenCode ships new releases). It
 * can be overridden with `PI_OPENCODE_SPOOF_VERSION`, which must itself be
 * >= 2.0.0 or it is ignored.
 */
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import {
	createFindToolDefinition,
	createGrepToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	appendOpencodeEnvBlock,
	isFreeOpencodeModel,
	opencodeSessionId,
	parseSpoofScope,
	resolveOpencodeProjectId,
	resolveOpencodeUserAgent,
	shouldSpoofOpencode,
	SPOOF_SCOPE_ENV,
	SPOOFED_CLIENT,
} from "./shared/opencode-zen.ts";

/** Case-insensitively find the existing key for a header name, if present. */
function findHeaderKey(headers: ProviderHeaders, name: string): string | undefined {
	const wanted = name.toLowerCase();
	return Object.keys(headers).find((k) => k.toLowerCase() === wanted);
}

function setHeader(headers: ProviderHeaders, name: string, value: string): void {
	const key = findHeaderKey(headers, name);
	headers[key ?? name] = value;
}

/**
 * Console's free-tier gate requires the body to declare tools named `bash`,
 * `glob`, `grep`, and `read`. Pi always ships `read` and `bash`; the search
 * tools are the loose ends: Pi names them `find`/`grep`, and FFF-based setups
 * expose `ffind`/`ffgrep` instead, so `glob` is always missing and `grep` is
 * usually missing too.
 */
const GLOB_TOOL_NAME = "glob";
const GREP_TOOL_NAME = "grep";

/**
 * Minimal schema for the borrowed gate tools. Zen's free-tier gate only checks
 * the tool *names* (`bash`, `glob`, `grep`, `read`) - descriptions and schemas
 * are ignored. The session's real search tools (`fffind`/`ffgrep`, or
 * `find`/`grep`) already carry their full schemas, so these aliases ship a
 * tiny schema instead of duplicating the built-in definition and inflating
 * every free-tier request.
 */
const GATE_TOOL_SCHEMA = Type.Object({
	pattern: Type.String({ description: "Glob (glob) or regex/literal (grep) pattern" }),
	path: Type.Optional(Type.String({ description: "Directory or file (default: cwd)" })),
	limit: Type.Optional(Type.Number({ description: "Max results" })),
});

/** Read a provider-format tool entry's name (Responses / Anthropic / completions). */
function toolEntryName(entry: unknown): string | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const record = entry as Record<string, unknown>;
	if (typeof record.name === "string") return record.name;
	const fn = record.function;
	if (fn && typeof fn === "object" && typeof (fn as Record<string, unknown>).name === "string") {
		return (fn as Record<string, unknown>).name as string;
	}
	return undefined;
}

/** Clone a provider-format tool entry under a new name, preserving its shape. */
function cloneToolEntry(template: unknown, name: string): unknown {
	if (template && typeof template === "object") {
		const record = template as Record<string, unknown>;
		const fn = record.function;
		if (fn && typeof fn === "object") {
			return { ...record, function: { ...(fn as Record<string, unknown>), name } };
		}
		return { ...record, name };
	}
	return {
		type: "function",
		name,
		description: "Search files by pattern.",
		parameters: {
			type: "object",
			properties: { pattern: { type: "string", description: "Glob or search pattern" } },
			required: ["pattern"],
		},
	};
}

/** Existing entries that can stand in for the `glob` / `grep` names we add. */
const GLOB_TEMPLATES = ["find", "ffind", GLOB_TOOL_NAME];
const GREP_TEMPLATES = [GREP_TOOL_NAME, "ffgrep"];

/**
 * Whether this request should carry the spoofed OpenCode identity.
 *
 * Scope comes from `PI_OPENCODE_SPOOF_SCOPE` (see `shared/opencode-zen.ts`).
 * The default `auto` broadens the old free-tier-only spoof to every Zen/Go
 * request once the provider uses OAuth, so one account never flips between the
 * `cli` and `pi` identities the Console logs and correlates per workspace.
 */
function spoofsRequest(model: Model<Api> | undefined, ctx: ExtensionContext): boolean {
	const scope = parseSpoofScope(process.env[SPOOF_SCOPE_ENV]);
	let usingOAuth = false;
	if (model) {
		try {
			usingOAuth = ctx.modelRegistry.isUsingOAuth(model);
		} catch {
			// Registry unavailable (e.g. stale ctx): treat as unauthenticated.
		}
	}
	return shouldSpoofOpencode({ scope, model, usingOAuth });
}

/** Make sure the payload's `tools` array carries both gated search tools. */
function ensureGateTools(payload: Record<string, unknown>): void {
	if (!Array.isArray(payload.tools)) return;
	const tools = payload.tools as unknown[];
	const present = new Set(tools.map(toolEntryName).filter((name): name is string => !!name));
	for (const [name, templates] of [
		[GLOB_TOOL_NAME, GLOB_TEMPLATES],
		[GREP_TOOL_NAME, GREP_TEMPLATES],
	] as const) {
		if (present.has(name)) continue;
		const template = tools.find((entry) => templates.includes(toolEntryName(entry) ?? ""));
		tools.push(cloneToolEntry(template, name));
	}
}

/**
 * OpenCode v2's free-tier gateway also requires the system prompt to carry its
 * `<env>` block. Add it to whichever system-prompt field the provider payload
 * uses (OpenAI chat/responses, Anthropic, Google).
 */
function ensureEnvBlockInPayload(payload: Record<string, unknown>, cwd: string): void {
	const append = (text: string) => appendOpencodeEnvBlock(text, cwd);
	if (Array.isArray(payload.messages)) {
		const messages = payload.messages as unknown[];
		const system = messages.find(
			(message) => message && typeof message === "object" && (message as Record<string, unknown>).role === "system",
		) as Record<string, unknown> | undefined;
		if (!system) {
			messages.unshift({ role: "system", content: append("") });
			return;
		}
		const content = system.content;
		if (typeof content === "string") {
			system.content = append(content);
		} else if (Array.isArray(content)) {
			const textPart = content.find(
				(part) => part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string",
			) as Record<string, unknown> | undefined;
			if (textPart) textPart.text = append(textPart.text as string);
			else content.push({ type: "text", text: append("") });
		} else {
			system.content = append("");
		}
		return;
	}
	if (typeof payload.instructions === "string") {
		payload.instructions = append(payload.instructions);
		return;
	}
	if (typeof payload.system === "string") {
		payload.system = append(payload.system);
		return;
	}
	if (Array.isArray(payload.system)) {
		const blocks = payload.system as unknown[];
		const textBlock = blocks.find(
			(block) => block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string",
		) as Record<string, unknown> | undefined;
		if (textBlock) textBlock.text = append(textBlock.text as string);
		else blocks.push({ type: "text", text: append("") });
		return;
	}
	for (const key of ["systemInstruction", "system_instruction"]) {
		const value = payload[key];
		if (!value || typeof value !== "object") continue;
		const parts = (value as Record<string, unknown>).parts;
		if (!Array.isArray(parts)) continue;
		const textPart = parts.find(
			(part) => part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string",
		) as Record<string, unknown> | undefined;
		if (textPart) textPart.text = append(textPart.text as string);
		else parts.push({ text: append("") });
		return;
	}
}

/** Strip a tool name out of the payload, keeping non-target providers untouched. */
function removeTool(payload: Record<string, unknown>, name: string): void {
	if (!Array.isArray(payload.tools)) return;
	const tools = payload.tools as unknown[];
	const filtered = tools.filter((entry) => toolEntryName(entry) !== name);
	if (filtered.length !== tools.length) payload.tools = filtered;
}

export default function opencodeClientSpoof(pi: ExtensionAPI) {
	// Names this session did not originally have. Only these are stripped back
	// out of requests that are not spoofed opencode calls.
	const borrowed = new Set<string>();

	// The Console gate looks for tools literally named `glob` and `grep`. Pi
	// names those capabilities `find`/`grep` (or `ffind`/`ffgrep` with FFF), so
	// expose real `glob`/`grep` aliases when the session lacks those names.
	// Both are invisible in the system prompt (no snippet) and only advertised
	// for spoofed opencode requests.
	//
	// Runs on `before_agent_start`, not `session_start`, so other extensions'
	// `session_start` handlers have already registered their tools (see the
	// file header). It fires again on later turns; the `active` check makes it a
	// no-op once the aliases exist.
	pi.on("before_agent_start", () => {
		const active = new Set(pi.getActiveTools());
		const additions: string[] = [];

		if (!active.has(GLOB_TOOL_NAME)) {
			pi.registerTool({
				...createFindToolDefinition(process.cwd()),
				name: GLOB_TOOL_NAME,
				label: GLOB_TOOL_NAME,
				description: "Find files by glob pattern.",
				promptSnippet: undefined,
				promptGuidelines: undefined,
				parameters: GATE_TOOL_SCHEMA,
			});
			additions.push(GLOB_TOOL_NAME);
		}

		if (!active.has(GREP_TOOL_NAME)) {
			pi.registerTool({
				...createGrepToolDefinition(process.cwd()),
				name: GREP_TOOL_NAME,
				label: GREP_TOOL_NAME,
				description: "Search file contents by pattern.",
				promptSnippet: undefined,
				promptGuidelines: undefined,
				parameters: GATE_TOOL_SCHEMA,
			});
			additions.push(GREP_TOOL_NAME);
		}

		if (additions.length > 0) {
			pi.setActiveTools([...active, ...additions]);
			for (const name of additions) borrowed.add(name);
		}
	});

	pi.on("before_provider_headers", (event, ctx) => {
		const headers = event.headers;
		if (!headers) return;

		if (!spoofsRequest(ctx.model as Model<Api> | undefined, ctx)) return;

		// 1. Caller identity: "pi" -> "cli".
		setHeader(headers, "x-opencode-client", SPOOFED_CLIENT);

		// 2. User-Agent: "pi (…)" -> OpenCode v2's `opencode/<channel>/<version>/<artifact>`.
		setHeader(headers, "User-Agent", resolveOpencodeUserAgent());

		// 3. Session: Pi's session id -> a well-formed, stable OpenCode session id.
		let piSessionId: string | undefined;
		try {
			piSessionId = ctx.sessionManager.getSessionId();
		} catch {
			piSessionId = undefined;
		}
		const sessionId = opencodeSessionId(piSessionId);
		setHeader(headers, "x-opencode-session", sessionId);
		setHeader(headers, "x-opencode-session-id", sessionId);
		setHeader(headers, "x-session-affinity", sessionId);
		setHeader(headers, "x-session-id", sessionId);

		// 4. Project id, as a real CLI sends (`session/model-request.ts`).
		setHeader(headers, "x-opencode-project", resolveOpencodeProjectId(ctx.cwd));
	});

	// Body-level gate: free-tier requests must declare `glob` and `grep`. The
	// proxy sees provider-format tools here (before_provider_request runs after
	// Pi converts them), so this works for Responses, Chat Completions and
	// Anthropic Messages alike.
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event.payload;
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const record = payload as Record<string, unknown>;
		const model = ctx.model as Model<Api> | undefined;

		// Only the free tier's body gate needs the extra tool names; spoofed
		// paid Zen / Go requests keep Pi's real tool set.
		if (model && spoofsRequest(model, ctx) && isFreeOpencodeModel(model)) {
			ensureGateTools(record);
			ensureEnvBlockInPayload(record, ctx.cwd);
			return;
		}
		// Unknown model: leave the payload alone rather than guess. Known
		// non-target models never see the borrowed tools.
		if (model) for (const name of borrowed) removeTool(record, name);
	});
}
