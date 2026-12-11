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

export function stripPendingRichAnswerOpening(source: string, final = false): string {
  const tail = source.match(/(^|\n)( {0,3}(?:`+|~+))([^\n]*)$/);
  if (!tail) return source;
  const fenceToken = tail[2].trimStart();
  const langPrefix = tail[3].trim().toLowerCase();
  if (!RICH_ANSWER_LANGUAGE.startsWith(langPrefix)) return source;
  if (final && !langPrefix.startsWith('cindy')) return source;
  if (langPrefix && fenceToken.length < 3) return source;
  const start = tail.index! + tail[1].length;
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

export function projectRichAnswerForCapabilities(
  source: string,
  capabilities: ClientRenderCapabilities = EXTERNAL_IM_RENDER_CAPABILITIES,
  options: { final?: boolean } = {},
): string {
  if (capabilities.supportsCindyUi) return source;
  return richAnswerText(stripPendingRichAnswerOpening(source, options.final !== false));
}

export interface OutboundImTextOptions {
  final: boolean;
  capabilities?: ClientRenderCapabilities;
  hideLocalImages?: boolean;
  incompleteText?: string;
}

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
