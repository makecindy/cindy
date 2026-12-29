const RECOVERY_WINDOW_MS = 60_000;

export class AsrRecoveryWindow {
  private attempts = 0;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly limit: number) {}

  get available(): boolean {
    return this.attemptsAt(performance.now()) < this.limit;
  }

  recordAttempt(now = performance.now()): number {
    this.attempts = this.attemptsAt(now) + 1;
    this.lastAttemptAt = now;
    return this.attempts;
  }

  reset(): void {
    this.attempts = 0;
    this.lastAttemptAt = Number.NEGATIVE_INFINITY;
  }

  private attemptsAt(now: number): number {
    return now - this.lastAttemptAt >= RECOVERY_WINDOW_MS ? 0 : this.attempts;
  }
}
