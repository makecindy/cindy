import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmIslandArchive } from '../archiveConfirmation.js';

const h = vi.hoisted(() => ({
  preview: vi.fn(),
  list: vi.fn(),
  invoke: vi.fn(),
  confirm: vi.fn(),
  workers: vi.fn(),
  selfDeviceId: vi.fn(() => 'laptop' as string | null),
}));
vi.mock('electron', () => ({ dialog: { showMessageBox: h.confirm } }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) =>
  key.endsWith('scheduleName') ? '「{{name}}」' : key.includes('scheduleWarning') ? 'scheduleWarning {{names}}' : key,
}));
vi.mock('../../worktree/WorktreeManager.js', () => ({ getRemovalPreview: h.preview }));
vi.mock('../../scheduler-host/index.desktop.js', () => ({ getScheduleStorageIfInitialized: () => ({ list: h.list }) }));
vi.mock('../../device-link/index.js', () => ({ remoteInvoke: h.invoke, getSelfDeviceId: h.selfDeviceId }));
vi.mock('../../localDb/orcaTeamStore.js', () => ({ listWorkersByLead: h.workers }));

describe('island archive confirmation (unit)', () => {
  beforeEach(() => {
    h.preview.mockReset().mockResolvedValue({ hasWorktree: false, dirty: false });
    h.list.mockReset().mockResolvedValue([]);
    h.invoke.mockReset();
    h.confirm.mockReset().mockResolvedValue({ response: 1 });
    h.workers.mockReset().mockResolvedValue([]);
    h.selfDeviceId.mockReset().mockReturnValue('laptop');
  });
  afterEach(() => vi.useRealTimers());

  it('archives a clean ordinary task without prompting when only paused automations exist', async () => {
    h.list.mockResolvedValue([
      { targetSessionId: 's1', status: 'paused', name: 'paused' },
    ]);
    expect(await confirmIslandArchive('s1', null)).toBe(true);
    expect(h.preview).toHaveBeenCalledWith('s1');
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('shows dirty worktree and bound automation warnings before accepting', async () => {
    h.preview.mockResolvedValue({ hasWorktree: true, dirty: true });
    h.list.mockResolvedValue([{ targetSessionId: 's1', status: 'active', name: 'Nightly' }]);
    h.confirm.mockResolvedValue({ response: 0 });
    expect(await confirmIslandArchive('s1', null)).toBe(true);
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('dirtyWorktreeWarning'), defaultId: 1, cancelId: 1,
    }));
    expect(h.confirm.mock.calls[0][0].detail).toContain('Nightly');
  });

  it('treats an unknown worktree as requiring confirmation and preserves cancellation', async () => {
    h.preview.mockRejectedValue(new Error('unavailable'));
    expect(await confirmIslandArchive('s1', null)).toBe(false);
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(h.confirm.mock.calls[0][0].detail).toContain('unknownWorktreeWarning');
    expect(h.confirm.mock.calls[0][0].detail).not.toContain('dirtyWorktreeWarning');
  });

  it('archives cleanly for orphan REBASE_HEAD and uses honest warnings for git-operation and check-failed', async () => {
    h.preview.mockResolvedValueOnce({ hasWorktree: true, dirty: false, state: 'clean', orphanRebaseHead: true });
    expect(await confirmIslandArchive('s1', null)).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();

    for (const [state, expectedKey] of [
      ['git-operation', 'gitOperationWorktreeWarning'],
      ['check-failed', 'unknownWorktreeWarning'],
    ] as const) {
      h.confirm.mockClear();
      h.preview.mockResolvedValueOnce({ hasWorktree: true, dirty: true, state });
      expect(await confirmIslandArchive('s1', null)).toBe(false);
      expect(h.confirm).toHaveBeenCalledOnce();
      expect(h.confirm.mock.calls[0][0].detail).toContain(expectedKey);
      expect(h.confirm.mock.calls[0][0].detail).not.toContain('dirtyWorktreeWarning');
    }
  });

  it('archives a timed-out worktree check without a prompt because recycling snapshots the work', async () => {
    h.preview.mockResolvedValueOnce({ hasWorktree: true, dirty: true, state: 'timed-out' });
    expect(await confirmIslandArchive('s1', null)).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();

    h.preview.mockResolvedValueOnce({ hasWorktree: true, dirty: true, state: 'timed-out' });
    h.list.mockResolvedValue([{ targetSessionId: 's1', status: 'active', name: 'Nightly' }]);
    h.confirm.mockResolvedValue({ response: 0 });
    expect(await confirmIslandArchive('s1', null)).toBe(true);
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(h.confirm.mock.calls[0][0].detail).toContain('Nightly');
    expect(h.confirm.mock.calls[0][0].detail).not.toMatch(/WorktreeWarning/);
  });

  it('fails closed as unknown for contradictory dirty+clean, missing dirty, or unrecognized state payloads', async () => {
    for (const payload of [
      { hasWorktree: true, dirty: true, state: 'clean' },
      { hasWorktree: true, state: 'clean' },
      { hasWorktree: true, dirty: false, state: 'future-state' },
    ]) {
      h.confirm.mockClear();
      h.preview.mockResolvedValueOnce(payload);
      expect(await confirmIslandArchive('s1', null)).toBe(false);
      expect(h.confirm).toHaveBeenCalledOnce();
      expect(h.confirm.mock.calls[0][0].detail).toContain('unknownWorktreeWarning');
      expect(h.confirm.mock.calls[0][0].detail).not.toContain('dirtyWorktreeWarning');
    }

    h.confirm.mockClear();
    h.preview.mockResolvedValueOnce({ hasWorktree: true, dirty: false });
    expect(await confirmIslandArchive('s1', null)).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('reads preflights from the task owner and presents the confirmation locally', async () => {
    h.invoke.mockImplementation(async (_device, channel) => ({ ok: true,
      result: channel === 'worktree:removal-preview' ? { hasWorktree: false, dirty: false }
        : [{ targetSessionId: 's1', status: 'active', name: 'Remote nightly' }],
    }));
    expect(await confirmIslandArchive('s1', 'studio')).toBe(false);
    expect(h.invoke).toHaveBeenCalledWith('studio', 'worktree:removal-preview', ['s1']);
    expect(h.confirm.mock.calls[0][0].detail).toContain('Remote nightly');
    expect(h.preview).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
  });

  it('bounds a cold schedule read to 1500ms without blocking a clean task', async () => {
    vi.useFakeTimers();
    h.list.mockReturnValue(new Promise(() => {}));
    const pending = confirmIslandArchive('s1', null);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await pending).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('prompts when a local Orca Lead has active automations (including persistent) on a local or remote Worker', async () => {
    h.workers.mockResolvedValue([
      { id: 'w1', sessionId: 'worker-local' },
      { id: 'w2', sessionId: 'proxy-2', executionDevice: { deviceId: 'mac-mini', remoteSessionId: 'worker-remote' } },
    ]);
    h.list.mockResolvedValue([
      { id: 'sch-1', targetSessionId: 'worker-local', status: 'active', persistentSession: true, name: 'Persistent Local Follow' },
    ]);
    h.invoke.mockResolvedValue({
      ok: true,
      result: [{ id: 'sch-2', targetSessionId: 'worker-remote', status: 'active', name: 'Remote PR #11923' }],
    });
    expect(await confirmIslandArchive('lead-1', null)).toBe(false);
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(h.confirm.mock.calls[0][0].detail).toContain('Persistent Local Follow');
    expect(h.confirm.mock.calls[0][0].detail).toContain('Remote PR #11923');
  });

  it('prompts when a remote Orca Lead has active automations on its remote or local-execution Workers', async () => {
    h.list.mockResolvedValue([
      { id: 'sch-local', targetSessionId: 'worker-on-laptop', status: 'active', persistentSession: true, name: 'Laptop Persistent Watch' },
    ]);
    h.invoke.mockImplementation(async (device: string, channel: string) => {
      if (channel === 'worktree:removal-preview') return { ok: true, result: { hasWorktree: false, dirty: false } };
      if (device === 'studio' && channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return {
          ok: true,
          result: [
            { id: 'w1', sessionId: 'worker-on-studio', role: 'developer', status: 'idle' },
            {
              id: 'w2',
              sessionId: 'proxy-laptop',
              role: 'reviewer',
              status: 'idle',
              executionDevice: { deviceId: 'laptop', remoteSessionId: 'worker-on-laptop' },
            },
          ],
        };
      }
      if (device === 'studio' && channel === 'maker:schedule:list') {
        return {
          ok: true,
          result: [{ id: 'sch-studio', targetSessionId: 'worker-on-studio', status: 'active', name: 'Studio Worker PR' }],
        };
      }
      return { ok: true, result: [] };
    });

    expect(await confirmIslandArchive('remote-lead', 'studio')).toBe(false);
    expect(h.confirm).toHaveBeenCalledOnce();
    expect(h.confirm.mock.calls[0][0].detail).toContain('Studio Worker PR');
    expect(h.confirm.mock.calls[0][0].detail).toContain('Laptop Persistent Watch');
  });
});
