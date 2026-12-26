/**
 * compact-tools - render every tool call as one concise human-readable line.
 *
 * Collapsed transcript view shows only what the tool is doing, e.g.
 * `Shell  cargo test --release …  ✓ 42.9s` or `Read  src/main.rs`, instead of a
 * framed command + output panel. Click / Ctrl+O expands the call and delegates
 * to Pi's original per-tool renderer for the full command, diff, or output.
 *
 * Config: PI_COMPACT_TOOLS=off disables the override.
 */
import type { ExtensionAPI, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component } from "@earendil-works/pi-tui";

import { formatToolStatus, summarizeToolCall } from "./shared/compact-tools.ts";

class SummaryLine implements Component {
	private text = "";

	setText(text: string): void {
		this.text = text;
	}

	invalidate(): void {}

	render(width: number): readonly string[] {
		if (!this.text) return [];
		return [truncateToWidth(this.text, Math.max(1, width), "…")];
	}
}

interface CompactToolState {
	line?: SummaryLine;
	empty?: Component;
	baseCall?: Component;
	baseResult?: Component;
}

function getState(context: { state: CompactToolState }): CompactToolState {
	return context.state;
}

const emptyComponent: Component = {
	render: () => [],
	invalidate: () => {},
};

function formatLine(
	label: string,
	detail: string,
	status: { symbol: string; text: string } | undefined,
	isRunning: boolean,
	isError: boolean,
	theme: any,
): string {
	const parts: string[] = [];
	parts.push(theme.fg("toolTitle", theme.bold(label)));
	if (detail) parts.push(theme.fg("toolOutput", detail));
	if (status) {
		const statusText = [status.symbol, status.text].filter(Boolean).join(" ");
		const color = isRunning ? "muted" : isError ? "error" : "success";
		parts.push(theme.fg(color, statusText));
	}
	return parts.join("  ");
}

const resolver: ToolRendererResolver = (toolName, next) => {
	const base = next();

	return {
		// Self shell avoids the default Box padding around tool panels.
		renderShell: "self",

		renderCall(args, theme, context) {
			const state = getState(context as any);
			if (context.expanded && base?.renderCall) {
				const baseContext = { ...context, lastComponent: state.baseCall };
				const component = base.renderCall(args, theme, baseContext as any);
				state.baseCall = component;
				return component;
			}

			const line = state.line ?? (state.line = new SummaryLine());
			const summary = summarizeToolCall(toolName, args, context.cwd);
			const status = formatToolStatus({
				isPartial: true,
				isError: context.isError,
				durationMs: context.durationMs,
			});
			line.setText(formatLine(summary.label, summary.detail, status, true, false, theme));
			return line;
		},

		renderResult(result, options, theme, context) {
			const state = getState(context as any);
			if (options.expanded && base?.renderResult) {
				const baseContext = { ...context, lastComponent: state.baseResult };
				const component = base.renderResult(result, options, theme, baseContext as any);
				state.baseResult = component;
				return component;
			}
			if (options.expanded) {
				// No base renderer: show the raw output when expanded.
				const output = (result.content ?? [])
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text ?? "")
					.join("\n");
				if (!output) return emptyComponent;
				const line = state.line ?? (state.line = new SummaryLine());
				line.setText(output);
				return line;
			}

			const line = state.line ?? (state.line = new SummaryLine());
			const summary = summarizeToolCall(toolName, context.args, context.cwd);
			const isError = Boolean((result as any).isError) || context.isError;
			const status = formatToolStatus({
				isPartial: options.isPartial,
				isError,
				durationMs: context.durationMs,
			});
			line.setText(formatLine(summary.label, summary.detail, status, options.isPartial, isError, theme));
			return state.empty ?? (state.empty = emptyComponent);
		},
	};
};

export default function compactTools(pi: ExtensionAPI): void {
	const mode = process.env.PI_COMPACT_TOOLS?.trim().toLowerCase();
	if (mode === "off" || mode === "0" || mode === "false") return;
	pi.registerToolRenderer(resolver);
}
