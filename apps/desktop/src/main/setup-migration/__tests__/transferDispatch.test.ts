import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  SETUP_TRANSFER_CHANNEL,
  SETUP_TRANSFER_SKILL_MAX_BYTES,
  type SetupTransferRequest,
} from '@cindy/device-link';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { createInboundDispatch } from '../../device-link/dispatch.js';
import * as realBroadcastTap from '../../device-link/broadcast-tap.js';
import { createBroadcastTap } from '../../device-link/broadcastTapCore.js';
import { MAX_SHARED_TASK_TOPICS } from '../../device-link/sharedTaskDispatch.js';
import { RECOVERY_CHECKPOINT_MARKER } from '../../maker-ipc/recoveryCoordinator.js';
import { TASK_TAG_CHANNEL } from '../../localDb/ipc/taskTagService.js';
import { createSetupTransferSource, requestSetupTransfer, type SetupTransferSourceDeps } from '../transfer.js';

function createWiredPair(overrides: Partial<SetupTransferSourceDeps> = {}) {
  const customTap = createBroadcastTap({
    activeOwnerScopeKey: () => 'account:owner-a:1',
    getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
    isAppSessionBoundaryPending: () => false,
  });
  const dispatch = createInboundDispatch({
    app: { getVersion: () => '0.0.0-test' } as never,
    readDeviceLinkSettings: () => ({
      remoteControlEnabled: true,
      remoteDesktopEnabled: false,
      keepAwake: false,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    }),
    noteControllerAccessAllowed: () => {},
    noteControllerAccessDenied: () => {},
    syncRemoteControlAccessGeneration: () => 0,
    dispatchLocalInvoke: async (channel) => {
      throw new Error(`unexpected local channel ${channel}`);
    },
    assertRemoteBotInvocationAllowed: async () => {},
    projectRemoteSessionResult: async (_c, r) => r,
    projectRemoteBotPush: async (_c, p) => p,
    hasRemoteBotSessionLookup: () => false,
    setRemoteBotSessionLookup: () => {},
    captureSharedTaskPeer: () => null,
    captureSharedTaskPush: () => null,
    assertSharedTaskInvoke: () => {},
    sharedTaskMetadataTopic: () => null,
    sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
    MAX_SHARED_TASK_TOPICS,
    refreshSharedTaskPeer: async () => {},
    releaseSharedTaskWatchesOnWorkdirChange: () => {},
    admitSharedTaskFsWatchTopics: async () => ({ topics: [], verified: new Set<string>(), isFresh: () => true }),
    setBroadcastTapListener: customTap.setBroadcastTapListener,
    broadcastTap: { ...realBroadcastTap, ...customTap },
    RECOVERY_CHECKPOINT_MARKER,
    sanitizeBotAuthorizationMetaForRemote: (v) => v,
    projectInteractionDismissedForRemote: (v) => v,
    projectInteractionRequestForRemote: (v) => v,
    remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'rejected' }),
    executeTaskTags: async () => ({ tags: [], sessions: [] }),
    TASK_TAG_CHANNEL,
  });

  const handleTransfer = createSetupTransferSource({
    ownerKey: () => 'owner-a',
    requesterName: async (id) => (id === 'dev-new' ? 'New MacBook' : null),
    describeSecrets: async (req) => req.providers.map((id) => `Provider ${id}`),
    describeSshHosts: async (hosts) => [...hosts],
    describeSkills: async (names) => [...names],
    packSkill: async () => ({ buffer: Buffer.from('PK\x03\x04ok'), sha256: createHash('sha256').update('PK\x03\x04ok').digest('hex') }),
    sshKeyFingerprint: () => 'SHA256:test',
    confirm: async () => true,
    collectSecrets: async () => ({ providers: [], mcpServers: [], builtinKeys: [], plugins: [] }),
    authorizeSsh: async () => [],
    ...overrides,
  });
  dispatch.setSetupTransferRemoteHandler({
    handle: (raw, controllerDeviceId) => handleTransfer(raw, controllerDeviceId),
  });

  const invoke = async (_deviceId: string, request: SetupTransferRequest) => {
    const reply = await dispatch.runInvoke('dev-new', {
      channel: SETUP_TRANSFER_CHANNEL,
      args: [JSON.parse(JSON.stringify(request))],
    });
    if (reply.ok) return reply.result;
    throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
  };

  return { dispatch, invoke };
}

describe('setup transfer error-code mapping across real device-link dispatch', () => {
  it('preserves SKILL_TOO_LARGE, SKILL_NOT_FOUND, and SKILL_TRANSFER_FAILED end-to-end while sanitizing unknown errors', async () => {
    const tooBig = Buffer.alloc(SETUP_TRANSFER_SKILL_MAX_BYTES + 1, 1);
    const { dispatch, invoke } = createWiredPair({
      packSkill: async (name) => {
        if (name === 'huge') {
          return { buffer: tooBig, sha256: createHash('sha256').update(tooBig).digest('hex') };
        }
        if (name === 'gone') {
          throw Object.assign(new Error('SKILL_NOT_FOUND'), { code: 'SKILL_NOT_FOUND' });
        }
        throw Object.assign(new Error('EACCES: /Users/secret/path'), { code: 'EACCES' });
      },
    });

    const outcome = await requestSetupTransfer(
      { invoke, randomId: () => 'request-dispatch-1' },
      {
        deviceId: 'dev-old',
        secrets: null,
        ssh: null,
        skills: ['huge', 'gone', 'unreadable'],
        onCode: () => {},
      },
    );

    await expect(outcome.fetchSkillArchive!('huge')).rejects.toThrow('SKILL_TOO_LARGE');
    await expect(outcome.fetchSkillArchive!('gone')).rejects.toThrow('SKILL_NOT_FOUND');
    await expect(outcome.fetchSkillArchive!('unreadable')).rejects.toThrow('SKILL_TRANSFER_FAILED');

    dispatch.setSetupTransferRemoteHandler({
      handle: async () => {
        throw new Error('sqlite secret internal detail');
      },
    });
    const rawReply = await dispatch.runInvoke('dev-new', {
      channel: SETUP_TRANSFER_CHANNEL,
      args: [{ action: 'caps' }],
    });
    expect(rawReply).toEqual({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[SETUP_SOURCE_UNAVAILABLE] setup transfer unavailable' },
    });
  });
});

describe('account memory over device link', () => {
  const entry = { type: 'user' as const, name: 'drink', title: 'Drink', description: 'Favorite', body: 'oolong' };
  const input = { deviceId: 'dev-old', ssh: null, onCode: vi.fn(),
    secrets: { userMemory: true as const, providers: [], builtinKeys: [], mcpServers: [], plugins: [] } };
  it('advertises support, confirms explicitly and sends the contents only inside the sealed reply', async () => {
    const confirm = vi.fn(async () => true);
    const describeSecrets = vi.fn(async () => []);
    const collectSecrets = vi.fn(async () => ({ providers: [], plugins: [], mcpServers: [], builtinKeys: [] }));
    const { invoke } = createWiredPair({ confirm, describeSecrets, collectSecrets, collectUserMemory: async () => [entry] });
    const result = await requestSetupTransfer({
      randomId: () => 'memory-request',
      invoke: async (device, request) => {
        const reply = await invoke(device, request);
        expect(JSON.stringify([request, reply])).not.toContain(entry.body);
        return reply;
      },
    }, input);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ userMemory: true, secrets: [] }), expect.any(Number));
    expect(result.secrets?.userMemory).toEqual([entry]);
    expect(describeSecrets).not.toHaveBeenCalled();
    expect(collectSecrets).not.toHaveBeenCalled();
  });
  it('does not read memory on refusal or send a request to older versions', async () => {
    const collectUserMemory = vi.fn(async () => [entry]);
    const denied = createWiredPair({ confirm: async () => false, collectUserMemory });
    await expect(requestSetupTransfer({ invoke: denied.invoke, randomId: () => 'memory-request' }, input))
      .rejects.toThrow('SETUP_TRANSFER_DECLINED');
    expect(collectUserMemory).not.toHaveBeenCalled();
    const invoke = vi.fn(createWiredPair({}).invoke);
    await expect(requestSetupTransfer({ invoke, randomId: () => 'memory-request' }, input))
      .rejects.toThrow('SETUP_SOURCE_OUTDATED');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
