import { afterEach, describe, expect, it, vi } from 'vitest';
import { isImLaneBusyForIdleRelease, registerImLaneIdleReleaseProbe } from '../idleReleaseInputGates';

describe('IM lane idle release probes', () => {
  const disposers: Array<() => void> = [];
  const register = (probe: (sessionId: string) => boolean) => {
    const dispose = registerImLaneIdleReleaseProbe(probe);
    disposers.push(dispose);
    return dispose;
  };
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
  });

  it('reports not busy when no probe is registered', () => {
    expect(isImLaneBusyForIdleRelease('task')).toBe(false);
  });
  it('reports busy when a probe returns true and passes the session id', () => {
    const probe = vi.fn(() => true);
    register(probe);
    expect(isImLaneBusyForIdleRelease('task')).toBe(true);
    expect(probe).toHaveBeenCalledWith('task');
  });
  it('reports not busy when every probe returns false', () => {
    register(() => false);
    register(() => false);
    expect(isImLaneBusyForIdleRelease('task')).toBe(false);
  });
  it('reports busy when any one probe is busy', () => {
    register(() => false);
    register(sessionId => sessionId === 'task');
    expect(isImLaneBusyForIdleRelease('task')).toBe(true);
    expect(isImLaneBusyForIdleRelease('other')).toBe(false);
  });
  it('fails closed when a probe throws', () => {
    register(() => { throw new Error('probe failed'); });
    expect(isImLaneBusyForIdleRelease('task')).toBe(true);
  });
  it('stops consulting a probe after it is unregistered', () => {
    const probe = vi.fn(() => true);
    const dispose = register(probe);
    expect(isImLaneBusyForIdleRelease('task')).toBe(true);
    dispose();
    probe.mockClear();
    expect(isImLaneBusyForIdleRelease('task')).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });
});
