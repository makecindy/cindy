import { describe, expect, it, vi } from 'vitest';
import type { Maker } from '@cindy/maker-core';
import { encodeCatalogModelPin } from '../../../shared/catalogModelPin';
import {
  buildFromEnglishSystemPrompt,
  buildToEnglishSystemPrompt,
  buildWorkingAiEnglishModeNote,
  createTranslationRelayRunner,
  protectFencedCodeBlocks,
  restoreFencedCodeBlocks,
  shouldTranslateAssistantTextFromEnglish,
  shouldTranslateUserTextToEnglish,
} from '../translationRelayCore';

const fakeMaker = {} as Maker;

describe('translationRelayCore', () => {
  it('protects and restores multiple fenced code blocks verbatim', () => {
    const input = [
      '请修复下面两段代码：',
      '```ts',
      'const msg = "保留中文";',
      '```',
      '以及：',
      '~~~bash',
      'echo "hello"',
      '~~~',
    ].join('\n');

    const { masked, blocks } = protectFencedCodeBlocks(input);
    expect(blocks).toHaveLength(2);
    expect(masked).toContain('[[[CINDY_CODE_BLOCK_0]]]');
    expect(masked).toContain('[[[CINDY_CODE_BLOCK_1]]]');
    expect(masked).not.toContain('保留中文');

    const { restored, allRestored } = restoreFencedCodeBlocks(
      masked.replace('请修复下面两段代码：', 'Fix the two snippets below:').replace('以及：', 'And:'),
      blocks,
    );
    expect(allRestored).toBe(true);
    expect(restored).toContain('const msg = "保留中文";');
    expect(restored).toContain('echo "hello"');
  });

  it('detects missing placeholders when restoring fenced code blocks', () => {
    const { restored, allRestored } = restoreFencedCodeBlocks('Translated without block', [
      '```ts\nconst x = 1;\n```',
    ]);
    expect(allRestored).toBe(false);
    expect(restored).toBe('Translated without block');
  });

  it('skips slash commands, empty text, code-only text, and ASCII-only text for CJK locales', () => {
    expect(shouldTranslateUserTextToEnglish('', 'zh-CN')).toBe(false);
    expect(shouldTranslateUserTextToEnglish('/compact', 'zh-CN')).toBe(false);
    expect(shouldTranslateUserTextToEnglish('[UI_ACTION_TRIGGER] continue', 'zh-CN')).toBe(false);
    expect(shouldTranslateUserTextToEnglish('```ts\nconst a = "中文";\n```', 'zh-CN')).toBe(false);
    expect(shouldTranslateUserTextToEnglish('```js\nconst a = "中文";\n````', 'zh-CN')).toBe(false);
    expect(shouldTranslateUserTextToEnglish('```js\nconst a = "中文";', 'zh-CN')).toBe(false);
    expect(shouldTranslateUserTextToEnglish('Refactor the parser module', 'zh-CN')).toBe(false);
    expect(shouldTranslateUserTextToEnglish('请帮我重构 parser 模块', 'zh-CN')).toBe(true);
    expect(shouldTranslateUserTextToEnglish('Refactoriza el módulo', 'es')).toBe(true);
  });

  it('detects assistant output needing translation', () => {
    expect(shouldTranslateAssistantTextFromEnglish('', 'zh-CN')).toBe(false);
    expect(shouldTranslateAssistantTextFromEnglish('```ts\nconst a = 1;\n```', 'zh-CN')).toBe(false);
    expect(shouldTranslateAssistantTextFromEnglish('I updated `foo.ts` to fix the race.', 'zh-CN')).toBe(true);
  });

  it('builds English-working prompt notes and system prompts with target language name', () => {
    expect(buildToEnglishSystemPrompt('zh-CN')).toContain('Simplified Chinese');
    expect(buildFromEnglishSystemPrompt('ja')).toContain('Japanese');
    expect(buildWorkingAiEnglishModeNote('zh-CN')).toContain('Dual-AI Translation Mode');
  });

  it('translates user input into English while preserving fenced code blocks', async () => {
    const requestUtilityText = vi.fn(async (_maker, prompt: string) => ({
      ok: true as const,
      text: prompt.replace('请解释这段代码', 'Explain this code'),
      providerId: 'xd',
      model: 'deepseek/deepseek-v4-flash',
      transport: 'litellm-chat-completions' as const,
      attempts: [],
    }));
    const runner = createTranslationRelayRunner({
      requestUtilityText,
      getMaker: () => fakeMaker,
    });

    const result = await runner.translateUserInputToEnglish({
      sessionId: 's1',
      text: '请解释这段代码\n```ts\nconst x = 42;\n```',
      targetLocale: 'zh-CN',
      modelRef: '',
    });

    expect(result).toEqual({
      status: 'translated',
      text: 'Explain this code\n```ts\nconst x = 42;\n```',
      model: 'deepseek/deepseek-v4-flash',
    });
    expect(requestUtilityText).toHaveBeenCalledWith(
      fakeMaker,
      '请解释这段代码\n[[[CINDY_CODE_BLOCK_0]]]',
      expect.objectContaining({
        source: 'translation-relay',
        sessionId: 's1',
        disableReasoning: true,
        rejectTruncatedOutput: true,
      }),
    );
  });

  it('routes explicit catalog model pins and falls back on code block mismatch', async () => {
    const pin = encodeCatalogModelPin({
      providerId: 'openai',
      agentKind: 'codex',
      model: 'gpt-4o-mini',
    });
    const requestUtilityText = vi.fn(async () => ({
      ok: true as const,
      text: 'Dropped the code block placeholder',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      transport: 'litellm-chat-completions' as const,
      attempts: [],
    }));
    const runner = createTranslationRelayRunner({
      requestUtilityText,
      getMaker: () => fakeMaker,
    });

    const result = await runner.translateAssistantOutputFromEnglish({
      sessionId: 's2',
      text: 'Here is the fix:\n```ts\nreturn true;\n```',
      targetLocale: 'zh-CN',
      modelRef: pin,
    });

    expect(requestUtilityText).toHaveBeenCalledWith(
      fakeMaker,
      expect.any(String),
      expect.objectContaining({
        providerId: 'openai',
        agentKind: 'codex',
        model: 'gpt-4o-mini',
      }),
    );
    expect(result).toEqual({
      status: 'failed',
      text: 'Here is the fix:\n```ts\nreturn true;\n```',
      model: 'gpt-4o-mini',
      errorReason: 'code_block_mismatch',
    });
  });

  it('returns failed status when utility text request fails', async () => {
    const runner = createTranslationRelayRunner({
      requestUtilityText: vi.fn(async () => ({
        ok: false as const,
        reason: 'timeout' as const,
        attempts: [],
      })),
      getMaker: () => fakeMaker,
    });

    const result = await runner.translateAssistantOutputFromEnglish({
      sessionId: 's3',
      text: 'Done updating tests.',
      targetLocale: 'zh-CN',
      modelRef: '',
    });

    expect(result).toEqual({
      status: 'failed',
      text: 'Done updating tests.',
      errorReason: 'timeout',
    });
  });
});
