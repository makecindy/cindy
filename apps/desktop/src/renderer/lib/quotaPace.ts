export interface QuotaPaceInput {
  utilization: number;
  resetsAt: number | null | undefined;
  windowMinutes: number;
  nowMs: number;
}

export interface QuotaPace {
  deltaPercent: number;
  expectedUsedPercent: number;
  actualUsedPercent: number;
  etaSeconds: number | null;
  willLastToReset: boolean;
}

const MIN_PREDICTION_PROGRESS = 0.03;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function computeQuotaPace(input: QuotaPaceInput): QuotaPace | null {
  const { resetsAt, windowMinutes, nowMs } = input;

  if (resetsAt == null || !Number.isFinite(resetsAt)) return null;
  if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) return null;

  const duration = windowMinutes * 60 * 1000;
  const timeUntilReset = resetsAt * 1000 - nowMs;
  if (timeUntilReset <= 0) return null;
  if (timeUntilReset > duration) return null;

  const elapsed = clamp(duration - timeUntilReset, 0, duration);
  const actual = Number.isFinite(input.utilization)
    ? clamp(input.utilization, 0, 100)
    : 0;

  if (elapsed === 0 && actual > 0) return null;
  if (elapsed / duration < MIN_PREDICTION_PROGRESS) return null;

  const expected = clamp((elapsed / duration) * 100, 0, 100);
  const result = {
    deltaPercent: actual - expected,
    expectedUsedPercent: expected,
    actualUsedPercent: actual,
  };

  if (actual >= 100) {
    return { ...result, etaSeconds: 0, willLastToReset: false };
  }

  if (actual === 0) {
    return { ...result, etaSeconds: null, willLastToReset: true };
  }

  const elapsedSeconds = elapsed / 1000;
  const timeUntilResetSeconds = timeUntilReset / 1000;
  const rate = actual / elapsedSeconds;
  const candidate = (100 - actual) / rate;

  if (candidate >= timeUntilResetSeconds) {
    return { ...result, etaSeconds: null, willLastToReset: true };
  }

  return { ...result, etaSeconds: candidate, willLastToReset: false };
}
