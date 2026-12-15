import { describe, expect, it } from 'vitest';
import {
  inferPreferredSpokenLocale,
  inferSpokenLocaleFromText,
  resolveFallbackSpeechLocale,
} from '../spokenLocale';

describe('spokenLocale', () => {
  it('infers Chinese on an English system when recent cloud transcripts are Chinese', () => {
    expect(inferSpokenLocaleFromText('帮我看一下这个 PR')).toBe('zh-CN');
    expect(inferPreferredSpokenLocale({
      recentTexts: ['帮我看一下这个 PR', '把模拟器跑起来'],
      appLanguage: 'en',
      deviceLanguageTag: 'en-NZ',
      authRegion: 'global',
    })).toBe('zh-CN');
  });

  it('weights recent spoken language higher than older utterances', () => {
    expect(inferPreferredSpokenLocale({
      recentTexts: ['帮我检查一下日志', 'Please check the build log'],
      appLanguage: 'en',
      deviceLanguageTag: 'en-US',
    })).toBe('zh-CN');

    expect(inferPreferredSpokenLocale({
      recentTexts: ['Check the build log please', 'Run the tests now', '中文旧记录'],
      appLanguage: 'en',
      deviceLanguageTag: 'en-GB',
    })).toBe('en-GB');
  });

  it('detects Japanese and Korean scripts and respects Traditional Chinese context', () => {
    expect(inferSpokenLocaleFromText('おはようございます')).toBe('ja-JP');
    expect(inferSpokenLocaleFromText('안녕하세요 오늘 일정')).toBe('ko-KR');
    expect(inferSpokenLocaleFromText('幫我整理進度', { appLanguage: 'zh-TW' })).toBe('zh-TW');
  });

  it('respects explicit override, cn region default, and app language fallback', () => {
    expect(inferPreferredSpokenLocale({
      recentTexts: ['Hello world from tests'],
      explicitLocale: 'zh-CN',
      appLanguage: 'en',
      deviceLanguageTag: 'en-US',
    })).toBe('zh-CN');

    expect(inferPreferredSpokenLocale({
      recentTexts: [],
      appLanguage: 'en',
      deviceLanguageTag: 'en-US',
      authRegion: 'cn',
    })).toBe('zh-CN');

    expect(resolveFallbackSpeechLocale('zh-Hans-x-lzh', 'zh-Hans-CN')).toBe('zh-CN');
    expect(resolveFallbackSpeechLocale('en', 'en-GB')).toBe('en-GB');
    expect(resolveFallbackSpeechLocale('en', 'zh-Hans-CN')).toBe('en-US');
  });
});
