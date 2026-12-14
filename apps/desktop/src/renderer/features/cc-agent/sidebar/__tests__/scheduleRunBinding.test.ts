import { describe, expect, it, vi } from 'vitest';
import { createScheduleRunBinding, startSidebarScheduleRun } from '../scheduleRunBinding';

describe('sidebar schedule run binding', () => {
  it('ignores a timed run of the same schedule even if its session appears before the manual receipt', () => {
    const openSession = vi.fn();
    const binding = createScheduleRunBinding('schedule-1', openSession, vi.fn());
    binding.onEvent({ type: 'fired', scheduleId: 'schedule-1', runId: 'manual-run' });
    binding.onEvent({ type: 'fired', scheduleId: 'schedule-1', runId: 'timed-run' });
    binding.onEvent({ type: 'session-bound', scheduleId: 'schedule-1', runId: 'timed-run', sessionId: 'timed-session' });
    expect(openSession).not.toHaveBeenCalled();

    expect(binding.accept('manual-run')).toBe('waiting-for-session');
    binding.onEvent({ type: 'session-bound', scheduleId: 'schedule-1', runId: 'manual-run', sessionId: 'manual-session' });
    expect(openSession).toHaveBeenCalledExactlyOnceWith('manual-session');
  });

  it('retains the matching binding until its receipt arrives', () => {
    const openSession = vi.fn();
    const binding = createScheduleRunBinding('schedule-1', openSession, vi.fn());
    binding.onEvent({ type: 'session-bound', scheduleId: 'schedule-1', runId: 'manual-run', sessionId: 'manual-session' });
    binding.onEvent({ type: 'session-bound', scheduleId: 'schedule-2', runId: 'manual-run', sessionId: 'other-session' });
    expect(openSession).not.toHaveBeenCalled();

    binding.accept('manual-run');
    expect(openSession).toHaveBeenCalledExactlyOnceWith('manual-session');
  });

  it('preserves in-window navigation before the slow legacy completion receipt', () => {
    const openSession = vi.fn();
    const onLegacyFired = vi.fn();
    const binding = createScheduleRunBinding('schedule-1', openSession, onLegacyFired);
    binding.enableLegacyEvents();
    binding.onEvent({ type: 'fired', scheduleId: 'schedule-1', runId: 'legacy-run' });
    binding.onEvent({ type: 'session-bound', scheduleId: 'schedule-1', runId: 'legacy-run', sessionId: 'legacy-session' });
    expect(onLegacyFired).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledExactlyOnceWith('legacy-session');
  });

  it('ends legacy navigation on completion even when no session was bound', () => {
    const openSession = vi.fn();
    const binding = createScheduleRunBinding('schedule-1', openSession, vi.fn());
    binding.enableLegacyEvents();
    binding.onEvent({ type: 'fired', scheduleId: 'schedule-1', runId: 'legacy-run' });
    expect(binding.accept('legacy-run')).toBe('finished');
    expect(openSession).not.toHaveBeenCalled();
  });

  it('uses the legacy write only when the Host reports the new entry is unsupported', async () => {
    const runNow = vi.fn().mockResolvedValue({ runId: 'legacy-run' });
    const unsupported = new Error("Error invoking remote method 'maker:schedule:run-now:v2': Error: [UNSUPPORTED_CAPABILITY] Capability maker:schedule:run-now:v2 is not supported in host client mode");
    await expect(startSidebarScheduleRun(() => Promise.reject(unsupported), runNow))
      .resolves.toEqual({ runId: 'legacy-run' });
    expect(runNow).toHaveBeenCalledTimes(1);
  });

  it('does not replay an accepted or unconfirmed write', async () => {
    const runNow = vi.fn();
    const unknown = new Error('[RESULT_UNKNOWN] The Host accepted the operation but the answer could not be verified');
    const dispatchError = new Error('[UNSUPPORTED_CAPABILITY] This configuration cannot dispatch the selected provider');
    await expect(startSidebarScheduleRun(() => Promise.reject(unknown), runNow)).rejects.toBe(unknown);
    await expect(startSidebarScheduleRun(() => Promise.reject(dispatchError), runNow)).rejects.toBe(dispatchError);
    expect(runNow).not.toHaveBeenCalled();
  });
});
