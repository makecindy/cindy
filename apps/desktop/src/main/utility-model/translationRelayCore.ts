import type { Maker } from '@cindy/maker-core';
import {
  auxiliaryRouteRefId,
  parseAuxiliaryModelRef,
} from '../../shared/auxiliaryModelChain.js';
import {
  translationRelayEnglishName,
  type TranslationRelayTargetLocale,
} from '../../shared/translationRelaySettings.js';
import type { UtilityTextResult } from '../../shared/utilityTextResult.js';
import type { UtilityTextRequestOptions } from './oneShotCandidatesCore.js';

const FENCE_OPEN_PATTERN = /^[ \t]*(`{3,}|~{3,})/;
const PLACEHOLDER_PREFIX = '[[[CINDY_CODE_BLOCK_';
const PLACEHOLDER_SUFFIX = ']]]';
const CJK_SCRIPT_LOCALES: ReadonlySet<TranslationRelayTargetLocale> = new Set([
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'zh-Hans-x-lzh',
  'zh-Hant-x-lzh',
]);
const CJK_CHAR_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const LETTER_PATTERN = /\p{L}/u;
const INLINE_CODE_PATTERN = /`[^`\n]+`/g;
const URL_PATTERN = /https?:\/\/\S+/g;

const INPUT_TRANSLATION_TIMEOUT_MS = 30_000;
const OUTPUT_TRANSLATION_TIMEOUT_MS = 60_000;
const MIN_TRANSLATION_MAX_TOKENS = 1024;
const MAX_TRANSLATION_MAX_TOKENS = 16_384;

export interface ProtectedCodeBlocks {
  masked: string;
  blocks: string[];
}

export function protectFencedCodeBlocks(text: string): ProtectedCodeBlocks {
  const blocks: string[] = [];
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const stripped = line.endsWith('\r') ? line.slice(0, -1) : line;
    const openMatch = FENCE_OPEN_PATTERN.exec(stripped);
    if (openMatch) {
      const marker = openMatch[1]!;
      const markerChar = marker[0]!;
      const markerLen = marker.length;
      const info = stripped.slice(openMatch[0].length);
      const validOpener = markerChar !== '`' || !info.includes('`');
      if (validOpener) {
        let closeIdx = -1;
        for (let j = i + 1; j < lines.length; j += 1) {
          const candidate = lines[j]!.endsWith('\r') ? lines[j]!.slice(0, -1) : lines[j]!;
          const closeMatch = FENCE_OPEN_PATTERN.exec(candidate);
          if (
            closeMatch
            && closeMatch[1]![0] === markerChar
            && closeMatch[1]!.length >= markerLen
            && candidate.slice(closeMatch[0].length).trim().length === 0
          ) {
            closeIdx = j;
            break;
          }
        }
        const endIdx = closeIdx === -1 ? lines.length - 1 : closeIdx;
        const block = lines.slice(i, endIdx + 1).join('\n');
        const index = blocks.length;
        blocks.push(block);
        out.push(`${PLACEHOLDER_PREFIX}${index}${PLACEHOLDER_SUFFIX}`);
        i = endIdx + 1;
        continue;
      }
    }
    out.push(line);
    i += 1;
  }
  return { masked: out.join('\n'), blocks };
}

export function restoreFencedCodeBlocks(
  text: string,
  blocks: readonly string[],
): { restored: string; allRestored: boolean } {
  if (blocks.length === 0) return { restored: text, allRestored: true };
  let restored = text;
  let allRestored = true;
  for (let index = 0; index < blocks.length; index += 1) {
    const token = `${PLACEHOLDER_PREFIX}${index}${PLACEHOLDER_SUFFIX}`;
    if (!restored.includes(token)) {
      allRestored = false;
      continue;
    }
    restored = restored.split(token).join(blocks[index]);
  }
  return { restored, allRestored };
}

function stripNonProseForDetection(text: string): string {
  const { masked } = protectFencedCodeBlocks(text);
  return masked
    .replace(/\[\[\[CINDY_CODE_BLOCK_\d+\]\]\]/g, ' ')
    .replace(INLINE_CODE_PATTERN, ' ')
    .replace(URL_PATTERN, ' ')
    .trim();
}

export function shouldTranslateUserTextToEnglish(
  text: string,
  targetLocale: TranslationRelayTargetLocale,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('[UI_ACTION_TRIGGER]')) return false;
  const prose = stripNonProseForDetection(trimmed);
  if (!prose) return false;
  if (CJK_SCRIPT_LOCALES.has(targetLocale)) {
    return CJK_CHAR_PATTERN.test(prose);
  }
  return LETTER_PATTERN.test(prose);
}

export function shouldTranslateAssistantTextFromEnglish(
  text: string,
  _targetLocale: TranslationRelayTargetLocale,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const prose = stripNonProseForDetection(trimmed);
  return LETTER_PATTERN.test(prose);
}

export function buildToEnglishSystemPrompt(targetLocale: TranslationRelayTargetLocale): string {
  const sourceName = translationRelayEnglishName(targetLocale);
  return [
    `You are a high-fidelity technical translator converting a user's prompt from ${sourceName} into clear, natural English for a working AI assistant.`,
    'Return ONLY the translated English text. Do not add commentary, labels, explanations, or surrounding quotes.',
    'Preserve every placeholder matching [[[CINDY_CODE_BLOCK_N]]] verbatim and in its original position.',
    'Preserve inline code (`...`), file paths, CLI commands, identifiers, error logs, URLs, Markdown formatting, and any quoted text the user explicitly asks to keep in the original language.',
  ].join('\n');
}

export function buildFromEnglishSystemPrompt(targetLocale: TranslationRelayTargetLocale): string {
  const targetName = translationRelayEnglishName(targetLocale);
  return [
    `You are a high-fidelity technical translator translating an AI assistant's English response into clear, natural ${targetName}.`,
    'Return ONLY the translated response. Do not add commentary, labels, explanations, or surrounding quotes.',
    'Preserve every placeholder matching [[[CINDY_CODE_BLOCK_N]]] verbatim and in its original position.',
    'Preserve inline code (`...`), file paths, CLI commands, identifiers, stack traces, URLs, Markdown links, headings, lists, and tables verbatim.',
  ].join('\n');
}

export function buildWorkingAiEnglishModeNote(targetLocale: TranslationRelayTargetLocale): string {
  const targetName = translationRelayEnglishName(targetLocale);
  return `[Dual-AI Translation Mode] System note for this turn (not written by the user). The user's input has been translated from ${targetName} into English. Reason and write your final response in clear English so it can be automatically translated back to ${targetName}. Keep code blocks, paths, identifiers, and any text the user explicitly asked to output in ${targetName} intact.`;
}

function estimateMaxTokens(text: string): number {
  const estimated = Math.ceil(text.length * 1.6) + 512;
  return Math.max(MIN_TRANSLATION_MAX_TOKENS, Math.min(MAX_TRANSLATION_MAX_TOKENS, estimated));
}

function resolveModelRequestOptions(
  modelRef: string,
  expandRouteRef?: (routeId: string) => readonly string[],
): Partial<UtilityTextRequestOptions> {
  const trimmed = modelRef.trim();
  if (!trimmed) return {};
  const routeId = auxiliaryRouteRefId(trimmed);
  const effectiveRef = routeId ? (expandRouteRef?.(routeId)[0] ?? '') : trimmed;
  if (!effectiveRef) return {};
  const parsed = parseAuxiliaryModelRef(effectiveRef);
  if (!parsed) return {};
  if (parsed.kind === 'profile') {
    return { pinnedProfileId: parsed.id };
  }
  return {
    providerId: parsed.route.providerId,
    agentKind: parsed.route.agentKind,
    model: parsed.route.model,
  };
}

export interface TranslationRelayRunnerDeps {
  requestUtilityText(
    maker: Maker,
    prompt: string,
    opts?: UtilityTextRequestOptions,
  ): Promise<UtilityTextResult>;
  getMaker(): Maker | null | Promise<Maker | null>;
  expandRouteRef?(routeId: string): readonly string[];
  log?: {
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface TranslationRelayResult {
  status: 'translated' | 'skipped' | 'failed';
  text: string;
  model?: string;
  errorReason?: string;
}

export interface TranslateUserInputParams {
  sessionId: string;
  text: string;
  targetLocale: TranslationRelayTargetLocale;
  modelRef: string;
  signal?: AbortSignal;
}

export interface TranslateAssistantOutputParams {
  sessionId: string;
  text: string;
  targetLocale: TranslationRelayTargetLocale;
  modelRef: string;
  signal?: AbortSignal;
  onPartialText?: (text: string) => void;
}

export function createTranslationRelayRunner(deps: TranslationRelayRunnerDeps) {
  async function runTranslation(params: {
    sessionId: string;
    text: string;
    systemPrompt: string;
    modelRef: string;
    timeoutMs: number;
    signal?: AbortSignal;
    onPartialText?: (text: string) => void;
  }): Promise<TranslationRelayResult> {
    const maker = await deps.getMaker();
    if (!maker) {
      deps.log?.warn('translation relay skipped: maker runtime unavailable', {
        sessionId: params.sessionId,
      });
      return { status: 'failed', text: params.text, errorReason: 'maker_unavailable' };
    }
    const { masked, blocks } = protectFencedCodeBlocks(params.text);
    const modelOpts = resolveModelRequestOptions(params.modelRef, deps.expandRouteRef);
    let result: UtilityTextResult;
    try {
      result = await deps.requestUtilityText(maker, masked, {
        ...modelOpts,
        source: 'translation-relay',
        sessionId: params.sessionId,
        systemPrompt: params.systemPrompt,
        disableReasoning: true,
        rejectTruncatedOutput: true,
        maxTokens: estimateMaxTokens(masked),
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        ...(params.onPartialText
          ? {
              onText: (partial) => {
                const { restored } = restoreFencedCodeBlocks(partial, blocks);
                params.onPartialText?.(restored);
              },
            }
          : {}),
      });
    } catch (error) {
      deps.log?.warn('translation relay request threw', {
        sessionId: params.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: 'failed', text: params.text, errorReason: 'request_failed' };
    }
    if (!result.ok) {
      deps.log?.warn('translation relay failed', {
        sessionId: params.sessionId,
        reason: result.reason,
      });
      return { status: 'failed', text: params.text, errorReason: result.reason };
    }
    const trimmed = result.text.trim();
    if (!trimmed) {
      return { status: 'failed', text: params.text, errorReason: 'empty_response' };
    }
    const { restored, allRestored } = restoreFencedCodeBlocks(trimmed, blocks);
    if (!allRestored) {
      deps.log?.warn('translation relay dropped code block placeholder, falling back to original', {
        sessionId: params.sessionId,
        model: result.model,
      });
      return {
        status: 'failed',
        text: params.text,
        model: result.model,
        errorReason: 'code_block_mismatch',
      };
    }
    return {
      status: 'translated',
      text: restored,
      model: result.model,
    };
  }

  async function translateUserInputToEnglish(
    params: TranslateUserInputParams,
  ): Promise<TranslationRelayResult> {
    if (!shouldTranslateUserTextToEnglish(params.text, params.targetLocale)) {
      return { status: 'skipped', text: params.text };
    }
    return runTranslation({
      sessionId: params.sessionId,
      text: params.text,
      systemPrompt: buildToEnglishSystemPrompt(params.targetLocale),
      modelRef: params.modelRef,
      timeoutMs: INPUT_TRANSLATION_TIMEOUT_MS,
      signal: params.signal,
    });
  }

  async function translateAssistantOutputFromEnglish(
    params: TranslateAssistantOutputParams,
  ): Promise<TranslationRelayResult> {
    if (!shouldTranslateAssistantTextFromEnglish(params.text, params.targetLocale)) {
      return { status: 'skipped', text: params.text };
    }
    return runTranslation({
      sessionId: params.sessionId,
      text: params.text,
      systemPrompt: buildFromEnglishSystemPrompt(params.targetLocale),
      modelRef: params.modelRef,
      timeoutMs: OUTPUT_TRANSLATION_TIMEOUT_MS,
      signal: params.signal,
      onPartialText: params.onPartialText,
    });
  }

  return {
    translateUserInputToEnglish,
    translateAssistantOutputFromEnglish,
  };
}
