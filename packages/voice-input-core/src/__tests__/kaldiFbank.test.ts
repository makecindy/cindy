import { describe, expect, it, vi } from 'vitest';
import { computeKaldiFbank, KALDI_FBANK_DIM } from '../speaker-onnx/kaldiFbank.js';

describe('Kaldi fbank table and window reuse', () => {
  const signal = (length: number) => Float32Array.from({ length }, (_, i) => ((i * 11) % 37 - 18) / 32);

  it('evaluates the mel scale only once per FFT bin on the cold frame', () => {
    const counters = (() => {
      const log = vi.spyOn(Math, 'log');
      try {
        computeKaldiFbank(signal(80));
        const initial = log.mock.calls.length;
        log.mockClear();
        computeKaldiFbank(signal(80));
        return { initial, subsequent: log.mock.calls.length };
      } finally {
        log.mockRestore();
      }
    })();

    expect(counters).toEqual({ initial: 256 + 2 + KALDI_FBANK_DIM, subsequent: KALDI_FBANK_DIM });
  });

  it('matches the previous frame features at reflected boundaries and interior windows', () => {
    const bins = [0, 7, 35, 79];
    const short = computeKaldiFbank(signal(81));
    const multiple = computeKaldiFbank(signal(641));
    expect(short.numFrames).toBe(1);
    expect(multiple.numFrames).toBe(4);
    const reference = [
      [short.data, 0, [-10.803859, -6.739043, 1.413147, 4.184548]],
      [multiple.data, 0, [-10.215690, -8.022400, -0.803389, 4.165803]],
      [multiple.data, 1, [-11.020448, -12.106345, -6.197046, 4.349304]],
      [multiple.data, 3, [-11.688456, -9.225269, -0.356299, 4.249059]],
    ] as const;
    for (const [values, frame, expected] of reference) {
      for (const [index, bin] of bins.entries()) {
        expect(values[frame * KALDI_FBANK_DIM + bin]).toBeCloseTo(expected[index], 5);
      }
    }
  });
});
