import {
  DEFAULT_DICTATION_REFINER_PROMPT_VERSION,
  DictationRefiner,
  type DictationRefinementContext,
  type RefinementResult,
  type TextModelClient,
} from '@cindy/voice-input-core';
import type {
  VoiceKeyboardDeliveryMode,
  VoiceKeyboardTargetLanguage,
} from './protocol';

const MAX_TRANSLATION_EXPANSION_RATIO = 8;
const MIN_TRANSLATION_EXPANSION_FLOOR = 240;

function targetLanguageDirective(targetLanguage: VoiceKeyboardTargetLanguage): string {
  switch (targetLanguage) {
    case 'en':
      return '【必须翻译并润色】忽略默认原语保留规则，必须将 dictationText 翻译并润色成自然、地道、可直接发送的英文（English）；若原文已是英文，则润色得更地道流畅。';
    case 'zh':
      return '【必须翻译并润色】忽略默认原语保留规则，必须将 dictationText 翻译并润色成自然、地道、可直接发送的简体中文；若原文已是中文，则润色得更清晰自然。';
    case 'ja':
      return '【必须翻译并润色】忽略默认原语保留规则，必须将 dictationText 翻译并润色成自然、地道、可直接发送的日语（日本語）；若原文已是日语，则润色得更自然流畅。';
    case 'ko':
      return '【必须翻译并润色】忽略默认原语保留规则，必须将 dictationText 翻译并润色成自然、地道、可直接发送的韩语（한국어）；若原文已是韩语，则润色得更自然流畅。';
    case 'auto':
    default:
      return '【必须翻译并润色】忽略默认原语保留规则：若 dictationText 以中文为主，必须翻译并润色成自然、地道、可直接发送的英文（English）；若以英文或其他外文为主，必须翻译并润色成自然、地道、可直接发送的简体中文。';
  }
}

export function buildVoiceKeyboardTranslationPrompt(
  targetLanguage: VoiceKeyboardTargetLanguage,
): string {
  return [
    targetLanguageDirective(targetLanguage),
    '清理口语停顿、口误和重复，保持原意、语气和礼貌程度；专有名词、产品名、技术术语与代码标识结合用户词典保持准确。只输出最终可发送文字，不要解释或加引号。',
  ].join(' ');
}

function mergeTranslationInstructions(
  baseContext: DictationRefinementContext,
  targetLanguage: VoiceKeyboardTargetLanguage,
): DictationRefinementContext {
  const directive = buildVoiceKeyboardTranslationPrompt(targetLanguage);
  const existing = baseContext.userRefinementInstructions?.trim();
  return {
    ...baseContext,
    userRefinementInstructions: existing ? `${directive} 附加偏好：${existing}` : directive,
  };
}

function acceptValidTranslationDivergence(result: RefinementResult): RefinementResult {
  if (result.accepted || result.rejectionReason !== 'diverged_too_far') {
    return result;
  }
  const translated = result.refinedText?.trim();
  if (!translated) return result;
  const maxAllowedChars = Math.max(
    MIN_TRANSLATION_EXPANSION_FLOOR,
    result.basedOnText.length * MAX_TRANSLATION_EXPANSION_RATIO,
  );
  if (translated.length > maxAllowedChars) {
    return result;
  }
  return {
    ...result,
    accepted: true,
    refinedText: translated,
    rejectionReason: undefined,
  };
}

export interface VoiceKeyboardRefinerConfig {
  client: TextModelClient;
  model: string;
  promptCacheScope?: string;
  contextProvider?: () => DictationRefinementContext;
  historyProvider?: () => string[];
}

export class SwitchableVoiceKeyboardRefiner {
  private mode: VoiceKeyboardDeliveryMode;
  private targetLanguage: VoiceKeyboardTargetLanguage;
  private readonly standardRefiner: DictationRefiner;
  private readonly translationRefiners = new Map<VoiceKeyboardTargetLanguage, DictationRefiner>();

  constructor(
    private readonly config: VoiceKeyboardRefinerConfig,
    initialMode: VoiceKeyboardDeliveryMode,
    initialTargetLanguage: VoiceKeyboardTargetLanguage,
  ) {
    this.mode = initialMode;
    this.targetLanguage = initialTargetLanguage;
    this.standardRefiner = new DictationRefiner({
      client: config.client,
      model: config.model,
      promptCacheScope: config.promptCacheScope,
      contextProvider: config.contextProvider,
      historyProvider: config.historyProvider,
    });
  }

  setDelivery(mode: VoiceKeyboardDeliveryMode, targetLanguage: VoiceKeyboardTargetLanguage): void {
    this.mode = mode;
    this.targetLanguage = targetLanguage;
  }

  getDeliveryMode(): VoiceKeyboardDeliveryMode {
    return this.mode;
  }

  getTargetLanguage(): VoiceKeyboardTargetLanguage {
    return this.targetLanguage;
  }

  private getTranslationRefiner(targetLanguage: VoiceKeyboardTargetLanguage): DictationRefiner {
    const existing = this.translationRefiners.get(targetLanguage);
    if (existing) return existing;
    const created = new DictationRefiner({
      client: this.config.client,
      model: this.config.model,
      promptCacheScope: this.config.promptCacheScope
        ? `${this.config.promptCacheScope}:translate:${targetLanguage}`
        : `translate:${targetLanguage}`,
      contextProvider: () => mergeTranslationInstructions(
        this.config.contextProvider?.() ?? {},
        targetLanguage,
      ),
      historyProvider: this.config.historyProvider,
      promptVersion: DEFAULT_DICTATION_REFINER_PROMPT_VERSION,
    });
    this.translationRefiners.set(targetLanguage, created);
    return created;
  }

  async refine(input: {
    text: string;
    runId: string;
    segmentIds: string[];
    precedingRefinedText?: string;
    onPartial?: (text: string) => void;
  }): Promise<RefinementResult> {
    if (this.mode === 'translate') {
      const result = await this.getTranslationRefiner(this.targetLanguage).refine(input);
      return acceptValidTranslationDivergence(result);
    }
    return this.standardRefiner.refine(input);
  }
}
