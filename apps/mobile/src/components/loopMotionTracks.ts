export interface LoopTrack {
  property: 'opacity' | 'scale' | 'rotate' | 'translateX';
  values: readonly number[];
  times: readonly number[];
}

export const SPIN_TRACKS: readonly LoopTrack[] = [{ property: 'rotate', values: [0, 360], times: [0, 1] }];

const EASE_SAMPLES = 8;
const easeInOut = (fraction: number) => (1 - Math.cos(Math.PI * fraction)) / 2;

export function breatheTrack(low: number, high: number, peak = 0.5): LoopTrack {
  const values: number[] = [];
  const times: number[] = [];
  for (let i = 0; i <= EASE_SAMPLES; i += 1) {
    values.push(low + (high - low) * easeInOut(i / EASE_SAMPLES));
    times.push(peak * i / EASE_SAMPLES);
  }
  for (let i = 1; i <= EASE_SAMPLES; i += 1) {
    values.push(high + (low - high) * easeInOut(i / EASE_SAMPLES));
    times.push(peak + (1 - peak) * i / EASE_SAMPLES);
  }
  return { property: 'opacity', values, times };
}

export const RUNNING_BREATH_CYCLE_MS = 1_500;
export const RUNNING_BREATH_TRACKS: readonly LoopTrack[] = [breatheTrack(0.3, 1)];
