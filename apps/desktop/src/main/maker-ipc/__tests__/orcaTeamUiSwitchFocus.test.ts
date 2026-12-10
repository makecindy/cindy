import { describe, expect, it, vi } from 'vitest';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import type { OrcaWorkerRecord } from '../../localDb/orcaTeamStore.js';
import { MAKER_INVOKE } from '../channels.js';
import { registerOrcaTeamUiHandlers } from '../orcaTeamUiHandlers.js';
import { createOrcaWorkerResumeScheduler } from '../orcaWorkerResumeScheduler.js';
import { IpcHarness } from './helpers/ipcHarness.js';

function makeIdleWorker(): OrcaWorkerRecord {
  return {
    id: 'worker-1',
    teamId: 'team-1',
    leadSessionId: 'lead-1',
    sessionId: 'worker-session-1',
    role: 'developer',
    label: 'builder',
    worktreeBranch: null,
    status: 'idle',
    focused: false,
    idleSince: '2026-12-10T00:00:00.000Z',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    session: {
      id: 'worker-session-1',
      title: 'builder',
      agentKind: 'codex',
      workingDir: '/workspace/demo',
      model: 'gpt-5',
      effort: 'medium',
      permissionMode: 'auto',
      fastMode: false,
    },
  };
}

describe('embedded maker:worker:switch-focus member authority on idle worker resume', () => {
  it('passes member access to resumeFocusedWorker and refuses resume once authority is revoked', async () => {
    const harness = new IpcHarness();
    const worker = makeIdleWorker();
    const setWorkerFocus = vi.fn(async () => {});
    const broadcastWorkerChanged = vi.fn();
    let authorized = true;
    const assertOrcaMemberAccess = vi.fn(() => {
      if (!authorized) throw new Error('[PERMISSION_DENIED] Member authority changed');
    });
    const resumeRuns: Array<{ sessionId: string }> = [];
    const resumeErrors: unknown[] = [];
    let releaseLock = Promise.withResolvers<void>();
    let lockEntered = Promise.withResolvers<void>();
    const scheduler = createOrcaWorkerResumeScheduler<OrcaWorkerRecord>({
      resume: async (target, _cancelled, assertCurrent, assertStartup) => {
        await assertCurrent?.();
        assertStartup?.();
        resumeRuns.push({ sessionId: target.sessionId });
        return true;
      },
      withSessionLock: async (_sessionId, task) => {
        lockEntered.resolve();
        await releaseLock.promise;
        return task();
      },
    });
    registerOrcaTeamUiHandlers(harness, {
      listWorkersByLead: async () => [worker],
      setWorkerFocus,
      resumeFocusedWorker: (target: OrcaWorkerRecord, assertAccess?: () => void) => {
        scheduler.requestInBackground(
          target,
          err => { resumeErrors.push(err); },
          {
            ...(assertAccess ? { assertStartup: assertAccess } : {}),
            assertCurrent: async () => { assertAccess?.(); },
          },
        );
      },
      broadcastWorkerChanged,
    } as unknown as Parameters<typeof registerOrcaTeamUiHandlers>[1]);

    await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'phone', channel: MAKER_INVOKE.WORKER_SWITCH_FOCUS, assertOrcaMemberAccess },
      () => harness.invoke(MAKER_INVOKE.WORKER_SWITCH_FOCUS, {
        leadSessionId: 'lead-1',
        workerIdOrLabel: 'worker-1',
      }),
    );
    await lockEntered.promise;
    authorized = false;
    releaseLock.resolve();
    await vi.waitFor(() => expect(resumeErrors).toHaveLength(1));
    expect(String(resumeErrors[0])).toContain('PERMISSION_DENIED');
    expect(resumeRuns).toEqual([]);

    authorized = true;
    releaseLock = Promise.withResolvers<void>();
    lockEntered = Promise.withResolvers<void>();
    await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'phone', channel: MAKER_INVOKE.WORKER_SWITCH_FOCUS, assertOrcaMemberAccess },
      () => harness.invoke(MAKER_INVOKE.WORKER_SWITCH_FOCUS, {
        leadSessionId: 'lead-1',
        workerIdOrLabel: 'worker-1',
      }),
    );
    await lockEntered.promise;
    releaseLock.resolve();
    await vi.waitFor(() => expect(resumeRuns).toEqual([{ sessionId: 'worker-session-1' }]));
  });

  it('does not invoke resumeFocusedWorker when authority fails right after focus write', async () => {
    const harness = new IpcHarness();
    const worker = makeIdleWorker();
    const resumeFocusedWorker = vi.fn();
    let authorized = true;
    const assertOrcaMemberAccess = vi.fn(() => {
      if (!authorized) throw new Error('[PERMISSION_DENIED] Member authority changed');
    });
    registerOrcaTeamUiHandlers(harness, {
      listWorkersByLead: async () => [worker],
      setWorkerFocus: async (_teamId: string, _workerId: string, _leadId?: string, check?: () => void) => {
        check?.();
        authorized = false;
      },
      resumeFocusedWorker,
      broadcastWorkerChanged: vi.fn(),
    } as unknown as Parameters<typeof registerOrcaTeamUiHandlers>[1]);

    await expect(
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'phone', channel: MAKER_INVOKE.WORKER_SWITCH_FOCUS, assertOrcaMemberAccess },
        () => harness.invoke(MAKER_INVOKE.WORKER_SWITCH_FOCUS, {
          leadSessionId: 'lead-1',
          workerIdOrLabel: 'worker-1',
        }),
      ),
    ).rejects.toThrow('PERMISSION_DENIED');
    expect(resumeFocusedWorker).not.toHaveBeenCalled();
  });
});
