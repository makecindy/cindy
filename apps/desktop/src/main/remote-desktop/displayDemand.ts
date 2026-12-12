export const SCHEDULE_LEAD_MS = 3 * 60_000;
export const SCHEDULE_REFRESH_MS = 60_000;

export interface DisplayDemandSources {
  runningTasks(): number;
  nextScheduledRunAt(): Promise<number | null>;
  now(): number;
}

export class DisplayDemand {
  private nextRunAt: number | null = null;
  private readAt = Number.NEGATIVE_INFINITY;
  private reading = false;

  constructor(private readonly sources: DisplayDemandSources) {}

  needed(): boolean {
    this.refreshSchedules();
    if (this.sources.runningTasks() > 0) return true;
    return this.nextRunAt !== null && this.nextRunAt - this.sources.now() <= SCHEDULE_LEAD_MS;
  }

  private refreshSchedules(): void {
    const now = this.sources.now();
    if (this.reading || now - this.readAt < SCHEDULE_REFRESH_MS) return;
    this.reading = true;
    this.readAt = now;
    void this.sources
      .nextScheduledRunAt()
      .then((next) => {
        this.nextRunAt = next;
      })
      .catch(() => {
        this.nextRunAt = null;
      })
      .finally(() => {
        this.reading = false;
      });
  }
}
