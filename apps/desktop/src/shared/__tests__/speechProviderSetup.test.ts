import { describe, expect, it } from 'vitest';

import { isSpeechModel } from '../speechProviderSetup.js';

describe('speech model classification', () => {
  const speechIds = ['mimo-v2.5-tts', 'mimo-v2.5-tts-voiceclone', 'mimo-v2.5-tts-voicedesign'];

  it('classifies the exact MiMo Token Plan speech IDs without guessing similar names', () => {
    for (const id of speechIds) {
      expect(isSpeechModel({ id, discoveredMetadata: {} }), id).toBe(true);
      expect(isSpeechModel({ id }), id).toBe(true);
    }
    for (const id of ['mimo-v2.5', 'mimo-v2.5-tts-v2', 'mimo-v2.5-tts-voiceclone-v2', 'mimo-v2.5-tts-voicedesign-preview']) {
      expect(isSpeechModel({ id, discoveredMetadata: {} }), id).toBe(false);
    }
  });

  it('keeps explicit model type ahead of the catalog default', () => {
    expect(isSpeechModel({ id: 'mimo-v2.5-tts', mode: 'chat' })).toBe(false);
    expect(isSpeechModel({ id: 'mimo-v2.5-tts', discoveredMetadata: { mode: 'chat' } })).toBe(false);
    expect(isSpeechModel({ id: 'custom-voice', mode: 'audio_speech' })).toBe(true);
  });
});
