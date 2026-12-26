/**
 * compact-thinking - show a short, readable preview of assistant thinking.
 *
 * Pi has only two built-in thinking display modes: full or hidden
 * (`hideThinkingBlock`). This extension adds a middle ground for the transcript:
 * thinking blocks are flattened and truncated to a short prefix. The full
 * reasoning stays in the session/model context; only the TUI rendering changes.
 *
 * Pi renders thinking Markdown only when `hideThinkingBlock` is false. If thinking
 * is hidden, Pi draws its static "Thinking..." label and this transformer is not
 * called; the local setting is left untouched.
 *
 * Config:
 *   PI_COMPACT_THINKING=off       disable the transformer
 *   PI_THINKING_PREVIEW_CHARS=N   preview budget (default 240, clamped 40..4000)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { compactThinking, resolveThinkingPreviewChars } from "./shared/compact-thinking.ts";

export default function compactThinkingExtension(pi: ExtensionAPI): void {
	const maxChars = resolveThinkingPreviewChars(process.env);
	if (maxChars === null) return;

	pi.registerMarkdownTransformer(
		(markdown, { messageType }) => {
			if (messageType !== "assistant-thinking") return markdown;
			return compactThinking(markdown, maxChars);
		},
		{ messageTypes: ["assistant-thinking"] },
	);
}
