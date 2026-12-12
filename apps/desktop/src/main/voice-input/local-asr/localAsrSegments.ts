export const MAX_SEGMENT_SECONDS = 28;
const SEARCH_WINDOW_SECONDS = 10;
const ENERGY_WINDOW_SECONDS = 0.2;
const ENERGY_STEP_SECONDS = 0.02;

export type DecodeSegment = { start: number; end: number };

export function planDecodeSegments(sampleCount: number, sampleRate: number, samples: Float32Array): DecodeSegment[] {
  if (sampleCount <= 0) return [];
  const maxLen = Math.max(1, Math.round(MAX_SEGMENT_SECONDS * sampleRate));
  const segments: DecodeSegment[] = [];
  let start = 0;
  while (sampleCount - start > maxLen) {
    const cut = quietestCut(samples, sampleRate, start + maxLen - Math.round(SEARCH_WINDOW_SECONDS * sampleRate), start + maxLen);
    segments.push({ start, end: cut });
    start = cut;
  }
  segments.push({ start, end: sampleCount });
  return segments;
}

export function quietestCut(samples: Float32Array, sampleRate: number, from: number, to: number): number {
  const window = Math.max(1, Math.round(ENERGY_WINDOW_SECONDS * sampleRate));
  const step = Math.max(1, Math.round(ENERGY_STEP_SECONDS * sampleRate));
  from = Math.max(0, from);
  let bestCenter = to;
  let bestEnergy = Number.POSITIVE_INFINITY;
  for (let windowStart = from; windowStart + window <= to; windowStart += step) {
    let energy = 0;
    for (let i = windowStart; i < windowStart + window; i += 1) {
      const value = samples[i] ?? 0;
      energy += value * value;
    }
    if (energy <= bestEnergy) {
      bestEnergy = energy;
      bestCenter = windowStart + Math.floor(window / 2);
    }
  }
  return bestCenter;
}

const CJK_OR_FULLWIDTH = /[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/;

export function joinDecodedPieces(pieces: readonly string[]): string {
  let out = '';
  for (const piece of pieces) {
    const text = piece.trim();
    if (!text) continue;
    if (!out) {
      out = text;
      continue;
    }
    const needsSpace = !CJK_OR_FULLWIDTH.test(out.at(-1) ?? '') && !CJK_OR_FULLWIDTH.test(text[0] ?? '');
    out += needsSpace ? ` ${text}` : text;
  }
  return out;
}
