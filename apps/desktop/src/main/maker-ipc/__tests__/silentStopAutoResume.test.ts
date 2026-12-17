import { describe, expect, it, vi } from 'vitest';

import {
  SILENT_STOP_RESUME_BUDGET,
  SILENT_STOP_RESUME_MIN_INTERVAL_MS,
  SILENT_STOP_SESSION_BREAKER_LIMIT,
  SilentStopAutoResumeGuard,
} from '../silentStopAutoResume.js';

function createGuard(opts?: { enabled?: boolean }) {
  let nowMs = 1_000_000;
  const guard = new SilentStopAutoResumeGuard({
    isEnabled: () => opts?.enabled ?? true,
    log: { debug: vi.fn(), warn: vi.fn() },
    now: () => nowMs,
  });
  const tick = (ms: number) => {
    nowMs += ms;
  };
  const now = () => nowMs;
  return { guard, tick, now };
}

const SID = 'session-1';
function runSilentStopTurn(g: ReturnType<typeof createGuard>): number {
  g.guard.noteTurnStarted(SID);
  g.tick(60_000);
  return g.now();
}

describe('SilentStopAutoResumeGuard', () => {
  it('grants at most BUDGET resumes per real user send, then exhausts (连续第 3 次中断等人)', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);

    for (let i = 0; i < SILENT_STOP_RESUME_BUDGET; i++) {
      const doneAt = runSilentStopTurn(g);
      expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'resume' });
    }
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'exhausted', cause: 'budget' });
  });

  it('grants one sleep-interrupted continuation without recharging or consuming the normal budget', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    for (let i = 0; i < SILENT_STOP_RESUME_BUDGET; i++) {
      expect(g.guard.onSilentStop(SID, runSilentStopTurn(g)).action).toBe('resume');
    }
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt, true)).toEqual({ action: 'resume' });
    expect(g.guard.onSilentStop(SID, doneAt, true)).toEqual({ action: 'skip', why: 'pending' });
    expect(g.guard.onSilentStop(SID, runSilentStopTurn(g))).toEqual({ action: 'exhausted', cause: 'budget' });
  });

  it('auto-resume does NOT recharge the budget (the anti-loop hard guarantee)', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    let doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    for (let i = 0; i < 5; i++) {
      doneAt = runSilentStopTurn(g);
      expect(g.guard.onSilentStop(SID, doneAt).action).toBe('exhausted');
    }
  });

  it('a new real user send recharges the budget', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    let doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('exhausted');

    g.guard.noteUserSend(SID);
    doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
  });

  it('session breaker trips after SESSION_BREAKER_LIMIT total resumes', () => {
    const g = createGuard();
    let resumes = 0;
    while (resumes < SILENT_STOP_SESSION_BREAKER_LIMIT) {
      g.guard.noteUserSend(SID);
      for (let i = 0; i < SILENT_STOP_RESUME_BUDGET && resumes < SILENT_STOP_SESSION_BREAKER_LIMIT; i++) {
        const doneAt = runSilentStopTurn(g);
        expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
        resumes += 1;
      }
    }
    g.guard.noteUserSend(SID);
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'exhausted', cause: 'session-breaker' });
  });

  it('kill switch short-circuits everything', () => {
    const g = createGuard({ enabled: false });
    g.guard.noteUserSend(SID);
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'skip', why: 'disabled' });
  });

  it('duplicate done while a resume is pending is ignored (no double 「继续」)', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'skip', why: 'pending' });
    const doneAt2 = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt2).action).toBe('resume');
  });

  it('resume send failure clears pending without refunding budget', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    g.guard.noteResumeSendFailed(SID);
    const doneAt2 = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt2).action).toBe('resume');
    const doneAt3 = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt3).action).toBe('exhausted');
  });

  it('is superseded when the user already sent after the done (never cut in line)', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    const doneAt = runSilentStopTurn(g);
    g.tick(1_000);
    g.guard.noteUserSend(SID);
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'skip', why: 'superseded' });
  });

  it('is superseded when a newer turn already started after the done', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    const doneAt = runSilentStopTurn(g);
    g.tick(1_000);
    g.guard.noteTurnStarted(SID);
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'skip', why: 'superseded' });
  });

  it('burst-guards resumes that come impossibly fast after the previous one', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    let doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    g.guard.noteTurnStarted(SID);
    g.tick(SILENT_STOP_RESUME_MIN_INTERVAL_MS - 1);
    doneAt = g.now();
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'exhausted', cause: 'rate-limit' });
  });

  it('tracks sessions independently', () => {
    const g = createGuard();
    g.guard.noteUserSend('a');
    g.guard.noteTurnStarted('a');
    g.tick(60_000);
    expect(g.guard.onSilentStop('a', g.now()).action).toBe('resume');
    g.guard.noteTurnStarted('b');
    g.tick(60_000);
    expect(g.guard.onSilentStop('b', g.now()).action).toBe('exhausted');
  });

  it('noteSessionReset cancels a pending resume (/clear during 1.5s window)', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
    g.tick(500);
    g.guard.noteSessionReset(SID);
    expect(g.guard.onSilentStop(SID, doneAt)).toEqual({ action: 'skip', why: 'superseded' });
  });

  it('noteProgress resets the session breaker after a productive turn', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    while (true) {
      const doneAt = runSilentStopTurn(g);
      const decision = g.guard.onSilentStop(SID, doneAt);
      if (decision.action === 'exhausted') {
        expect(decision).toEqual({ action: 'exhausted', cause: 'session-breaker' });
        break;
      }
      if (decision.action === 'resume') g.guard.noteUserSend(SID);
    }
    g.guard.noteUserSend(SID);
    g.guard.noteTurnStarted(SID);
    g.guard.noteProgress(SID);
    const doneAt = runSilentStopTurn(g);
    expect(g.guard.onSilentStop(SID, doneAt).action).toBe('resume');
  });

  it('a completed reply does not recharge the per-input budget', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    for (let i = 0; i < SILENT_STOP_RESUME_BUDGET; i++) {
      expect(g.guard.onSilentStop(SID, runSilentStopTurn(g)).action).toBe('resume');
    }
    g.guard.noteProgress(SID);
    expect(g.guard.onSilentStop(SID, runSilentStopTurn(g))).toEqual({ action: 'exhausted', cause: 'budget' });
  });

  it('noteProgress also re-arms the banner (breakerWarned cleared)', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    while (true) {
      const doneAt = runSilentStopTurn(g);
      if (g.guard.onSilentStop(SID, doneAt).action === 'exhausted') break;
      g.guard.noteUserSend(SID);
    }
    g.guard.noteTurnStarted(SID);
    g.guard.noteProgress(SID);
    g.guard.noteUserSend(SID);
    while (true) {
      const doneAt = runSilentStopTurn(g);
      if (g.guard.onSilentStop(SID, doneAt).action === 'exhausted') break;
      g.guard.noteUserSend(SID);
    }
    const warns = (g.guard as unknown as { deps: { log: { warn: ReturnType<typeof vi.fn> } } }).deps.log.warn;
    expect(warns).toHaveBeenCalledTimes(2);
  });
});
