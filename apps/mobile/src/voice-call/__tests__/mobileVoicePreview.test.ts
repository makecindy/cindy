import { describe, expect, it } from 'vitest';
import type { VoiceCallRecord } from '@cindy/maker-shared/voice-call-record';
import { resolveMobileVoicePreviewLine } from '../mobileVoicePreview';

function makeRecord(turns: VoiceCallRecord['turns']): VoiceCallRecord {
  return {
    version: 1,
    callId: 'call-1',
    startedAt: 1_000,
    turns,
    handoffs: [],
  };
}

describe('resolveMobileVoicePreviewLine', () => {
  it('prefers live user transcript with CJK colon separator and collapses line breaks', () => {
    const result = resolveMobileVoicePreviewLine({
      transcript: '  帮我看看\n语音卡片布局  ',
      callRecord: makeRecord([
        { id: 'a1', role: 'assistant', text: '上一句回复', complete: true, createdAt: 1_100 },
      ]),
      youLabel: '你',
      assistantLabel: 'Cindy',
      fallbackHint: '直接开口说话 · 点此查看记录与设置',
      locale: 'zh-CN',
    });

    expect(result).toEqual({
      text: '你：帮我看看 语音卡片布局',
      hasSpeech: true,
    });
  });

  it('shows the latest non-empty assistant or user turn with matching speaker label', () => {
    const assistantLatest = resolveMobileVoicePreviewLine({
      transcript: '   ',
      callRecord: makeRecord([
        { id: 'u1', role: 'user', text: 'Check tests', complete: true, createdAt: 1_100 },
        { id: 'a1', role: 'assistant', text: 'All checks passed.', complete: true, createdAt: 1_200 },
        { id: 'a2', role: 'assistant', text: '   ', complete: false, createdAt: 1_300 },
      ]),
      youLabel: 'You',
      assistantLabel: 'Cindy',
      fallbackHint: 'Speak anytime · Tap for transcript & settings',
      locale: 'en',
    });

    expect(assistantLatest).toEqual({
      text: 'Cindy: All checks passed.',
      hasSpeech: true,
    });

    const userLatest = resolveMobileVoicePreviewLine({
      transcript: '',
      callRecord: makeRecord([
        { id: 'a1', role: 'assistant', text: 'Hi', complete: true, createdAt: 1_100 },
        { id: 'u2', role: 'user', text: '把按钮精简掉', complete: true, createdAt: 1_200 },
      ]),
      youLabel: '你',
      assistantLabel: '小助手',
      fallbackHint: '直接开口说话 · 点此查看记录与设置',
      locale: 'zh-CN',
    });

    expect(userLatest).toEqual({
      text: '你：把按钮精简掉',
      hasSpeech: true,
    });
  });

  it('falls back to the tap-for-more hint before any speech arrives', () => {
    const result = resolveMobileVoicePreviewLine({
      transcript: '',
      callRecord: null,
      youLabel: '你',
      assistantLabel: 'Cindy',
      fallbackHint: '直接开口说话 · 点此查看记录与设置',
      locale: 'zh-CN',
    });

    expect(result).toEqual({
      text: '直接开口说话 · 点此查看记录与设置',
      hasSpeech: false,
    });
  });
});
