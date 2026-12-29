// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';

import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { makerApiForSticky, orcaWorkflowsFor, orcaWorkflowsForDevice, prewarmSessionFor } from '@/lib/makerTransport';
import { learnApiFor, subscribeLearnEvents } from '@/features/learn/learnTransport';
import { listActiveRunsForSession } from '@/features/learn/useLearnRun';
import { readSessionProviderGroup } from '@/features/provider-group/sessionProviderGroup';
import { prefetchSessionRebalance } from '@/features/provider-group/sessionRebalancePrompt';
import { gitReviewApiFor, turnChangeReadApiFor } from '@/lib/gitReviewTransport';
import { readRemoteLeadWorkersOnce } from '@/features/scheduler/lib/archiveScheduleWarning';

const sharedTask = sharedTaskHostPeer('shared-task', 'host-device');
const ordinary = 'ordinary-remote-device';

function stubElectron() {
  const invoke = vi.fn().mockResolvedValue(null);
  const onRemotePush = vi.fn(() => () => {});
  const local = {
    prewarmSession: vi.fn().mockResolvedValue(undefined),
    predictNextPrompt: vi.fn().mockResolvedValue({ prompt: 'local' }),
    listRuns: vi.fn().mockResolvedValue({ ready: true, runs: [] }),
    onEvent: vi.fn(() => () => {}),
    providerGroupCommand: vi.fn().mockResolvedValue(null),
    listTurnChangeSets: vi.fn().mockResolvedValue([]),
    getTurnChangeSets: vi.fn().mockResolvedValue([]),
  };
  Object.assign(window, { electronAPI: {
    deviceLink: { invoke, onRemotePush },
    maker: {
      prewarmSession: local.prewarmSession,
      predictNextPrompt: local.predictNextPrompt,
      listTurnChangeSets: local.listTurnChangeSets,
      getTurnChangeSets: local.getTurnChangeSets,
    },
    learn: { listRuns: local.listRuns, onEvent: local.onEvent },
    providerGroup: { command: local.providerGroupCommand },
    gitReview: {},
  } });
  return { invoke, onRemotePush, local };
}

function localCalls(local: ReturnType<typeof stubElectron>['local']): number {
  return Object.values(local).reduce((count, spy) => count + spy.mock.calls.length, 0);
}

function registerSession(deviceId: string, sessionId: string): void {
  remoteProjectsStore.setDeviceSessions(deviceId, 'Host', [{ id: sessionId } as unknown as Session]);
}

describe('shared-task guest reads stay off the host for channels the host never grants', () => {
  beforeEach(() => {
    __resetStickySessionOriginForTest();
    registerSession(sharedTask, 'shared-session');
    registerSession(ordinary, 'ordinary-session');
  });

  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('skips session prewarm and prompt prediction without falling back to this computer', async () => {
    const { invoke, local } = stubElectron();

    await expect(prewarmSessionFor('shared-session', { model: 'm' })).resolves.toBeUndefined();
    await expect(makerApiForSticky('shared-session').predictNextPrompt({
      sessionId: 'shared-session', agentKind: 'codex', messages: [], turnGen: 1, completionRevision: 1,
    })).resolves.toEqual({ prompt: null });

    expect(invoke).not.toHaveBeenCalled();
    expect(localCalls(local)).toBe(0);

    await prewarmSessionFor('ordinary-session', { model: 'm' });
    await makerApiForSticky('ordinary-session').predictNextPrompt({
      sessionId: 'ordinary-session', agentKind: 'codex', messages: [], turnGen: 1, completionRevision: 1,
    });
    expect(invoke.mock.calls.map((call) => call[1])).toEqual(['maker:session:prewarm', 'maker:predict-prompt']);
  });

  it('reports no Learn runs and listens to no Learn events for a shared task', async () => {
    const { invoke, onRemotePush, local } = stubElectron();

    await expect(learnApiFor('shared-session').listRuns()).resolves.toEqual({ ready: true, runs: [] });
    await expect(listActiveRunsForSession('shared-session')).resolves.toEqual({ ready: true, runs: [] });
    const off = subscribeLearnEvents('shared-session', () => {});
    off();

    expect(invoke).not.toHaveBeenCalled();
    expect(onRemotePush).not.toHaveBeenCalled();
    expect(localCalls(local)).toBe(0);

    await learnApiFor('ordinary-session').listRuns();
    expect(invoke).toHaveBeenCalledWith(ordinary, 'learn:list-runs', []);
  });

  it('reads no provider group or rebalance suggestion from a shared-task host', async () => {
    const { invoke, local } = stubElectron();

    await expect(readSessionProviderGroup('shared-session', sharedTask)).resolves.toBeNull();
    await prefetchSessionRebalance('shared-session', sharedTask);

    expect(invoke).not.toHaveBeenCalled();
    expect(localCalls(local)).toBe(0);

    await readSessionProviderGroup('ordinary-session', ordinary);
    await prefetchSessionRebalance('ordinary-session', ordinary);
    expect(invoke.mock.calls.map((call) => call[1])).toEqual(['provider-group:remote', 'provider-group:remote']);
  });

  it('shows no turn change sets for a shared task but keeps the host-granted review reads', async () => {
    const { invoke, local } = stubElectron();
    invoke.mockResolvedValue({ ok: true, result: null });

    const turns = turnChangeReadApiFor(sharedTask);
    await expect(turns.listTurnChangeSets('shared-session')).resolves.toEqual([]);
    await expect(turns.getTurnChangeSets('shared-session', ['set-1'])).resolves.toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    expect(localCalls(local)).toBe(0);

    const review = gitReviewApiFor(sharedTask);
    await review.get({ sessionId: 'shared-session' });
    await review.fileDiff({ sessionId: 'shared-session', source: 'staged', path: 'a.ts' });
    expect(invoke.mock.calls).toEqual([
      [sharedTask, 'git-review:remote-op', [{ op: 'get', payload: { sessionId: 'shared-session' } }]],
      [sharedTask, 'git-review:remote-op', [{
        op: 'file-diff', payload: { sessionId: 'shared-session', source: 'staged', path: 'a.ts' },
      }]],
    ]);
  });

  it('keeps archive checks unconfirmed for a shared-task lead without asking the host', async () => {
    const { invoke } = stubElectron();
    invoke.mockResolvedValue([]);

    await expect(readRemoteLeadWorkersOnce(sharedTask, 'shared-session', 'self'))
      .resolves.toEqual({ workers: [], ok: false });
    expect(invoke).not.toHaveBeenCalled();

    await readRemoteLeadWorkersOnce(ordinary, 'ordinary-session', 'self');
    expect(invoke).toHaveBeenCalledWith(ordinary, 'local-db:orca-workflows:list-workers-by-lead', ['ordinary-session']);
  });

  it('skips collaboration settings reads for shared-task peers without invoking the host or local IPC', async () => {
    const { invoke } = stubElectron();
    const localGetCollaborationSettings = vi.fn().mockResolvedValue({ workerHardLimit: 8 });
    Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
      localDb: { orcaWorkflows: { getCollaborationSettings: localGetCollaborationSettings } },
    });

    await expect(orcaWorkflowsFor('shared-session').getCollaborationSettings()).resolves.toBeNull();
    await expect(orcaWorkflowsForDevice(sharedTask).getCollaborationSettings()).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(localGetCollaborationSettings).not.toHaveBeenCalled();

    await orcaWorkflowsFor('ordinary-session').getCollaborationSettings();
    expect(invoke).toHaveBeenCalledWith(ordinary, 'maker:collaboration-settings:get', []);
  });
});
