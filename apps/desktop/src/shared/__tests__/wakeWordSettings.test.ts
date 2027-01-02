import { describe, expect, it } from 'vitest';

import { getDefaultVoiceInputSettings, normalizeVoiceInputSettings } from '../voiceInputData';
import { defaultWakeWordPhrase, normalizeWakeWordPhrases, setWakeWordPhrase } from '../wakeWord';

describe('wake word settings', () => {
  it('defaults to off with the balanced sensitivity', () => {
    const settings = getDefaultVoiceInputSettings();
    expect(settings.wakeWordEnabled).toBe(false);
    expect(settings.wakeWordContinuousMode).toBe(false);
    expect(settings.wakeWordSensitivity).toBe('balanced');
    expect(settings.wakeWordPhrases).toEqual({});
  });

  it('normalizes enabled, sensitivity and phrase overrides', () => {
    const settings = normalizeVoiceInputSettings({
      wakeWordEnabled: true,
      wakeWordContinuousMode: true,
      wakeWordSensitivity: 'high',
      wakeWordPhrases: { 'bot-1': '  hey   小美  ', '': 'x', 'bot-2': '' },
    });
    expect(settings.wakeWordEnabled).toBe(true);
    expect(settings.wakeWordContinuousMode).toBe(true);
    expect(settings.wakeWordSensitivity).toBe('high');
    expect(settings.wakeWordPhrases).toEqual({ 'bot-1': 'hey 小美' });
  });

  it('falls back to balanced for unknown sensitivity values', () => {
    expect(normalizeVoiceInputSettings({ wakeWordSensitivity: 'extreme' }).wakeWordSensitivity)
      .toBe('balanced');
  });

  it('falls back to the default continuous mode for non-boolean values', () => {
    expect(normalizeVoiceInputSettings({ wakeWordContinuousMode: 'yes' as unknown as boolean })
      .wakeWordContinuousMode).toBe(false);
  });

  it('builds the default phrase from the companion name', () => {
    expect(defaultWakeWordPhrase('小明')).toBe('hi 小明');
    expect(defaultWakeWordPhrase('  ')).toBe('');
  });

  it('sets and clears a companion override', () => {
    const withOverride = setWakeWordPhrase({}, 'bot-1', 'hey 小美');
    expect(withOverride).toEqual({ 'bot-1': 'hey 小美' });
    expect(setWakeWordPhrase(withOverride, 'bot-1', null)).toEqual({});
  });

  it('caps phrase count and drops blank values', () => {
    const phrases = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`bot-${index}`, `hi ${index}`]));
    expect(Object.keys(normalizeWakeWordPhrases(phrases))).toHaveLength(64);
  });
});
