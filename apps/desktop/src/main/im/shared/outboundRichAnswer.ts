/**
 * im/shared/outboundRichAnswer.ts
 * ---------------------------------------------------------------------------
 * Rendering-capability boundary between Cindy native clients (Desktop / Mobile)
 * and external IM channels (Telegram, Slack, Feishu/Lark, Discord, X, WeChat,
 * WeCom, DingTalk, iMessage — both official hook and personal bot paths, plus
 * Node Host).
 *
 * Cindy native clients render `cindy-ui` blocks natively from the untouched
 * persisted event stream. External IM platforms do not understand `cindy-ui`,
 * so every external IM outbound exit (streaming progress, final answer,
 * continuations, background relays, takeover briefs) projects through this
 * shared boundary before transport formatting.
 *
 * Pure module (zero Electron imports) so Desktop and Node Host share one
 * implementation.
 */

import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import {
  hasRichAnswer,
  RICH_ANSWER_LANGUAGE,
  richAnswerText,
  splitRichAnswer,
} from '@cindy/maker-shared/rich-answer';

import {
  localTaskImagePath,
  rewriteTaskImageReferences,
  taskImageReferences,
} from '../../cindy-media/taskImageMarkdown.js';
import { unlinkLocalFileLinks } from './localFileLinks.js';

export type ClientRenderSurface = 'cindy-native' | 'external-im';

export interface ClientRenderCapabilities {
  /** Whether the receiving client natively renders ```cindy-ui component fences. */
  readonly supportsCindyUi: boolean;
}

export const CINDY_NATIVE_RENDER_CAPABILITIES: ClientRenderCapabilities = Object.freeze({
  supportsCindyUi: true,
});

export const EXTERNAL_IM_RENDER_CAPABILITIES: ClientRenderCapabilities = Object.freeze({
  supportsCindyUi: false,
});

export function renderCapabilitiesForSurface(
  surface: ClientRenderSurface,
): ClientRenderCapabilities {
  return surface === 'cindy-native'
    ? CINDY_NATIVE_RENDER_CAPABILITIES
    : EXTERNAL_IM_RENDER_CAPABILITIES;
}

/**
 * While streaming to a channel without `cindy-ui` support, an opening fence
 * header may arrive across deltas (e.g. ```` ```cindy ```` before `\n`).
 * Suppress only a genuine top-level pending `cindy-ui` opening, never a quoted
 * example inside an outer fence or an ordinary code block closing fence.
 */
export function stripPendingRichAnswerOpening(source: string, final = false): string {
  const tail = source.match(/(^|\n)( {0,3}(?:`+|~+))([^\n]*)$/);
  if (!tail) return source;
  const fenceToken = tail[2].trimStart();
  const langPrefix = tail[3].trim().toLowerCase();
  if (!RICH_ANSWER_LANGUAGE.startsWith(langPrefix)) return source;
  if (final && !langPrefix.startsWith('cindy')) return source;
  if (langPrefix && fenceToken.length < 3) return source;
  const start = tail.index! + tail[1].length;
  // A bare fence mid-answer may close an earlier snippet; only hide a bare fence
  // at the very start of the reply before the language tag arrives.
  if (!langPrefix && start !== 0) return source;
  const fenceChar = fenceToken[0];
  const fenceLen = Math.max(3, fenceToken.length);
  const candidate = `${source.slice(0, start)}${fenceChar.repeat(fenceLen)}${RICH_ANSWER_LANGUAGE}\n`;
  if (splitRichAnswer(candidate).some((part) => part.kind === 'rich' && part.key === start)) {
    return source.slice(0, start).replace(/(?:\r?\n)+$/, '');
  }
  return source;
}

export function hasOutboundRichAnswer(source: string): boolean {
  return hasRichAnswer(source) || stripPendingRichAnswerOpening(source, true) !== source;
}

/**
 * Project `cindy-ui` blocks according to the target client's rendering
 * capability. Native Cindy clients receive the original `cindy-ui` protocol
 * unchanged; external IM channels receive readable Markdown.
 */
export function projectRichAnswerForCapabilities(
  source: string,
  capabilities: ClientRenderCapabilities = EXTERNAL_IM_RENDER_CAPABILITIES,
  options: { final?: boolean } = {},
): string {
  if (capabilities.supportsCindyUi) return source;
  return richAnswerText(stripPendingRichAnswerOpening(source, options.final !== false));
}

export interface OutboundImTextOptions {
  /** True for terminal / persisted-read outputs; false while streaming live progress. */
  final: boolean;
  /** Target rendering capabilities (defaults to external IM without cindy-ui). */
  capabilities?: ClientRenderCapabilities;
  /**
   * Hide machine-local image paths (keep only alt text) when this surface
   * cannot upload attachments (e.g. live streaming progress or takeover briefs).
   */
  hideLocalImages?: boolean;
  /**
   * Localized fallback shown on finalization when a `cindy-ui`-only reply
   * yields no readable content after degradation.
   */
  incompleteText?: string;
}

/**
 * Unified outbound text projection for external IM channels:
 *   1. Degrade `cindy-ui` when `!capabilities.supportsCindyUi` (including
 *      suppressing pending opening fences, including truncated final replies).
 *   2. Strip internal web citation markers.
 *   3. Unlink local file links (keeping only their readable label).
 *   4. Optionally hide machine-local image paths during live streaming frames.
 *   5. On finalization, substitute `incompleteText` if a `cindy-ui`-only reply
 *      projected to empty, so raw protocol JSON never leaks and empty failures
 *      are explained clearly.
 */
export function projectOutboundImText(
  source: string,
  options: OutboundImTextOptions,
): string {
  const capabilities = options.capabilities ?? EXTERNAL_IM_RENDER_CAPABILITIES;
  let body = unlinkLocalFileLinks(
    stripInternalWebCitations(
      projectRichAnswerForCapabilities(source, capabilities, { final: options.final }),
    ),
  );
  if (options.hideLocalImages && body.includes('![')) {
    const local = new Map(
      taskImageReferences(body)
        .filter((ref) => localTaskImagePath(ref.url))
        .map((ref) => [ref.url, ref.url] as const),
    );
    if (local.size > 0) body = rewriteTaskImageReferences(body, local, 'alt');
  }
  if (
    options.final &&
    !capabilities.supportsCindyUi &&
    !body.trim() &&
    options.incompleteText &&
    hasOutboundRichAnswer(source)
  ) {
    return options.incompleteText;
  }
  return body;
}
