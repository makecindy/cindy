import { describe, expect, it, vi } from 'vitest';

import { OrcaWorkerPermissionConfirmBridge } from '../orcaWorkerPermissionConfirmBridge';

describe('OrcaWorkerPermissionConfirmBridge captured cleanup', () => {
  it('settles only the requests present when the cleanup was captured', async () => {
    const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast: vi.fn(), timeoutMs: 1_000 });
    const copy = { title: '开启 Full access？', description: 'Worker 将跳过常规审批。' };
    const old = bridge.request('lead-1', copy, () => true);
    const cleanup = bridge.captureCleanupForSession('lead-1', 'session_closed');
    bridge.resolve(bridge.pendingSnapshots('lead-1')[0].request.requestId, { kind: 'permission', behavior: 'allow' });
    await expect(old).resolves.toEqual({ confirmed: true });

    const next = bridge.request('lead-1', copy, () => true);
    cleanup();

    expect(bridge.hasPendingForSession('lead-1')).toBe(true);
    bridge.resolve(bridge.pendingSnapshots('lead-1')[0].request.requestId, { kind: 'permission', behavior: 'allow' });
    await expect(next).resolves.toEqual({ confirmed: true });
  });
});
