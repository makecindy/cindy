import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readScheduledSessionRuntimeProfile,
  setScheduledSessionRuntimeProfileReader,
} from '../scheduledSessionRuntimeProfile';

describe('scheduledSessionRuntimeProfile', () => {
  afterEach(() => {
    setScheduledSessionRuntimeProfileReader(null);
  });

  it('reports a missing reader instead of returning an empty profile', () => {
    expect(() => readScheduledSessionRuntimeProfile('session-1'))
      .toThrow('SCHEDULED_SESSION_RUNTIME_PROFILE_READER_UNAVAILABLE');
  });

  it('delegates reads after the desktop reader is installed', async () => {
    const reader = vi.fn(async () => ({ effective: { agentKind: 'codex' } }));
    setScheduledSessionRuntimeProfileReader(reader as never);
    await expect(readScheduledSessionRuntimeProfile('session-1')).resolves.toEqual({
      effective: { agentKind: 'codex' },
    });
    expect(reader).toHaveBeenCalledWith('session-1');
  });
});
