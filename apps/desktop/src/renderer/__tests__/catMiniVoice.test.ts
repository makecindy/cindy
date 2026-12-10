import { describe, expect, it, vi } from 'vitest';
import { beginVoiceNote, pcmWave } from '../cat-mini-voice';

describe('companion voice notes', () => {
  it('writes a playable 16-bit WAV without changing sample duration or signed amplitudes', () => {
    const buffer = { sampleRate: 24000, getChannelData: () => Float32Array.of(-1, 0, 1) };
    const wav = pcmWave(buffer);
    const header = new DataView(wav);
    expect(new TextDecoder().decode(wav.slice(8, 12))).toBe('WAVE');
    expect(header.getUint32(24, true)).toBe(24000);
    expect(header.getUint32(40, true)).toBe(6);
    expect([44, 46, 48].map((i) => header.getInt16(i, true))).toEqual([-32768, 0, 32767]);
  });
  it('releases the microphone if recorder startup fails', async () => {
    const stop = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) },
    });
    vi.stubGlobal(
      'MediaRecorder',
      class {
        constructor() {
          throw Error('unsupported');
        }
      },
    );
    try {
      await expect(beginVoiceNote()).rejects.toThrow('unsupported');
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
