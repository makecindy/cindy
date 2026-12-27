import { describe, expect, it, vi } from 'vitest';

import { projectInteractionRequestForRemote } from '../../cindy-brain/ghostSetupInteractionBridge.js';
import { MAKER_PUSH } from '../channels.js';
import { approveSavedTeamBatch, startOrcaTeamWithPermissionGate } from '../orcaStartTeamPermissionGate.js';
import { OrcaWorkerPermissionConfirmBridge } from '../orcaWorkerPermissionConfirmBridge.js';

describe('OrcaWorkerPermissionConfirmBridge', () => {
  it('requires a real permission decision before confirming Full access', async () => {
    const broadcast = vi.fn();
    const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs: 1000 });
    const pending = bridge.request('lead-1', {
      title: '开启 Full access？',
      description: 'Worker 将跳过常规审批。',
    });
    const payload = broadcast.mock.calls[0]?.[1] as {
      request: { requestId: string; kind: string; input: Record<string, unknown> };
    };

    expect(broadcast).toHaveBeenCalledWith(
      MAKER_PUSH.INTERACTION_REQUEST,
      expect.objectContaining({
        sessionId: 'lead-1',
        request: expect.objectContaining({
          kind: 'permission',
          input: { worker_permission_mode: 'bypassPermissions' },
        }),
      }),
    );
    expect(
      bridge.resolve(payload.request.requestId, {
        kind: 'permission',
        behavior: 'allow',
      }),
    ).toBe(true);
    await expect(pending).resolves.toEqual({ confirmed: true });
  });

  it('keeps one pending confirmation per Lead session', async () => {
    const broadcast = vi.fn();
    const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs: 1000 });

    const first = bridge.request('lead-1', { title: 'confirm', description: 'risk' });
    const second = bridge.request('lead-1', { title: 'confirm again', description: 'risk again' });
    const payload = broadcast.mock.calls[0]?.[1] as { request: { requestId: string } };

    expect(second).toBe(first);
    expect(broadcast).toHaveBeenCalledTimes(1);
    bridge.resolve(payload.request.requestId, { kind: 'permission', behavior: 'deny' });
    await expect(first).resolves.toEqual({ confirmed: false, reason: 'cancelled' });
  });

  it('rejects an untrusted local reply without settling the pending confirmation', async () => {
    const broadcast = vi.fn();
    const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs: 1000 });
    const pending = bridge.request('lead-1', { title: 'confirm', description: 'risk' });
    const payload = broadcast.mock.calls[0]?.[1] as { request: { requestId: string } };
    const denied = new Error('[PERMISSION_DENIED] untrusted renderer');

    expect(() =>
      bridge.resolveFromIpc(
        payload.request.requestId,
        { kind: 'permission', behavior: 'allow' },
        {
          isDeviceLink: false,
          assertTrustedSender: () => {
            throw denied;
          },
        },
      ),
    ).toThrow(denied);
    expect(bridge.hasPending(payload.request.requestId)).toBe(true);

    bridge.cleanupForSession('lead-1', 'session_aborted');
    await expect(pending).resolves.toEqual({ confirmed: false, reason: 'session_aborted' });
  });

  it('allows an authenticated device-link reply and keeps the request in remote projection', async () => {
    const broadcast = vi.fn();
    const assertTrustedSender = vi.fn();
    const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs: 1000 });
    const pending = bridge.request('lead-1', { title: 'confirm', description: 'risk' });
    const payload = broadcast.mock.calls[0]?.[1] as {
      request: { requestId: string; metadata: Record<string, unknown> };
    };

    expect(projectInteractionRequestForRemote(payload.request)).toEqual(payload.request);
    expect(
      bridge.resolveFromIpc(
        payload.request.requestId,
        { kind: 'permission', behavior: 'allow' },
        { isDeviceLink: true, assertTrustedSender },
      ),
    ).toBe(true);
    expect(assertTrustedSender).not.toHaveBeenCalled();
    await expect(pending).resolves.toEqual({ confirmed: true });
  });

  it('fails closed on malformed replies and never treats them as approval', async () => {
    const broadcast = vi.fn();
    const warn = vi.fn();
    const bridge = new OrcaWorkerPermissionConfirmBridge({
      broadcast,
      logger: { warn },
      timeoutMs: 1000,
    });
    const pending = bridge.request('lead-1', { title: 'confirm', description: 'risk' });
    const payload = broadcast.mock.calls[0]?.[1] as { request: { requestId: string } };

    expect(bridge.resolve(payload.request.requestId, { behavior: 'allow' })).toBe(true);
    await expect(pending).resolves.toEqual({ confirmed: false, reason: 'cancelled' });
    expect(warn).toHaveBeenCalled();
  });

  it('times out as denied and removes the pending snapshot', async () => {
    vi.useFakeTimers();
    try {
      const broadcast = vi.fn();
      const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs: 50 });
      const pending = bridge.request('lead-1', { title: 'confirm', description: 'risk' });

      await vi.advanceTimersByTimeAsync(50);

      await expect(pending).resolves.toEqual({ confirmed: false, reason: 'timeout' });
      expect(bridge.pendingSnapshots('lead-1')).toEqual([]);
      expect(broadcast).toHaveBeenLastCalledWith(
        MAKER_PUSH.INTERACTION_DISMISSED,
        expect.objectContaining({ resolvedAs: 'deny', reason: 'timeout' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['old', undefined])('dismisses only the captured confirmation when the team changes from %s', async teamId => {
    const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast: vi.fn() });
    const copy = { title: 'confirm', description: 'risk' };
    const old = bridge.request('lead-1', copy, undefined, { batchId: 'first', teamId });
    const replace = bridge.captureCleanupForReplacedTeam('lead-1');
    replace('new');
    await expect(old).resolves.toEqual({ confirmed: false, reason: 'team_ended' });

    const next = bridge.request('lead-1', copy, undefined, { batchId: 'next', teamId: 'new' });
    const [nextCard] = bridge.pendingSnapshots('lead-1');
    replace('newer');
    bridge.cleanupForTeam('old');
    expect(bridge.resolve(nextCard!.request.requestId, { kind: 'permission', behavior: 'allow' })).toBe(true);
    await expect(next).resolves.toEqual({ confirmed: true });
  });

  it.each(['session_closed', 'session_aborted'] as const)(
    'fails closed when the Lead session ends as %s',
    async (reason) => {
      const broadcast = vi.fn();
      const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs: 1000 });
      const pending = bridge.request('lead-1', { title: 'confirm', description: 'risk' });

      bridge.cleanupForSession('lead-1', reason);

      await expect(pending).resolves.toEqual({ confirmed: false, reason });
      expect(bridge.pendingSnapshots('lead-1')).toEqual([]);
    },
  );

  it('does not let a non-batch start_team upgrade reuse a pending saved-team confirmation', async () => {
    const broadcast = vi.fn();
    const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast, timeoutMs: 1000 });
    const startTeam = vi.fn(async () => ({ ok: true as const, teamId: 'team-1', workerPermissionMode: 'bypassPermissions' as const }));

    const batchPending = approveSavedTeamBatch({
      leadSessionId: 'lead-1',
      batchId: 'batch-1',
      teamId: 'team-1',
      tool: 'create_workers',
      approval: { saved_team_id: 'tpl-1', expected_revision: 1, workers: [{ role: 'reviewer', worker_permission_mode: 'bypassPermissions' }] },
      workers: [{ label: 'reviewer', requestedMode: 'bypassPermissions', preview: { role: 'reviewer' } }],
      assertCurrent() {},
      isTeamCurrent: async () => true,
    }, {
      getCurrentWorkerPermissionMode: () => 'auto',
      getLeadPermissionMode: () => 'auto',
      getActiveTeam: async () => ({ id: 'team-1', workerPermissionMode: 'auto' }),
      confirm: bridge,
      copy: { title: 'confirm batch', description: 'single worker full access' },
    });

    let pendingCard: ReturnType<typeof bridge.pendingSnapshots>[number] | undefined;
    await vi.waitFor(() => {
      [pendingCard] = bridge.pendingSnapshots('lead-1');
      expect(pendingCard?.request.toolName).toBe('mcp__cindy_orca__create_workers');
    });

    const requestSpy = vi.spyOn(bridge, 'request');
    const startPending = startOrcaTeamWithPermissionGate(
      { leadSessionId: 'lead-1', workerPermissionMode: 'bypassPermissions' },
      {
        getCurrentWorkerPermissionMode: () => 'auto',
        getLeadPermissionMode: () => 'auto',
        requestFullAccessConfirmation: (leadId) =>
          bridge.request(leadId, { title: 'confirm default upgrade', description: 'upgrade default to full access' }),
        startTeam,
      },
    );
    await vi.waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(1));

    expect(bridge.resolve(pendingCard!.request.requestId, { kind: 'permission', behavior: 'allow' })).toBe(true);
    await expect(batchPending).resolves.toMatchObject({ ok: true, confirmedUpgrade: false });
    await expect(startPending).resolves.toMatchObject({ ok: false, errorCode: 'USER_CANCELLED' });
    expect(startTeam).not.toHaveBeenCalled();
  });
});
