export const STARTUP_QUEUED_RESUME_STAGGER_STEP_MS = 1_500;
export const STARTUP_QUEUED_RESUME_STAGGER_MAX_MS = 30_000;

export interface StartupQueuedInputResumeDeps {
  isCurrent(): boolean;
  listCandidateSessionIds(): Promise<readonly string[]>;
  ensureQueueRestored(sessionId: string): Promise<void>;
  isEligible(sessionId: string): Promise<boolean>;
  resumeSessionQueue(sessionId: string): boolean;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

export interface StartupQueuedInputResumeSummary {
  scheduledCount: number;
}

export class StartupQueuedInputResumeRunner {
  private readonly timers = new Set<unknown>();
  private cancelled = false;

  constructor(private readonly deps: StartupQueuedInputResumeDeps) {}

  cancel(): void {
    this.cancelled = true;
    for (const handle of this.timers) {
      this.deps.clearTimer(handle);
    }
    this.timers.clear();
  }

  async run(): Promise<StartupQueuedInputResumeSummary> {
    if (this.cancelled || !this.deps.isCurrent()) {
      return { scheduledCount: 0 };
    }
    const candidates = await this.deps.listCandidateSessionIds();
    if (this.cancelled || !this.deps.isCurrent() || candidates.length === 0) {
      return { scheduledCount: 0 };
    }

    const eligible: string[] = [];
    for (const sessionId of candidates) {
      if (this.cancelled || !this.deps.isCurrent()) return { scheduledCount: 0 };
      const okBeforeRestore = await this.deps.isEligible(sessionId).catch(() => false);
      if (!okBeforeRestore) continue;
      try {
        await this.deps.ensureQueueRestored(sessionId);
      } catch (error) {
        this.deps.log('startup queued input restore deferred', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (this.cancelled || !this.deps.isCurrent()) return { scheduledCount: 0 };
      const okAfterRestore = await this.deps.isEligible(sessionId).catch(() => false);
      if (okAfterRestore) eligible.push(sessionId);
    }

    if (this.cancelled || !this.deps.isCurrent() || eligible.length === 0) {
      return { scheduledCount: 0 };
    }

    eligible.forEach((sessionId, index) => {
      const delayMs = Math.min(
        index * STARTUP_QUEUED_RESUME_STAGGER_STEP_MS,
        STARTUP_QUEUED_RESUME_STAGGER_MAX_MS,
      );
      if (delayMs === 0) {
        void this.dispatchResume(sessionId);
        return;
      }
      const handle = this.deps.setTimer(() => {
        this.timers.delete(handle);
        void this.dispatchResume(sessionId);
      }, delayMs);
      this.timers.add(handle);
    });

    this.deps.log('startup queued input auto-resume scheduled', {
      count: eligible.length,
    });
    return { scheduledCount: eligible.length };
  }

  private async dispatchResume(sessionId: string): Promise<void> {
    if (this.cancelled || !this.deps.isCurrent()) return;
    try {
      const ok = await this.deps.isEligible(sessionId);
      if (!ok || this.cancelled || !this.deps.isCurrent()) return;
      this.deps.resumeSessionQueue(sessionId);
    } catch (error) {
      this.deps.log('startup queued input auto-resume dispatch failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
