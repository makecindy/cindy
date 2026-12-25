export const SILENT_STOP_RESUME_BUDGET = 2;
export const SILENT_STOP_SESSION_BREAKER_LIMIT = 6;
export const SILENT_STOP_RESUME_MIN_INTERVAL_MS = 5_000;
export const SILENT_STOP_RESUME_PROMPT = '继续';
export const SILENT_STOP_DECISION_DELAY_MS = 1_500;

export type SilentStopDecision =
  | { action: 'resume' }
  | { action: 'exhausted'; cause: 'budget' | 'rate-limit' | 'session-breaker' }
  | { action: 'skip'; why: 'disabled' | 'superseded' | 'pending' };

interface GuardLogger {
  debug: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

interface SessionGuardState {
  budgetLeft: number;
  resumeCount: number;
  lastResumeAt: number;
  lastTurnStartAt: number;
  lastUserSendAt: number;
  pendingResume: boolean;
  breakerWarned: boolean;
}

export interface SilentStopAutoResumeGuardDeps {
  isEnabled: () => boolean;
  log: GuardLogger;
  now?: () => number;
}

export class SilentStopAutoResumeGuard {
  private readonly sessions = new Map<string, SessionGuardState>();

  constructor(private readonly deps: SilentStopAutoResumeGuardDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private state(sessionId: string): SessionGuardState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        budgetLeft: 0,
        resumeCount: 0,
        lastResumeAt: 0,
        lastTurnStartAt: 0,
        lastUserSendAt: 0,
        pendingResume: false,
        breakerWarned: false,
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  noteUserSend(sessionId: string): void {
    const s = this.state(sessionId);
    s.budgetLeft = SILENT_STOP_RESUME_BUDGET;
    s.lastUserSendAt = this.now();
  }

  noteTurnStarted(sessionId: string): void {
    const s = this.state(sessionId);
    s.lastTurnStartAt = this.now();
    s.pendingResume = false;
  }

  noteResumeSendFailed(sessionId: string): void {
    this.state(sessionId).pendingResume = false;
  }

  noteSessionReset(sessionId: string): void {
    const s = this.state(sessionId);
    s.pendingResume = false;
    s.lastUserSendAt = this.now();
  }

  isBreakerWarned(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.breakerWarned === true;
  }

  noteProgress(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (s.resumeCount === 0 && !s.breakerWarned) return;
    s.resumeCount = 0;
    s.breakerWarned = false;
  }

  onSilentStop(sessionId: string, doneAt: number, sleepInterrupted = false): SilentStopDecision {
    const s = this.state(sessionId);
    const now = this.now();
    if (!this.deps.isEnabled()) {
      this.deps.log.debug('silent-stop auto-resume disabled by kill switch', { sessionId });
      return { action: 'skip', why: 'disabled' };
    }
    if (s.pendingResume) {
      this.deps.log.debug('silent-stop duplicate done while resume pending', { sessionId });
      return { action: 'skip', why: 'pending' };
    }
    if (s.lastUserSendAt > doneAt || s.lastTurnStartAt > doneAt) {
      this.deps.log.debug('silent-stop resume superseded by newer activity', {
        sessionId,
        doneAt,
        lastUserSendAt: s.lastUserSendAt,
        lastTurnStartAt: s.lastTurnStartAt,
      });
      return { action: 'skip', why: 'superseded' };
    }
    if (sleepInterrupted) {
      s.pendingResume = true;
      return { action: 'resume' };
    }
    if (s.resumeCount >= SILENT_STOP_SESSION_BREAKER_LIMIT) {
      if (!s.breakerWarned) {
        s.breakerWarned = true;
        this.deps.log.warn('silent-stop session breaker tripped — auto-resume disabled for this session', {
          sessionId,
          resumeCount: s.resumeCount,
        });
      }
      return { action: 'exhausted', cause: 'session-breaker' };
    }
    if (s.lastResumeAt > 0 && now - s.lastResumeAt < SILENT_STOP_RESUME_MIN_INTERVAL_MS) {
      this.deps.log.warn('silent-stop resume burst-guarded (too soon after previous resume)', {
        sessionId,
        sinceLastResumeMs: now - s.lastResumeAt,
      });
      return { action: 'exhausted', cause: 'rate-limit' };
    }
    if (s.budgetLeft <= 0) {
      this.deps.log.debug('silent-stop resume budget exhausted — waiting for user', {
        sessionId,
        resumeCount: s.resumeCount,
      });
      return { action: 'exhausted', cause: 'budget' };
    }
    s.budgetLeft -= 1;
    s.resumeCount += 1;
    s.lastResumeAt = now;
    s.pendingResume = true;
    this.deps.log.debug('silent-stop auto-resume granted', {
      sessionId,
      budgetLeft: s.budgetLeft,
      resumeCount: s.resumeCount,
    });
    return { action: 'resume' };
  }
}
