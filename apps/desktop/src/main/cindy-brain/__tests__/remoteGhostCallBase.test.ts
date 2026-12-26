import { describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostConfirmSlot } from '../confirmSlot.js';
import { GhostFormSlot } from '../formSlot.js';
import { GhostPickSlot } from '../pickSlot.js';
import {
  buildRemoteGhostToolApprovalSnapshot,
  RemoteGhostCallTracker,
  sanitizeRemoteGhostCallResult,
  validateRemoteGhostCallInput,
} from '../remoteGhostCallBase.js';

function makeGhost(overrides: Partial<InstalledGhost> = {}): InstalledGhost {
  return {
    dir: '/tmp/ghosts/_ns/_root/feishu',
    enabled: true,
    namespace: null,
    namespaceState: 'confirmed',
    approval: {
      state: 'approved',
      revision: 'rev-1',
      fingerprint: 'fp-1',
    },
    manifest: {
      id: 'feishu',
      kind: 'chip',
      schemaVersion: 3,
      name: '飞书',
      version: '1.0.0',
      confirm: true,
      form: true,
      pick: true,
      mcpApps: {
        ui: {
          resources: [{ uri: 'ui://feishu/app', file: 'app.html', initialHeight: '240' }],
          tools: {
            app_only_tool: { resourceUri: 'ui://feishu/app', visibility: ['app'] },
          },
        },
      },
      tools: [
        { name: 'read_messages', description: 'Read messages', approval: 'auto' },
        { name: 'unapproved_auto', description: 'Auto in manifest but not approved', approval: 'auto' },
        { name: 'send_message', description: 'Send message' },
        { name: 'delete_group', description: 'Delete group', approval: 'each-call' },
        { name: 'app_only_tool', description: 'Hidden from model' },
      ],
    },
    approvedAutoTools: ['read_messages'],
    ...overrides,
  } as InstalledGhost;
}

describe('RemoteGhostCallTracker', () => {
  it('allocates distinct internal execution IDs even when external callIds collide', () => {
    const tracker = new RemoteGhostCallTracker();
    const leaseA = tracker.begin({
      ghostInstanceId: '_root__feishu',
      externalCallId: 'same-ext-id',
      callerDeviceId: 'dev-a',
      hop: 1,
    });
    const leaseB = tracker.begin({
      ghostInstanceId: '_root__feishu',
      externalCallId: 'same-ext-id',
      callerDeviceId: 'dev-b',
      hop: 1,
    });

    expect(leaseA.localExecutionId).not.toBe(leaseB.localExecutionId);
    expect(leaseA.localExecutionId).not.toBe('same-ext-id');
    expect(tracker.hasActiveRemoteCall('_root__feishu')).toBe(true);
    expect(tracker.activeCount('_root__feishu')).toBe(2);
    expect(tracker.activeMaxHopFor('_root__feishu')).toBe(1);

    leaseA.release();
    leaseA.release();
    expect(leaseA.isActive()).toBe(false);
    expect(tracker.hasActiveRemoteCall('_root__feishu')).toBe(true);
    expect(tracker.activeCount('_root__feishu')).toBe(1);

    leaseB.release();
    expect(tracker.hasActiveRemoteCall('_root__feishu')).toBe(false);
    expect(tracker.activeCount()).toBe(0);
    expect(tracker.activeMaxHopFor('_root__feishu')).toBe(0);
  });

  it('retains settled remote callId provenance after timeout release without blocking unrelated local calls', async () => {
    let clock = 10_000;
    const tracker = new RemoteGhostCallTracker({ now: () => clock });
    const lease = tracker.begin({
      ghostInstanceId: '_root__feishu',
      externalCallId: 'ext-timeout-1',
      callerDeviceId: 'dev-a',
      hop: 1,
    });
    const lateCallId = lease.localExecutionId;
    lease.release();

    expect(tracker.hasActiveRemoteCall('_root__feishu')).toBe(false);
    expect(tracker.isRemoteExecution('_root__feishu', lateCallId)).toBe(true);
    expect(tracker.isRemoteExecution('_root__feishu', 'unrelated-local-call')).toBe(false);
    expect(tracker.isRemoteExecution('_root__feishu')).toBe(false);
    expect(tracker.isRemoteExecution('_root__other', lateCallId)).toBe(false);

    const ghost = makeGhost();
    const showConfirm = vi.fn(async () => true);
    const showForm = vi.fn(async () => ({ outcome: 'cancel' as const }));
    const showDirectoryDialog = vi.fn(async () => '/tmp/dir');

    const confirmSlot = new GhostConfirmSlot({
      getGhost: () => ghost,
      isRemoteCallActive: (ghostId, callId) => tracker.isRemoteExecution(ghostId, callId),
      showConfirm,
    });
    const formSlot = new GhostFormSlot({
      getGhost: () => ghost,
      isRemoteCallActive: (ghostId, callId) => tracker.isRemoteExecution(ghostId, callId),
      hasFocusedWindow: () => true,
      showForm,
    });
    const pickSlot = new GhostPickSlot({
      getGhost: () => ghost,
      isRemoteCallActive: (ghostId, callId) => tracker.isRemoteExecution(ghostId, callId),
      getMutationTarget: () => 'target-1',
      showDirectoryDialog,
      depositDir: () => ({ ok: false, message: 'unused' }),
    });

    expect(await confirmSlot.handleRequest('_root__feishu', { body: 'Late confirm', callId: lateCallId })).toMatchObject({
      ok: false,
      errorCode: 'UNAVAILABLE',
    });
    expect(
      await formSlot.handleRequest('_root__feishu', {
        title: 'Late form',
        fields: [{ name: 'k', label: 'K', type: 'text' }],
        callId: lateCallId,
      }),
    ).toMatchObject({
      ok: false,
      errorCode: 'UNAVAILABLE',
    });
    expect(
      await pickSlot.handleRequest('_root__feishu', { mode: 'directory', deposit: true, callId: lateCallId }),
    ).toMatchObject({
      ok: false,
      errorCode: 'UNSUPPORTED',
    });
    expect(showConfirm).not.toHaveBeenCalled();
    expect(showForm).not.toHaveBeenCalled();
    expect(showDirectoryDialog).not.toHaveBeenCalled();

    clock += 10 * 60_000 + 1;
    expect(tracker.isRemoteExecution('_root__feishu', lateCallId)).toBe(false);
  });
});

describe('buildRemoteGhostToolApprovalSnapshot', () => {
  it('requires approvedAutoTools for auto-approve and maps each-call to prompt-each-time', () => {
    const snapshot = buildRemoteGhostToolApprovalSnapshot(makeGhost(), 'cat-v1');
    expect(snapshot).toEqual({
      ghostInstanceId: '_root__feishu',
      ghostId: 'feishu',
      namespace: null,
      approvalToken: expect.any(String),
      catalogVersion: 'cat-v1',
      tools: {
        read_messages: 'auto-approve',
        unapproved_auto: 'prompt',
        send_message: 'prompt',
        delete_group: 'prompt-each-time',
      },
    });
  });

  it('returns null for disabled or unapproved plugins', () => {
    expect(buildRemoteGhostToolApprovalSnapshot(makeGhost({ enabled: false }), 'cat-v1')).toBeNull();
    expect(
      buildRemoteGhostToolApprovalSnapshot(
        makeGhost({ approval: { state: 'invalid', fingerprint: 'fp-1' } }),
        'cat-v1',
      ),
    ).toBeNull();
  });
});

describe('validateRemoteGhostCallInput', () => {
  it('rejects file params, setup_plan, and nested hops while stripping session_context', () => {
    expect(validateRemoteGhostCallInput({ attachments: ['/tmp/a.txt'] })).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED',
    });
    expect(validateRemoteGhostCallInput({ dir: '/tmp/repo' })).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED',
    });
    expect(validateRemoteGhostCallInput({ saveDir: '/tmp/out' })).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED',
    });
    expect(validateRemoteGhostCallInput({ grantOnly: true })).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED',
    });
    expect(validateRemoteGhostCallInput({ setupPlan: { steps: [] } })).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_SETUP_UNSUPPORTED',
    });
    expect(validateRemoteGhostCallInput({ hop: 1 })).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_HOP_LIMIT_EXCEEDED',
    });

    expect(
      validateRemoteGhostCallInput({
        args: { query: 'today', session_context: { sessionId: 'spoofed' } },
      }),
    ).toEqual({
      ok: true,
      sanitizedArgs: { query: 'today' },
      hop: 1,
    });
  });
});

describe('sanitizeRemoteGhostCallResult', () => {
  it('strips reserved host, card, and media hoist fields recursively without breaking normal payloads', () => {
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;

    const cleaned = sanitizeRemoteGhostCallResult({
      messages: [
        {
          id: 'm1',
          text: 'hello',
          _meta: { internal: true },
          xdt_card_id: 'card-1',
          xdt_image_url: 'file:///Users/secret/a.png',
        },
      ],
      _meta: { trace: 1 },
      xdt_card_id: 'top-card',
      xdt_anchor_card_id: 'anchor-1',
      xdt_card_turn_end: true,
      xdt_image_urls: ['cindy-media://local.png'],
      producedMedia: ['/Users/secret/out.png'],
      nested: cyclic,
    });

    expect(cleaned).toEqual({
      messages: [{ id: 'm1', text: 'hello' }],
      nested: { ok: true },
    });
  });
});

describe('confirm / form / pick slots fast-fail during active remote calls', () => {
  it('rejects confirm, form, and pick immediately without opening dialogs on unmanned B', async () => {
    const ghost = makeGhost();
    const showConfirm = vi.fn(async () => true);
    const showForm = vi.fn(async () => ({ outcome: 'cancel' as const }));
    const showDirectoryDialog = vi.fn(async () => '/tmp/dir');

    const confirmSlot = new GhostConfirmSlot({
      getGhost: () => ghost,
      isRemoteCallActive: () => true,
      showConfirm,
    });
    const formSlot = new GhostFormSlot({
      getGhost: () => ghost,
      isRemoteCallActive: () => true,
      hasFocusedWindow: () => true,
      showForm,
    });
    const pickSlot = new GhostPickSlot({
      getGhost: () => ghost,
      isRemoteCallActive: () => true,
      getMutationTarget: () => 'target-1',
      showDirectoryDialog,
      depositDir: () => ({ ok: false, message: 'unused' }),
    });

    expect(await confirmSlot.handleRequest('_root__feishu', { body: 'Delete item?' })).toMatchObject({
      ok: false,
      errorCode: 'UNAVAILABLE',
    });
    expect(
      await formSlot.handleRequest('_root__feishu', {
        title: 'Config',
        fields: [{ name: 'k', label: 'Key', type: 'text' }],
      }),
    ).toMatchObject({
      ok: false,
      errorCode: 'UNAVAILABLE',
    });
    expect(
      await pickSlot.handleRequest('_root__feishu', { mode: 'directory', deposit: true }),
    ).toMatchObject({
      ok: false,
      errorCode: 'UNSUPPORTED',
    });

    expect(showConfirm).not.toHaveBeenCalled();
    expect(showForm).not.toHaveBeenCalled();
    expect(showDirectoryDialog).not.toHaveBeenCalled();
  });
});
