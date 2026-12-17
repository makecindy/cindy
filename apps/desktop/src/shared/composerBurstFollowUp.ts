export const COMPOSER_BURST_INTERVAL = { min: 5, max: 60, step: 5, defaultValue: 30 } as const;

export function isComposerBurstInterval(value: unknown): value is number {
  return typeof value === 'number' &&
    value >= COMPOSER_BURST_INTERVAL.min && value <= COMPOSER_BURST_INTERVAL.max &&
    value % COMPOSER_BURST_INTERVAL.step === 0;
}
