import { admitRemotePluginEngineSwitchTarget } from '../pluginEngineSessionAdmission';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBotModelRouteApplier, createBotModelRouteReconciler } from '../botModelRouteReconciler.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore';
import { finalizeAppliedSessionModelChoice } from '../../localDb/sessionModelChoice';
import * as ownerContext from '../../ownerContext';
import * as placement from '../../subscription-accounts/placement.js';
import * as accounts from '../../subscription-accounts/store.js';
import { describe, expect, it, vi } from 'vitest';

import { WorkingDirectoryNotReadyError } from '../workingDirectoryPreflight';
import {
  applyPendingAgentSwitchIfIdle,
  applySetModelThenCancelAgentSwitchIntent,
  capturePendingAgentSwitchForClear,
  clearPendingAgentSwitchIfUnchanged,
  createPendingAgentSwitchRegistry,
  withdrawFailedAgentSwitch,
  performSessionAgentSwitch,
  prepareCleanSafetyRebuildForSession,
  prepareFailedLocalModelChoiceWithdrawal,
  registerMakerSessionAgentSwitchHandler,
  relocateForFreshStart,
  settleSystemRouteSwitchIntent,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
  type PendingAgentSwitchIntent,
} from '../sessionAgentSwitchHandler';
import { rebuildAndClearPendingSwitch, restartBotRuntime } from '../botRuntimeRestart';
import { createAgentHandoffPendingRegistry, prependHandoffToUserMessage } from '../agentHandoff';
import { MAKER_INVOKE } from '../channels';
import { remoteAgentLinkError } from '../../remote-agent/controller/runClient';
import { createIpcError } from '../../../shared/ipc-errors';
import { IpcHarness } from './helpers/ipcHarness';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import {
  applyScheduledModelSelection,
  reconcileScheduledModelRouteBeforeBaseline,
  type ScheduledModelSelection,
} from '../scheduledModelSelection';
import { authorizeSharedTaskOperation } from '@cindy/device-link';
import type { SharedTaskPeerCapture } from '../../device-link/sharedTaskDispatch';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting';
import { isTrustedAppRendererEventForLocation } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';

function makeRow(overrides: Partial<AgentSwitchSessionRow> = {}): AgentSwitchSessionRow {
  return {
    id: 's1',
    agentKind: 'cc',
    model: 'claude-fable-5',
    providerId: 'xd',
    status: 'active',
    remoteHostId: null,
    orcaRole: null,
    sdkSessionId: 'sdk-old',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<MakerSessionAgentSwitchHandlerDeps> = {}): {
  deps: MakerSessionAgentSwitchHandlerDeps;
  calls: string[];
} {
  const calls: string[] = [];
  const deps: MakerSessionAgentSwitchHandlerDeps = {
    getSessionRow: vi.fn(async () => makeRow()),
    getLiveSession: vi.fn(() => ({ isTurnRunning: () => false })),
    closeSession: vi.fn(async () => {
      calls.push('close');
    }),
    listMessagesForHandoff: vi.fn(async () => [
      { role: 'user', content: '你好', createdAt: 1 },
      { role: 'assistant', content: '你好!', createdAt: 2 },
    ]),
    applyAgentSwitchToDb: vi.fn(async () => {
      calls.push('db');
    }),
    setSessionProvider: vi.fn(() => {
      calls.push('provider');
    }),
    insertBoundaryMessage: vi.fn(async () => {
      calls.push('boundary');
      return 'boundary-client-1';
    }),
    applyResumeFallbackAtomically: vi.fn(async () => {
      calls.push('fallback-db');
    }),
    setPendingHandoff: vi.fn(() => {
      calls.push('pending');
    }),
    bootstrapSwitchedSession: vi.fn(async () => {
      calls.push('bootstrap');
    }),
    withCloseSuppressed: vi.fn((_sessionId, fn) => fn()),
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  return { deps, calls };
}

const validParams = {
  sessionId: 's1',
  targetAgentKind: 'codex',
  model: 'gpt-5.5',
  providerId: null,
};

describe('persistent local manual model choices', () => {
  const local = {
    targetAgentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai',
    targetAgentDeviceId: null, rememberLocalSelection: true as const, sameAgentSelection: true,
  };

  const unavailable = '[MODEL_SELECTION_UNAVAILABLE] Select an available model';
  const blockedQueue = {
    pendingQueue: [{ clientId: 'queued-1' }],
    recovery: { kind: 'queue-head' as const, clientId: 'queued-1' },
    error: unavailable,
  };

  it.each(['replacement', 'applied choice', 'other account'] as const)(
    'rejects a restored desktop withdrawal token after %s', async change => {
      let owner = 'initial-owner';
      const store = testModelChoiceStore(() => owner);
      const open = () => {
        const pendingSwitches = createPendingAgentSwitchRegistry(store);
        const { deps } = makeDeps({ pendingSwitches, enableFailedSwitchWithdrawal: true });
        const ipc = new IpcHarness();
        registerMakerSessionAgentSwitchHandler(ipc, deps, vi.fn());
        const channel = MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT;
        return { pendingSwitches, read: () => ipc.invoke(channel, 's1') };
      };
      const original = open();
      await original.pendingSwitches.set('s1', { ...local, sameAgentSelection: false });
      expect(await original.read()).not.toHaveProperty('withdrawalToken');

      const restored = open();
      const intent = await restored.read() as { withdrawalToken: string };
      expect(intent.withdrawalToken).toEqual(expect.any(String));
      expect(await restored.read()).toEqual(intent);
      const remote = await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT }, restored.read);
      expect(remote).toMatchObject({ model: local.model });
      expect(remote).not.toHaveProperty('withdrawalToken');

      if (change === 'replacement') {
        await restored.pendingSwitches.set('s1', { ...local, model: 'replacement' });
      } else if (change === 'applied choice') {
        const saved = (await store.read('s1'))!;
        store.land('s1', { expected: saved.raw, binding: null });
      } else {
        owner = 'another-owner';
        await restored.pendingSwitches.set('s1', { ...local });
      }
      const current = await store.read('s1');
      const publish = vi.fn();
      expect(await withdrawFailedAgentSwitch(restored.pendingSwitches, 's1', intent.withdrawalToken, publish)).toBe(false);
      expect(await store.read('s1')).toEqual(current);
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it('removes the failed local choice when withdrawing the only blocked message', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const registry = createPendingAgentSwitchRegistry(store);
    await registry.set('s1', { ...local, preparation: 'failed', preparationError: unavailable });

    await expect(prepareFailedLocalModelChoiceWithdrawal(registry, 's1', 'queued-1', blockedQueue)?.()).resolves.toBe(true);
    expect(await store.read('s1')).toBeNull();
    const restarted = createPendingAgentSwitchRegistry(store);
    await restarted.restore!('s1');
    expect(restarted.get('s1')).toBeUndefined();
  });

  it('retains the choice for queued messages that remain and for unrelated errors', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const registry = createPendingAgentSwitchRegistry(store);
    await registry.set('s1', { ...local, preparation: 'failed', preparationError: unavailable });

    expect(prepareFailedLocalModelChoiceWithdrawal(registry, 's1', 'queued-1', {
      ...blockedQueue, pendingQueue: [...blockedQueue.pendingQueue, { clientId: 'queued-2' }],
    })).toBeUndefined();
    expect(prepareFailedLocalModelChoiceWithdrawal(registry, 's1', 'queued-1', {
      ...blockedQueue, error: 'Network interrupted',
    })).toBeUndefined();
    expect(await store.read('s1')).not.toBeNull();
  });

  it('withdraws the blocked local choice after restarting without queue error metadata', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const first = createPendingAgentSwitchRegistry(store);
    await first.set('s1', { ...local });
    const { deps } = makeDeps({
      pendingSwitches: first,
      getSessionRow: async () => makeRow({ agentKind: 'codex', agentDeviceId: null }),
      selectSameAgentModel: vi.fn(async () => {
        throw createIpcError('MODEL_SELECTION_UNAVAILABLE', 'Select an available model');
      }),
    });
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1', { inputClientId: 'queued-1' }))
      .rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });

    const restarted = createPendingAgentSwitchRegistry(store);
    await restarted.restore!('s1');
    const queue = { pendingQueue: blockedQueue.pendingQueue, error: null, recovery: null };
    expect(restarted.get('s1')).toMatchObject({ model: 'gpt-5.5', blockedLocalInputClientId: 'queued-1' });
    expect(restarted.get('s1')?.preparation).toBeUndefined();
    expect(prepareFailedLocalModelChoiceWithdrawal(restarted, 's1', 'queued-2', {
      ...queue, pendingQueue: [{ clientId: 'queued-2' }],
    })).toBeUndefined();
    await expect(prepareFailedLocalModelChoiceWithdrawal(restarted, 's1', 'queued-1', queue)?.()).resolves.toBe(true);
    expect(await store.read('s1')).toBeNull();
  });

  it('does not erase a newer choice staged during queue withdrawal', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const registry = createPendingAgentSwitchRegistry(store);
    await registry.set('s1', { ...local, preparation: 'failed', preparationError: unavailable });
    const clearFailed = prepareFailedLocalModelChoiceWithdrawal(registry, 's1', 'queued-1', blockedQueue);
    await registry.set('s1', { ...local, model: 'gpt-5.4' });

    await expect(clearFailed?.()).resolves.toBe(false);
    expect((await store.read('s1'))?.choice).toMatchObject({ kind: 'manual', intent: { model: 'gpt-5.4' } });
  });

  it('preserves a landed Codex handoff through restoration until the model choice is canceled or replaced', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const pending = createPendingAgentSwitchRegistry(store);
    for (const sessionId of ['cancel', 'replace']) {
      await pending.set(sessionId, { ...local, reselectBuiltinCodexSource: true });
      const saved = (await store.read(sessionId))!;
      const codexSourceReselection = {
        dataOwnerId: 'owner', model: local.model, accountId: 'account-a',
        accountProvider: 'openai-sub-12345678', nativeSessionId: 'thread-a',
      };
      store.land(sessionId, { expected: saved.raw, binding: null, codexSourceReselection });
      const applyBinding = vi.fn();
      await finalizeAppliedSessionModelChoice(store, sessionId, applyBinding);
      expect(applyBinding).toHaveBeenCalledWith(null);
      expect(await store.read(sessionId)).toMatchObject({
        revision: saved.revision, choice: { kind: 'applied', binding: null, codexSourceReselection },
      });
      const restarted = createPendingAgentSwitchRegistry(store);
      await restarted.restore!(sessionId);
      expect(restarted.get(sessionId)).toBeUndefined();
      if (sessionId === 'cancel') {
        await restarted.clear(sessionId);
        expect(await store.read(sessionId)).toBeNull();
      } else {
        await restarted.set(sessionId, { ...local, providerId: 'openai-sub-12345678' });
        const replacement = await store.read(sessionId);
        expect(replacement?.revision).not.toBe(saved.revision);
        expect(replacement?.choice).toMatchObject({ kind: 'manual', intent: { providerId: 'openai-sub-12345678' } });
      }
    }
  });

  it('restores only the latest choice for its owner, then clears it on send', async () => {
    let owner = 'first-owner';
    const store = testModelChoiceStore(() => owner);
    const first = createPendingAgentSwitchRegistry(store);
    await first.set('s1', { ...local, model: 'gpt-5.4' });
    await first.set('s1', { ...local });
    const pendingSwitches = createPendingAgentSwitchRegistry(store);
    owner = 'second-owner';
    await pendingSwitches.restore!('s1');
    expect(pendingSwitches.get('s1')).toBeUndefined();
    owner = 'first-owner';
    const selectSameAgentModel = vi.fn(async () => ({ deferred: false }));
    const { deps } = makeDeps({
      pendingSwitches, getSessionRow: async () => makeRow({ agentKind: 'codex', agentDeviceId: null }),
      selectSameAgentModel,
    });
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, deps);
    await expect(ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, 's1'))
      .resolves.toMatchObject({ model: 'gpt-5.5', providerId: 'openai', agentDeviceId: null });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(selectSameAgentModel).toHaveBeenCalledExactlyOnceWith(
      's1', expect.objectContaining({ ...local, persistedModelChoice: expect.any(String) }),
      true, expect.any(Function), undefined, undefined, undefined,
    );
    expect(await store.read('s1')).toBeNull();
    const restarted = createPendingAgentSwitchRegistry(store);
    await restarted.restore!('s1');
    expect(restarted.get('s1')).toBeUndefined();
  });

  it('clears a cold canceled choice and does not cancel a replacement route', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const first = createPendingAgentSwitchRegistry(store);
    await first.set('s1', { ...local });
    await createPendingAgentSwitchRegistry(store).clear('s1');
    expect(await store.read('s1')).toBeNull();
    await first.set('s1', { ...local });
    const route = { kind: 'route' as const, selection: { type: 'route' as const, id: 'coding' }, options: {} };
    await store.write('s1', route);
    await first.clear('s1');
    expect(await store.read('s1')).toMatchObject({ choice: route });
    await first.restore!('s1');
    expect(first.get('s1')).toBeUndefined();
  });

  it.each([false, true])('persists an explicit local engine switch and excludes automatic switches (%s)', async automated => {
    const store = testModelChoiceStore(() => 'owner');
    const pendingSwitches = createPendingAgentSwitchRegistry(store);
    const { deps } = makeDeps({ pendingSwitches,
      getSessionRow: async () => makeRow({ agentKind: 'cc', agentDeviceId: null }),
    });
    await performSessionAgentSwitch(deps, { ...validParams, providerId: 'openai',
      ...(automated ? { configStaged: true, scheduledModelSwitch: true } : {}),
    });
    if (automated) {
      expect(await store.read('s1')).toBeNull();
      return;
    }
    expect(await store.read('s1')).toMatchObject({ choice: { kind: 'manual', intent: {
      targetAgentDeviceId: null, targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 'openai',
    } } });
    const assertStoredLocalModelAvailable = vi.fn(async () => {
      throw createIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected model is unavailable');
    });
    const cold = createPendingAgentSwitchRegistry(store);
    const restored = { ...deps, pendingSwitches: cold, assertStoredLocalModelAvailable };
    await expect(applyPendingAgentSwitchIfIdle(restored, 's1')).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
    expect(assertStoredLocalModelAvailable).toHaveBeenCalledExactlyOnceWith('codex', 'gpt-5.5', 'openai');
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(cold.get('s1')).toMatchObject({ preparation: 'failed' });
    expect(await store.read('s1')).toMatchObject({ choice: { kind: 'manual' } });
  });
});

it.each(['same-computer-new-model', 'another-computer', 'canceled'] as const)(
  'restores only the last remote picker choice after restart (%s)',
  async (change) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-model-choice-'));
    let owner = 'owner-1';
    const getOwner = vi.spyOn(ownerContext, 'activeDataOwnerId').mockImplementation(() => owner);
    const getPath = vi.spyOn(ownerContext, 'ownerScopedPath').mockImplementation((name) => path.join(root, owner, name!));
    const store = testModelChoiceStore(() => owner);
    const registry = () => createPendingAgentSwitchRegistry(store);
    const row = makeRow({ agentKind: 'pi', model: 'model-a', providerId: 'a', agentDeviceId: 'computer-b', sdkSessionId: null });
    let remoteGrant = true;
    const probe = vi.fn(async (_device: string, _agent: string, _model: string, _provider: string | null, options?: { live: true }) => {
      if (options?.live && !remoteGrant) throw new Error('remote access revoked');
    });
    const current = () => {
      const pendingSwitches = registry();
      const { deps } = makeDeps({
        pendingSwitches, getSessionRow: async () => row,
        assertAgentDeviceRouteUsable: probe,
        selectSameAgentModel: async (sessionId, intent, apply) => {
          if (apply) {
            row.model = intent.model;
            row.providerId = intent.providerId ?? null;
          } else {
            await pendingSwitches.set(sessionId, {
              ...intent, targetAgentDeviceId: row.agentDeviceId!, rememberRemoteSelection: true,
            });
          }
          return { deferred: !apply };
        },
      });
      const ipc = new IpcHarness();
      registerMakerSessionAgentSwitchHandler(ipc, deps);
      return { ipc, deps, pendingSwitches };
    };
    const pick = (ipc: IpcHarness, deviceId: string, model: string, provider: string) =>
      ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT, row.id, 'pi', model, provider, undefined, undefined, { agentDeviceId: deviceId });
    const read = (ipc: IpcHarness) => ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, row.id);
    try {
      const first = current();
      await pick(first.ipc, 'computer-b', 'model-b1', 'b');
      const deviceId = change === 'another-computer' ? 'computer-c' : 'computer-b';
      await pick(first.ipc, deviceId, 'model-b2', 'b');
      if (change === 'canceled') await first.pendingSwitches.clear(row.id);

      owner = 'owner-2';
      expect(await read(first.ipc)).toBeNull();
      owner = 'owner-1';
      const restarted = current();
      expect(row.model).toBe('model-a');
      if (change === 'canceled') {
        expect(await read(restarted.ipc)).toBeNull();
        return;
      }
      expect(await read(restarted.ipc)).toMatchObject({ model: 'model-b2', providerId: 'b', agentDeviceId: deviceId });
      remoteGrant = false;
      await expect(applyPendingAgentSwitchIfIdle(restarted.deps, row.id)).rejects.toThrow('remote access revoked');
      expect(row.model).toBe('model-a');
      expect(restarted.deps.closeSession).not.toHaveBeenCalled();
      expect(restarted.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
      expect(restarted.deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
      remoteGrant = true;
      await applyPendingAgentSwitchIfIdle(restarted.deps, row.id);
      expect(probe).toHaveBeenLastCalledWith(deviceId, 'pi', 'model-b2', 'b', { live: true });
      if (change === 'another-computer') {
        expect(restarted.deps.applyAgentSwitchToDb).toHaveBeenCalledOnce();
      } else {
        expect(row.model).toBe('model-b2');
      }
      expect(await read(current().ipc)).toBeNull();
    } finally {
      getOwner.mockRestore();
      getPath.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it('finishes a deferred Pi to Codex switch with 655 messages and a failed 1 MiB exec result', async () => {
  const row = makeRow({ agentKind: 'pi', model: 'pi-model', agentDeviceId: null, source: 'desktop' });
  const store = testModelChoiceStore(() => 'owner');
  const output = `\n${'x'.repeat(709_781)}\nexit code 1`.padStart(1024 * 1024, 'log ');
  const { deps } = makeDeps({
    pendingSwitches: createPendingAgentSwitchRegistry(store),
    getSessionRow: async () => row,
    assertStoredLocalModelAvailable: async () => {},
    listMessagesForHandoff: async () => [
      ...Array.from({ length: 652 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', content: `step ${i}`, createdAt: i,
      })),
      { role: 'tool_use', toolUseId: 'exec', content: { toolName: 'exec', input: { command: 'check' } }, createdAt: 652 },
      { role: 'tool_result', toolUseId: 'exec', content: output, createdAt: 653 },
      { role: 'assistant', content: 'The check failed.', createdAt: 654 },
    ],
    applyAgentSwitchToDb: async (id, patch, commit) => {
      if (commit) store.land(id, commit);
      Object.assign(row, patch);
    },
  });
  const ipc = new IpcHarness();
  registerMakerSessionAgentSwitchHandler(ipc, deps, vi.fn());
  await expect(ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT, row.id, 'codex', 'gpt-6.3-astra', 'openai'))
    .resolves.toMatchObject({ deferred: true });
  expect(row.agentKind).toBe('pi');

  const start = performance.now();
  await applyPendingAgentSwitchIfIdle(deps, row.id, { inputClientId: 'queued-text', nextInputChars: '继续'.length });
  expect(performance.now() - start).toBeLessThan(5_000);
  expect(row).toMatchObject({ agentKind: 'codex', model: 'gpt-6.3-astra' });
  const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]?.[1];
  expect(handoff).toContain('check → exit 1');
  expect(handoff).toContain('The check failed.');
  expect(await ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, row.id)).toBeNull();
});

describe('manual SWITCH_SESSION_AGENT takeover', () => {
  it.each([
    { selection: 'engine-only', options: undefined },
    { selection: 'computer', options: { agentDeviceId: 'another-computer' } },
  ])('notifies recovery before waiting for the send lock for a manual $selection selection', async ({ options }) => {
    const order: string[] = [];
    const afterLock = new Error('locked route application');
    const withSessionLock = vi.fn(async () => { order.push('lock'); throw afterLock; });
    const { deps } = makeDeps({ withSessionLock });
    const notify = vi.fn(() => { order.push('takeover'); });
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, deps, notify);

    await expect(ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT, 's1', 'codex', 'gpt-5.5', null,
      undefined, undefined, options)).rejects.toBe(afterLock);

    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 's1');
    expect(withSessionLock).toHaveBeenCalledExactlyOnceWith('s1', expect.any(Function));
    expect(order).toEqual(['takeover', 'lock']);
  });

  it('rejects a frame-less local caller before it can supersede recovery', async () => {
    const withSessionLock = vi.fn(async () => { throw new Error('unexpected lock'); });
    const cancelStart = vi.fn();
    const { deps } = makeDeps({ withSessionLock, cancelPendingRemoteStart: cancelStart });
    const noteUserAction = vi.fn();
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, deps, (event, sessionId) => {
      if (!isTrustedAppRendererEventForLocation(event as Parameters<typeof isTrustedAppRendererEventForLocation>[0],
        { devServerUrl: null, packagedRendererFile: '/app/index.html' })) {
        throwIpcError('PERMISSION_DENIED', 'untrusted sender');
      }
      noteUserAction(sessionId);
    });

    await expect(ipc.invokeFrom(42, MAKER_INVOKE.SWITCH_SESSION_AGENT, 's1', 'codex', 'gpt-5.5', null))
      .rejects.toThrow('PERMISSION_DENIED');
    expect(noteUserAction).not.toHaveBeenCalled();
    expect(cancelStart).not.toHaveBeenCalled();
    expect(withSessionLock).not.toHaveBeenCalled();
  });
});

it.each([
  { agentDeviceId: null, resolved: false },
  { agentDeviceId: null, resolved: true },
  { agentDeviceId: 'mini', resolved: false },
  { agentDeviceId: 'mini', resolved: true },
])('rebuilds a same-device group route for the selected subscription ($agentDeviceId, resolved=$resolved)', async ({ agentDeviceId, resolved }) => {
  let row = makeRow({ agentKind: 'codex', model: 'gpt-5.5', agentDeviceId, providerId: 'openai-sub-aaaaaaaa' });
  const bootstrapRoutes: AgentSwitchSessionRow[] = [];
  const { deps, calls } = makeDeps({
    getSessionRow: vi.fn(async () => ({ ...row })),
    findParkedEngineSession: vi.fn(async () => ({ sdkSessionId: 'wrong-account', watermarkCreatedAt: 1, watermarkRowid: 1 })),
    relocateNativeHistory: vi.fn(async () => 'wrong-account'),
    assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
    ...(resolved ? { resolveProviderGroupTarget: vi.fn(async () => ({ agentDeviceId, providerId: 'openai-sub-bbbbbbbb' })) } : {}),
    applyAgentSwitchToDb: vi.fn(async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; }),
    bootstrapSwitchedSession: vi.fn(async () => { bootstrapRoutes.push({ ...row }); }),
  });
  const result = await performSessionAgentSwitch(deps, {
    ...validParams, agentDeviceId: resolved ? null : agentDeviceId,
    providerId: resolved ? 'openai' : 'openai-sub-bbbbbbbb', applyNow: true,
    ...(!resolved ? { providerGroupRelocation: true } : {}),
  });
  expect(result).toMatchObject({ switched: true, engineReady: true });
  expect(calls[0]).toBe('close');
  expect(bootstrapRoutes).toEqual([expect.objectContaining({ agentDeviceId, providerId: 'openai-sub-bbbbbbbb', sdkSessionId: null })]);
  expect(deps.findParkedEngineSession).not.toHaveBeenCalled();
  expect(deps.relocateNativeHistory).not.toHaveBeenCalled();
  if (agentDeviceId) {
    expect(deps.assertAgentDeviceRouteUsable).toHaveBeenCalledWith(agentDeviceId, 'codex', 'gpt-5.5', 'openai-sub-bbbbbbbb');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId }));
  }
  const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0]![1];
  expect(boundary).toMatchObject({ fromProviderId: 'openai-sub-aaaaaaaa', toProviderId: 'openai-sub-bbbbbbbb', resumed: false });
  expect(boundary).not.toHaveProperty('toAgentDeviceId');
  expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('你好'), undefined);
});

it.each(['deferred', 'automatic'] as const)(
  'starts the selected model on return to the task computer after group switching (%s)',
  async mode => {
    const {
      acceptSessionRuntimeMutation, applySessionRuntimeOverrideForStart, clearSessionRuntimeControlState,
      getSessionRuntimeControlSnapshot, recordUserSessionRuntimeMutation,
    } = await import('../sessionRuntimeControl.js');
    const sessionId = `group-return-${mode}`;
    const local = { agentKind: 'codex' as const, model: 'selected', providerId: 'openai', agentDeviceId: null };
    const remote = { ...local, agentDeviceId: 'other-computer' };
    const fallback = { ...local, model: 'fallback', providerId: 'byok', effort: 'high' as const, fastMode: true };
    let row = makeRow({ id: sessionId, ...(mode === 'deferred' ? fallback : remote), sdkSessionId: null });
    const { deps } = makeDeps({
      getSessionRow: async () => ({ ...row }),
      applyAgentSwitchToDb: async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; },
    });
    try {
      acceptSessionRuntimeMutation({ sessionId, source: 'fallback', profile: fallback, deferred: false });
      if (mode === 'deferred') {
        recordUserSessionRuntimeMutation(sessionId, { preserveEffective: true });
        await expect(performSessionAgentSwitch(deps, {
          sessionId, targetAgentKind: remote.agentKind, ...remote, applyNow: true, skipBootstrap: true,
          configStaged: true, preserveModelGroupBinding: true,
          modelChoiceCommit: {
            expected: 'saved-choice',
            binding: { selection: { type: 'route', id: 'group' }, pickedKey: ['codex', remote.providerId, remote.model, remote.agentDeviceId].join('\0') },
          },
        })).resolves.toMatchObject({ switched: true });
        expect(getSessionRuntimeControlSnapshot(sessionId).effectiveOverride).toBeNull();
      }
      await expect(performSessionAgentSwitch(deps, {
        sessionId, targetAgentKind: local.agentKind, ...local, applyNow: true, skipBootstrap: true,
        configStaged: true, preserveModelGroupBinding: true,
        routeChangeAttribution: { by: 'model-group', reason: 'preflight-unavailable' },
      })).resolves.toMatchObject({ switched: true });
      const start = {
        id: sessionId, agentKind: local.agentKind, agentDeviceId: row.agentDeviceId,
        model: row.model ?? undefined, providerId: row.providerId, fastMode: false,
      };
      applySessionRuntimeOverrideForStart(start, false);
      expect(start).toMatchObject({ ...local, fastMode: false });
    } finally {
      clearSessionRuntimeControlState(sessionId);
    }
  },
);

it.each(['applied', 'guarded', 'pending', 'write-failed', 'newer-selection'] as const)(
  'uses the committed Claude source on the next send after a deferred local account switch (%s)',
  async outcome => {
    const {
      acceptSessionRuntimeMutation, applySessionRuntimeOverrideForStart, clearSessionRuntimeControlState,
      getSessionRuntimeControlSnapshot, recordUserSessionRuntimeMutation,
    } = await import('../sessionRuntimeControl.js');
    const sessionId = `claude-switch-${outcome}`;
    const model = 'claude-opus-5-5';
    const agentKind = 'claude-code' as const;
    const providerId = 'anthropic-sub-12345678';
    const profile = { agentKind, model, providerId: 'anthropic', effort: null, fastMode: false };
    const newer = { ...profile, providerId: 'anthropic-sub-87654321' };
    let row = makeRow({ id: sessionId, agentKind: 'cc', model, providerId: profile.providerId, agentDeviceId: null });
    const { deps } = makeDeps({
      getSessionRow: async () => ({ ...row }),
      applyAgentSwitchToDb: async (_id, patch) => {
        if (outcome === 'write-failed') throw new Error('route write failed');
        row = { ...row, ...patch, providerId: patch.providerId ?? null };
        if (outcome === 'newer-selection') {
          acceptSessionRuntimeMutation({ sessionId, source: 'agent', profile: newer, deferred: false });
        }
      },
    });
    try {
      acceptSessionRuntimeMutation({ sessionId, source: 'fallback', profile, deferred: false });
      recordUserSessionRuntimeMutation(sessionId, { preserveEffective: true });
      expect(getSessionRuntimeControlSnapshot(sessionId).effectiveOverride).toEqual(profile);
      if (outcome === 'pending') {
        acceptSessionRuntimeMutation({ sessionId, source: 'agent', profile: newer, deferred: true });
      }
      const { generation } = getSessionRuntimeControlSnapshot(sessionId);
      const commit = vi.fn(async () => {});
      const switching = performSessionAgentSwitch(deps, {
        sessionId, targetAgentKind: agentKind, model, providerId, applyNow: true, skipBootstrap: true,
        configStaged: outcome !== 'guarded', preserveModelGroupBinding: true, localSubscriptionAccount: { changes: true, commit },
        supersedePendingSelection: outcome === 'guarded' ? true : undefined,
        assertSelectionCurrent: outcome === 'guarded' ? () => {
          if (getSessionRuntimeControlSnapshot(sessionId).generation !== generation) throw new Error('runtime generation changed');
        } : undefined,
        routeChangeAttribution: { by: 'user', reason: 'explicit' },
        modelChoiceCommit: {
          expected: 'saved-choice',
          binding: { selection: { type: 'route', id: 'opus' }, pickedKey: ['cc', providerId, model, ''].join('\\0') },
        },
      });
      if (outcome === 'write-failed') {
        await expect(switching).rejects.toThrow('route write failed');
        expect(commit).not.toHaveBeenCalled();
        expect(getSessionRuntimeControlSnapshot(sessionId).effectiveOverride).toEqual(profile);
        return;
      }
      await expect(switching).resolves.toMatchObject({ switched: true });
      expect(commit).toHaveBeenCalledTimes(1);
      if (outcome === 'pending') {
        expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
          generation, pending: { profile: newer }, effectiveOverride: profile,
        });
      }
      if (outcome === 'guarded') expect(getSessionRuntimeControlSnapshot(sessionId).generation).toBe(generation);
      expect(row.providerId).toBe(providerId);
      const target = { id: sessionId, agentKind, model, providerId: row.providerId, agentDeviceId: null };
      applySessionRuntimeOverrideForStart(target, false);
      const expectedProvider = outcome === 'pending' ? profile.providerId : providerId;
      expect(target.providerId).toBe(outcome === 'newer-selection' ? newer.providerId : expectedProvider);
      expect(getSessionRuntimeControlSnapshot(sessionId).lastRouteChange).toMatchObject({ by: 'user', to: { providerId } });
    } finally {
      clearSessionRuntimeControlState(sessionId);
    }
  },
);

it('rebuilds a same-engine route when Smart Routing moves the task to another local account', async () => {
  let row = makeRow({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', agentDeviceId: null });
  const order: string[] = [];
  const { deps, calls } = makeDeps({
    getSessionRow: vi.fn(async () => ({ ...row })),
    findParkedEngineSession: vi.fn(async () => ({ sdkSessionId: 'old-account-history', watermarkCreatedAt: 1, watermarkRowid: 1 })),
    applyAgentSwitchToDb: vi.fn(async (_id, patch) => { order.push('db'); row = { ...row, ...patch, providerId: patch.providerId ?? null }; }),
    bootstrapSwitchedSession: vi.fn(async () => { order.push('bootstrap'); }),
  });
  const commit = vi.fn(async () => { order.push('bind-account'); });
  const result = await performSessionAgentSwitch(deps, {
    ...validParams, model: 'gpt-5.5', providerId: 'openai', applyNow: true, configStaged: true, preserveModelGroupBinding: true,
    localSubscriptionAccount: { changes: true, commit },
  });
  expect(result).toMatchObject({ switched: true, engineReady: true });
  expect(calls[0]).toBe('close');
  expect(deps.findParkedEngineSession).not.toHaveBeenCalled();
  expect(row).toMatchObject({ providerId: 'openai', model: 'gpt-5.5', sdkSessionId: null });
  expect(order).toEqual(['db', 'bind-account', 'bootstrap']);
  expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('你好'), undefined);
});

it.each(['invalid account', 'failed route write'] as const)('keeps a failed local subscription switch from landing: %s', async mode => {
  const failure = new Error(mode);
  const { deps } = makeDeps({
    getSessionRow: vi.fn(async () => makeRow({ agentKind: 'codex', providerId: 'openai-key', agentDeviceId: null })),
    applyAgentSwitchToDb: vi.fn(async () => { throw failure; }),
  });
  const validate = vi.fn(() => { if (mode === 'invalid account') throw failure; });
  const rollback = vi.fn(async () => {});
  const prepare = vi.fn(async () => rollback);
  const commit = vi.fn(async () => {});
  await expect(performSessionAgentSwitch(deps, {
    ...validParams, providerId: 'openai', applyNow: true, configStaged: true, preserveModelGroupBinding: true,
    localSubscriptionAccount: { changes: true, validate, prepare, commit },
  })).rejects.toBe(failure);
  expect(validate).toHaveBeenCalledOnce();
  if (mode === 'invalid account') {
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  } else {
    expect(prepare).toHaveBeenCalledBefore(deps.applyAgentSwitchToDb as ReturnType<typeof vi.fn>);
    expect(rollback).toHaveBeenCalledOnce();
  }
  expect(commit).not.toHaveBeenCalled();
  expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
});

it.each([
  ['Smart Routing local account', { configStaged: true, preserveModelGroupBinding: true, localSubscriptionAccount: { changes: true, commit: async () => {} } }],
  ['scheduled model override', { configStaged: true, scheduledModelSwitch: true }],
  ['staged config alignment', { configStaged: true }],
] as const)('keeps an internally decided route on its chosen computer: %s', async (_name, internal) => {
  let row = makeRow({ agentKind: 'claude-code', model: 'opus', providerId: 'anthropic', agentDeviceId: null });
  const resolveProviderGroupTarget = vi.fn(async () => ({ agentDeviceId: 'mini', providerId: 'openai-remote' }));
  const { deps } = makeDeps({
    getSessionRow: vi.fn(async () => ({ ...row })),
    resolveProviderGroupTarget,
    applyAgentSwitchToDb: vi.fn(async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; }),
  });
  const result = await performSessionAgentSwitch(deps, {
    ...validParams, providerId: 'openai', applyNow: true, ...internal,
  });
  expect(result).toMatchObject({ switched: true });
  expect(resolveProviderGroupTarget).not.toHaveBeenCalled();
  expect(row).toMatchObject({ agentKind: 'codex', providerId: 'openai', agentDeviceId: null });
});

it('leaves the old runtime and account binding intact if handoff admission expires during history read', async () => {
  let authorized = true;
  const { deps } = makeDeps({
    getSessionRow: vi.fn(async () => makeRow({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' })),
    listMessagesForHandoff: vi.fn(async () => {
      authorized = false;
      return [{ role: 'user', content: '继续', createdAt: 1 }];
    }),
  });
  const expired = new Error('Worker control expired');
  const commit = vi.fn(async () => {});

  await expect(performSessionAgentSwitch(deps, {
    ...validParams, providerId: 'openai', applyNow: true, preserveModelGroupBinding: true,
    localSubscriptionAccount: { changes: true, commit },
    beforeMutation: async () => {
      if (!authorized) throw expired;
    },
  })).rejects.toBe(expired);
  expect(deps.closeSession).not.toHaveBeenCalled();
  expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it.each(['landed', 'commit-rejected'] as const)('settles an older Worker model choice after an account handoff (%s)', async (outcome) => {
  const store = testModelChoiceStore(() => 'owner');
  const pendingSwitches = createPendingAgentSwitchRegistry(store);
  const olderChoice: PendingAgentSwitchIntent = {
    targetAgentKind: 'pi',
    targetAgentDeviceId: 'other-computer',
    model: 'old-target',
    providerId: 'old-provider',
    rememberRemoteSelection: true,
  };
  await pendingSwitches.set('s1', olderChoice);
  const expected = (await store.read('s1'))!.raw;
  const binding = { selection: { type: 'route' as const, id: 'new-group' }, pickedKey: 'new-candidate' };
  const commitError = new Error('runtime write failed');
  const { deps } = makeDeps({
    pendingSwitches,
    getSessionRow: async () => makeRow({ agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' }),
    applyAgentSwitchToDb: async (id, _patch, choice) => {
      if (outcome === 'commit-rejected') throw commitError;
      if (choice) store.land(id, choice);
    },
  });
  const switching = performSessionAgentSwitch(deps, {
    ...validParams, providerId: 'openai', applyNow: true, preserveModelGroupBinding: true,
    supersedePendingSelection: true,
    modelChoiceCommit: { expected, binding },
    localSubscriptionAccount: { changes: true, commit: async () => {} },
  });
  if (outcome === 'commit-rejected') {
    await expect(switching).rejects.toBe(commitError);
    expect(pendingSwitches.get('s1')).toBe(olderChoice);
    expect((await store.read('s1'))?.raw).toBe(expected);
    return;
  }

  await expect(switching).resolves.toMatchObject({ switched: true });
  expect(pendingSwitches.get('s1')).toBeUndefined();
  await pendingSwitches.restore!('s1');
  expect(pendingSwitches.get('s1')).toBeUndefined();
  expect(await store.read('s1')).toMatchObject({ choice: { kind: 'applied', binding } });
});

it('rejects an unavailable same-device connection before closing or changing the source', async () => {
  const { deps } = makeDeps({
    getSessionRow: vi.fn(async () => makeRow({ agentKind: 'codex', model: 'gpt-5.5', agentDeviceId: 'mini', providerId: 'openai-sub-aaaaaaaa' })),
    assertAgentDeviceRouteUsable: vi.fn(async () => { throw new Error('ACCESS_REVOKED'); }),
  });
  await expect(performSessionAgentSwitch(deps, {
    ...validParams, agentDeviceId: 'mini', providerId: 'openai-sub-bbbbbbbb', applyNow: true, providerGroupRelocation: true,
  })).rejects.toThrow('ACCESS_REVOKED');
  expect(deps.closeSession).not.toHaveBeenCalled();
  expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
});

it('automatically replays history when same-device quota balancing changes connections', async () => {
  const row = makeRow({ agentKind: 'codex', model: 'gpt-5.5', agentDeviceId: 'mini', providerId: 'openai-sub-aaaaaaaa' });
  const { deps } = makeDeps({ getSessionRow: vi.fn(async () => row) });
  await performSessionAgentSwitch(deps, {
    ...validParams, agentDeviceId: 'mini', providerId: 'openai-sub-bbbbbbbb', applyNow: true,
    providerGroupRelocation: true, providerGroupSwitchReason: 'quota-rebalance',
  });
  expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
    handoffCoverage: 'complete',
    toProviderId: 'openai-sub-bbbbbbbb',
  }));
});


describe('same-harness native relocation', () => {
  it.each(['missing', 'rejected', 'silent'] as const)('automatically replays after %s native history', async failure => {
    let row = makeRow({ workingDir: '/project', sdkSessionId: 'source-native', agentDeviceId: null });
    const original = { ...row };
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => ({ ...row })),
      relocateNativeHistory: vi.fn(async () => failure === 'missing' ? null : 'transferred'),
      closeSession: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('DEVICE_LINK_NOT_CONNECTED')),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => {
        if (patch.agentDeviceId === 'mini' && patch.sdkSessionId === null) {
          expect(row).toMatchObject({ sdkSessionId: original.sdkSessionId, agentDeviceId: original.agentDeviceId });
        }
        row = { ...row, ...patch, providerId: patch.providerId ?? null };
      }),
      getLiveSession: () => ({ isTurnRunning: () => false, sdkSessionId: failure === 'silent' ? 'fresh' : row.sdkSessionId ?? undefined }),
      bootstrapSwitchedSession: vi.fn(async () => { if (failure === 'rejected') throw new Error('cannot resume'); }),
    });
    await performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini',
      applyNow: true, skipBootstrap: true, providerGroupSwitchReason: 'quota-rebalance' });
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      nativeHistory: 'fallback', handoffCoverage: 'complete', handoff: expect.stringContaining('你好'),
    }));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('你好'), undefined);
    expect(row).toMatchObject({ sdkSessionId: null, agentDeviceId: 'mini' });
  });

  it.each([
    '[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] remote task limit for this device reached',
    '[REMOTE_AGENT_DEVICE_UNREACHABLE] the other computer is offline',
    '[REMOTE_AGENT_MODEL_UNAVAILABLE] model is not offered',
    ...['INVOKE_TIMEOUT', 'BACKPRESSURE', 'DEVICE_UNRESPONSIVE', 'DEVICE_OFFLINE', 'ACCESS_REVOKED']
      .map(code => remoteAgentLinkError(Object.assign(new Error('transport failed'), { code })).message),
  ])('stays on the source without asking when the target cannot take the task: %s', async message => {
    let row = makeRow({ workingDir: '/project', sdkSessionId: 'source-native', agentDeviceId: null });
    const original = { ...row };
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => ({ ...row })),
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; }),
      getLiveSession: () => ({ isTurnRunning: () => false, sdkSessionId: row.sdkSessionId ?? undefined }),
      bootstrapSwitchedSession: vi.fn(async () => { throw new Error(message); }),
    });
    await expect(performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini',
      applyNow: true, skipBootstrap: true, providerGroupSwitchReason: 'quota-rebalance' })).rejects.toThrow(message);
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledOnce();
    expect(deps.insertBoundaryMessage).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    expect(row).toEqual(original);
  });

  it.each([false, true])('publishes an automatic native switch or replay fallback (%s)', async resumeFails => {
    let row = makeRow({ workingDir: '/project', sdkSessionId: 'source-native' });
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => ({ ...row })),
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; }),
      getLiveSession: () => ({ isTurnRunning: () => false, sdkSessionId: row.sdkSessionId ?? undefined }),
      bootstrapSwitchedSession: vi.fn(async () => { if (resumeFails) throw new Error('cannot resume'); }),
    });
    await performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini',
      applyNow: true, skipBootstrap: true, providerGroupSwitchReason: 'quota-rebalance' });
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledOnce();
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({ nativeHistory: resumeFails ? 'fallback' : 'restored' }));
    expect(row.agentDeviceId).toBe('mini');
    expect(row.sdkSessionId).toBe(resumeFails ? null : 'transferred');
  });

  it('restores the source on cancellation during the native probe without asking', async () => {
    let row = makeRow({ workingDir: '/project', sdkSessionId: 'source-native' });
    const controller = new AbortController();
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => ({ ...row })),
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; }),
      bootstrapSwitchedSession: vi.fn(async () => { controller.abort(); }),
    });
    await expect(performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini',
      applyNow: true, providerGroupSwitchReason: 'quota-rebalance', signal: controller.signal })).rejects.toThrow();
    expect(row.sdkSessionId).toBe('source-native');
    expect(row.agentDeviceId).toBeNull();
  });

  it.each(['closed', 'close-rejected', 'account-changed', 'history-cleared'] as const)('rolls back a successful quota probe when the final route write fails (%s)', async state => {
    let row = makeRow({ workingDir: '/project', sdkSessionId: 'source-native', agentDeviceId: 'source' });
    const original = { ...row };
    let owner = 1;
    let generation = 0;
    let targetWrites = 0;
    let live = true;
    const { deps } = makeDeps({
      readOwnerGeneration: () => owner,
      readPendingHandoffGeneration: () => generation,
      getSessionRow: vi.fn(async () => ({ ...row })),
      getLiveSession: () => live ? { isTurnRunning: () => false, sdkSessionId: row.sdkSessionId ?? undefined } : undefined,
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => {
        if (patch.sdkSessionId === 'transferred' && ++targetWrites === 2) throw new Error('route write failed');
        row = { ...row, ...patch, providerId: patch.providerId ?? null };
      }),
      bootstrapSwitchedSession: vi.fn(async () => { live = true; }),
      closeSession: vi.fn(async () => {
        live = false;
        if (targetWrites < 2) return;
        if (state === 'account-changed') owner++;
        if (state === 'history-cleared') generation++;
        if (state !== 'closed') throw new Error('DEVICE_LINK_NOT_CONNECTED');
      }),
    });
    await expect(performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini',
      applyNow: true, providerGroupSwitchReason: 'quota-rebalance', effort: 'high', fastMode: true })).rejects.toThrow('route write failed');
    expect(live).toBe(false);
    expect(deps.insertBoundaryMessage).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    if (state === 'account-changed' || state === 'history-cleared') {
      expect(deps.applyAgentSwitchToDb).toHaveBeenCalledTimes(2);
      expect(deps.setSessionProvider).toHaveBeenCalledTimes(1);
      return;
    }
    expect(row).toEqual(original);
    expect(deps.setSessionProvider).toHaveBeenLastCalledWith('s1', original.providerId);
  });

  it.each([
    ['claude-code', 'cc', null, 'mini'], ['codex', 'codex', 'mini', null], ['pi', 'pi', 'mini', 'studio'],
  ] as const)('restores %s history from %s between computers before dispatch', async (kind, dbKind, from, to) => {
    let nativeId = 'original';
    const row = makeRow({ agentKind: dbKind, agentDeviceId: from, workingDir: '/project', sdkSessionId: nativeId });
    const relocateNativeHistory = vi.fn(async () => 'transferred');
    const { deps, calls } = makeDeps({
      getSessionRow: vi.fn(async () => row), relocateNativeHistory,
      getLiveSession: () => ({ isTurnRunning: () => false, sdkSessionId: nativeId }),
      applyAgentSwitchToDb: vi.fn(async (_sessionId, patch) => { calls.push('db'); nativeId = patch.sdkSessionId!; }),
    });
    await performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: kind, agentDeviceId: to, applyNow: true, skipBootstrap: true });
    expect(relocateNativeHistory).toHaveBeenCalledWith(expect.objectContaining({ fromDevice: from, toDevice: to, nativeId: 'original', workingDir: '/project' }));
    expect(vi.mocked(deps.closeSession).mock.invocationCallOrder[0]).toBeLessThan(relocateNativeHistory.mock.invocationCallOrder[0]);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: 'transferred' }));
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledOnce();
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({ resumed: true, handoff: expect.not.stringContaining('你好') }));
    expect(deps.applyResumeFallbackAtomically).not.toHaveBeenCalled();
  });

  it.each([false, true])('falls back with visible handoff metadata when restore fails or silently starts fresh (%s)', async (silent) => {
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project' })),
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      bootstrapSwitchedSession: silent ? vi.fn(async () => {}) : vi.fn().mockRejectedValueOnce(new Error('native format unavailable')).mockResolvedValue(undefined),
    });
    await performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini', applyNow: true });
    expect(deps.applyResumeFallbackAtomically).toHaveBeenCalledWith('s1', 'boundary-client-1', expect.objectContaining({ resumed: false, handoff: expect.stringContaining('你好') }));
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(2);
  });

  it.each(['current', 'account-changed', 'history-cleared'] as const)('settles native resume fallback despite failed target cleanup (%s)', async state => {
    let owner = 1;
    let generation = 0;
    let row = makeRow({ workingDir: '/project', sdkSessionId: 'source-native' });
    let boundary: unknown;
    const { deps } = makeDeps({
      readOwnerGeneration: () => owner,
      readPendingHandoffGeneration: () => generation,
      getSessionRow: vi.fn(async () => ({ ...row })),
      getLiveSession: () => ({ isTurnRunning: () => false, sdkSessionId: row.sdkSessionId ?? undefined }),
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; }),
      insertBoundaryMessage: vi.fn(async (_id, content) => { boundary = content; return 'boundary-client-1'; }),
      applyResumeFallbackAtomically: vi.fn(async (_id, _clientId, content) => { row.sdkSessionId = null; boundary = content; }),
      closeSession: vi.fn().mockResolvedValueOnce(undefined).mockImplementation(async () => {
        if (state === 'account-changed') owner++;
        if (state === 'history-cleared') generation++;
        throw new Error('DEVICE_LINK_NOT_CONNECTED');
      }),
      bootstrapSwitchedSession: vi.fn().mockRejectedValueOnce(new Error('cannot resume')).mockResolvedValue(undefined),
    });
    const switching = performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini', applyNow: true });
    if (state !== 'current') {
      await expect(switching).rejects.toThrow(state === 'account-changed' ? 'REMOTE_AGENT_ACCOUNT_CHANGED' : 'history changed');
      expect(deps.applyResumeFallbackAtomically).not.toHaveBeenCalled();
      expect(deps.bootstrapSwitchedSession).toHaveBeenCalledOnce();
      return;
    }
    await expect(switching).resolves.toMatchObject({ switched: true, engineReady: true });
    expect(row.sdkSessionId).toBeNull();
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({ fromSdkSessionId: 'source-native', toSdkSessionId: 'transferred' }));
    expect(boundary).toMatchObject({ resumed: false, nativeHistory: 'fallback', toSdkSessionId: undefined, handoff: expect.stringContaining('你好') });
    expect(deps.setPendingHandoff).toHaveBeenLastCalledWith('s1', expect.stringContaining('你好'), 0);
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(2);
  });

  it('does not commit native history after clear or cancellation during transfer', async () => {
    let generation = 0;
    const { deps } = makeDeps({
      readPendingHandoffGeneration: () => generation,
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project' })),
      relocateNativeHistory: vi.fn(async input => { generation++; input.assertCurrent(); return 'transferred'; }),
    });
    await expect(performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini', applyNow: true })).rejects.toThrow('history changed');
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('keeps context from a previous switch that has not reached the native session yet', async () => {
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project' })),
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      peekPendingHandoff: vi.fn(async () => 'Important context waiting for the first native send'),
      getLiveSession: () => ({ isTurnRunning: () => false, sdkSessionId: 'transferred' }),
    });
    await performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini', applyNow: true });
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('Important context waiting for the first native send'), undefined);
    expect(deps.applyResumeFallbackAtomically).not.toHaveBeenCalled();
  });

  it('does not treat an account switch during transfer as an ordinary fallback', async () => {
    let owner = 1;
    const { deps } = makeDeps({
      readOwnerGeneration: () => owner,
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project' })),
      relocateNativeHistory: vi.fn(async () => { owner++; throw new Error('owner changed'); }),
    });
    await expect(performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', agentDeviceId: 'mini', applyNow: true })).rejects.toThrow('REMOTE_AGENT_ACCOUNT_CHANGED');
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('resumes native history on startup relocation and atomically falls back if opening it fails', async () => {
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project', agentDeviceId: 'target' })),
      relocateNativeHistory: vi.fn(async () => 'restored-native'),
    });
    const result = await relocateForFreshStart(deps, { sessionId: 's1', agentDeviceId: 'target', providerId: null,
      from: { agentDeviceId: 'source', providerId: null } });
    expect(result.nativeId).toBe('restored-native');
    expect(deps.relocateNativeHistory).toHaveBeenCalledWith(expect.objectContaining({ fromDevice: 'source', toDevice: 'target' }));
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: 'restored-native' }));
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({ nativeHistory: 'restored', resumed: true, toSdkSessionId: 'restored-native' }));
    await result.fallback!();
    expect(deps.applyResumeFallbackAtomically).toHaveBeenCalledWith('s1', 'boundary-client-1', expect.objectContaining({
      resumed: false, nativeHistory: 'fallback', toSdkSessionId: undefined, handoff: expect.stringContaining('你好'),
    }));
    expect(deps.setPendingHandoff).toHaveBeenLastCalledWith('s1', expect.stringContaining('你好'), undefined);
  });

  it('forwards providerId to relocateNativeHistory and falls back cleanly when relocation returns null', async () => {
    const relocateNativeHistory = vi.fn(async () => null);
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project', providerId: 'anthropic' })),
      relocateNativeHistory,
    });
    await performSessionAgentSwitch(deps, {
      ...validParams,
      targetAgentKind: 'claude-code',
      providerId: 'anthropic',
      agentDeviceId: 'mini',
      applyNow: true,
    });
    expect(relocateNativeHistory).toHaveBeenCalledWith(expect.objectContaining({
      fromDevice: null,
      toDevice: 'mini',
      providerId: 'anthropic',
    }));
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: null }));
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      resumed: false,
      nativeHistory: 'fallback',
      handoff: expect.stringContaining('你好'),
    }));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('你好'), undefined);

    const startupRelocate = vi.fn(async () => null);
    const { deps: startupDeps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project', agentDeviceId: 'target', providerId: 'anthropic' })),
      relocateNativeHistory: startupRelocate,
    });
    const result = await relocateForFreshStart(startupDeps, {
      sessionId: 's1',
      agentDeviceId: 'target',
      providerId: 'anthropic',
      from: { agentDeviceId: 'source', providerId: 'anthropic' },
    });
    expect(startupRelocate).toHaveBeenCalledWith(expect.objectContaining({
      fromDevice: 'source',
      toDevice: 'target',
      providerId: 'anthropic',
    }));
    expect(result.nativeId).toBeNull();
    expect(startupDeps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: null }));
    expect(startupDeps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      resumed: false,
      nativeHistory: 'fallback',
      handoff: expect.stringContaining('你好'),
    }));
  });

  it('replays user attachment references through the real session-agent-switch handoff', async () => {
    const history = [
      {
        role: 'user',
        content: {
          text: '这个改服务端能兼容吗',
          images: [{
            originalName: 'clipboard-shot.png',
            url: 'cindy-media://blobs/abc.png',
            data: 'base64-should-not-be-read',
          }],
          files: [],
        },
        createdAt: 1,
      },
    ];
    const { deps } = makeDeps({
      listMessagesForHandoff: vi.fn(async () => history),
    });

    await performSessionAgentSwitch(deps, {
      ...validParams,
      targetAgentKind: 'claude-code',
      agentDeviceId: 'mini',
      applyNow: true,
    });

    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0]![1];
    expect(boundary.handoff).toContain('[User]');
    expect(boundary.handoff).toContain('这个改服务端能兼容吗');
    expect(boundary.handoff).toContain('clipboard-shot.png');
    expect(boundary.handoff).toContain('cindy-media://blobs/abc.png');
    expect(boundary.handoff).toContain('resolve_local_path');
    expect(boundary.handoff).not.toContain('base64-should-not-be-read');
  });

  it('keeps attachment names without local paths in shared relocation', async () => {
    const inside = '/guest/project/draft;  [v2]/spec.md';
    const outside = '/guest/elsewhere/raw; [v1].txt';
    const aliased = '/guest/extra/draft; [v3]/report.md';
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentDeviceId: 'share:owner', providerId: 'anthropic' })),
      listMessagesForHandoff: vi.fn(async () => [{
        role: 'user',
        content: {
          text: '请看附件',
          images: [{ originalName: 'screen.png', url: 'cindy-media://blobs/guest-hash.png' }],
          files: [
            { name: 'spec.md', path: inside },
            { name: 'raw.txt', filePath: outside },
            { name: 'report.md', localPath: aliased },
          ],
        },
        createdAt: 1,
      }]),
    });

    await relocateForFreshStart(deps, {
      sessionId: 's1',
      agentDeviceId: 'share:owner',
      providerId: 'anthropic',
      from: { agentDeviceId: 'share:owner', providerId: 'anthropic' },
      sharedRelocation: true,
    });

    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0]![1];
    const pending = vi.mocked(deps.setPendingHandoff).mock.calls[0]![1];
    expect(pending).toBe(boundary.handoff);
    const next = prependHandoffToUserMessage({ type: 'user', content: '继续' }, pending);
    if (typeof next === 'string' || typeof next.content !== 'string') throw new Error('expected a text send');
    for (const name of ['spec.md', 'raw.txt', 'report.md']) expect(next.content).toContain('file ' + name);
    for (const path of [inside, outside, aliased]) expect(next.content).not.toContain(path);
    expect(next.content).toContain('screen.png · cindy-media://blobs/guest-hash.png');
  });

  it.each([false, true])('preserves engineering work ledger while stripping thinking and internal host rows (parked=%s)', async parked => {
    const history = [
      { role: 'user', content: 'Sort the fruit names.', createdAt: 1 },
      { role: 'assistant', content: 'Collected names: pear, apple', createdAt: 2 },
      { role: 'thinking', content: { text: 'internal reasoning fixture' }, createdAt: 3 },
      { role: 'tool_use', content: { toolName: 'Edit', input: { file_path: '/repo/fruits.ts' } }, createdAt: 4 },
      { role: 'tool_result', content: 'edit ok', createdAt: 5 },
      { role: 'user', agentMeta: { autoResume: true }, content: 'hidden continuation fixture', createdAt: 6 },
      { role: 'assistant', agentMeta: { parent_tool_use_id: 'nested-call' }, content: 'hidden subagent text', createdAt: 7 },
      { role: 'user', clientId: 'remote-exec-bg:job', content: 'hidden wakeup fixture', createdAt: 8 },
    ];
    const { deps } = makeDeps({
      listMessagesForHandoff: vi.fn(async () => history),
      findParkedEngineSession: vi.fn(async () => parked
        ? { sdkSessionId: 'parked', watermarkCreatedAt: 0, watermarkRowid: 0 } : null),
    });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toMatchObject({ switched: true, engineReady: true });
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]![1];
    expect(handoff).toContain('Sort the fruit names.');
    expect(handoff).toContain('Collected names: pear, apple');
    expect(handoff).toContain('== Work ledger (auto-extracted) ==');
    expect(handoff).toContain('/repo/fruits.ts');
    expect(handoff).toContain('search_chat_history');
    expect(handoff).toContain(parked ? 'switching back to you' : 'previously driven by the Claude Code engine');
    for (const internal of ['internal reasoning fixture', 'hidden continuation fixture', 'hidden subagent text', 'hidden wakeup fixture']) {
      expect(handoff).not.toContain(internal);
    }
    const wire = prependHandoffToUserMessage('Print the names alphabetically.', handoff);
    if (typeof wire !== 'string') throw new Error('expected a text send');
    const [historyText, newInput] = wire.split("== End of handoff note; the user's new message follows ==\n\n");
    expect(newInput).toBe('Print the names alphabetically.');
    const names = /^Collected names: (.+)$/m.exec(historyText!)?.[1];
    expect(names?.split(', ').sort()).toEqual(['apple', 'pear']);
  });

  it('projects card rows, JSON receipts and legacy channel input as displayed', async () => {
    const envelope = JSON.stringify({ text: 'Read the list.', images: [], files: [{ name: 'list.csv', path: '/private/list' }] });
    const blocks = JSON.stringify([{ type: 'text', text: 'Next input.' }, { type: 'image', data: 'private pixels' }]);
    const { deps } = makeDeps({ listMessagesForHandoff: vi.fn(async () => [
      { role: 'assistant', content: 'private dispatch body', agentMeta: { botCollaboration: { v: 1, role: 'delegation-request' } }, createdAt: 1 },
      { role: 'assistant', content: 'private model trace', agentMeta: { samplingAttemptPending: true }, createdAt: 2 },
      { role: 'assistant', content: 'I collected the list.\n{"goal_status":"done","note":"private protocol"}', createdAt: 3 },
      { role: 'user', content: envelope, agentMeta: { autoReviewUserText: envelope }, createdAt: 4 },
      { role: 'user', content: blocks, agentMeta: { autoReviewUserText: blocks }, createdAt: 5 },
      { role: 'user', content: '<thread_context>private thread</thread_context>Sort by name.',
        agentMeta: { hookSource: { im: 'slack', userText: 'Sort by name.' } }, createdAt: 6 },
      { role: 'user', content: '{"example":true}', createdAt: 7 },
    ]) });
    await performSessionAgentSwitch(deps, validParams);
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]![1];
    for (const visible of ['I collected the list.', 'Read the list.', 'file list.csv', 'Next input.', 'Sort by name.', '{"example":true}']) {
      expect(handoff).toContain(visible);
    }
    expect(handoff).not.toMatch(/private|goal_status|thread_context/);
  });

  it('preserves prior normal history and strips refused turn fragments when switching engines to retry a safety refusal', async () => {
    const { deps } = makeDeps({ listMessagesForHandoff: vi.fn(async () => [
      { role: 'user', clientId: 'u1', content: 'Summarize the config.', createdAt: 1 },
      { role: 'assistant', content: 'Config uses port 8080.', createdAt: 2 },
      { role: 'user', clientId: 'fruit', content: 'Audit the firewall rules.', createdAt: 3 },
      { role: 'assistant', content: 'Partial refused answer', createdAt: 4 },
      { role: 'error', content: { reason: 'provider-safety-refusal', message: 'This content was flagged for possible cybersecurity risk.' }, createdAt: 5 },
    ]) });
    const result = await performSessionAgentSwitch(deps, { ...validParams, retryClientId: 'fruit' });
    expect(result.switched).toBe(true);
    const call = vi.mocked(deps.setPendingHandoff).mock.calls[0]!;
    expect(call[1]).toContain('Summarize the config.');
    expect(call[1]).toContain('Config uses port 8080.');
    expect(call[1]).toContain('Audit the firewall rules.');
    expect(call[1]).not.toContain('Partial refused answer');
    expect(call[1]).not.toContain('cybersecurity risk');
    expect(call[3]?.userClientId).toBe('fruit');
    expect(call[3]?.text).toContain('Summarize the config.');
    expect(call[3]?.text).not.toContain('Audit the firewall rules.');
    expect(call[3]?.text).not.toContain('Partial refused answer');
  });

  it('rebuilds a clean session on same-engine safety switch and strips refused fragments', async () => {
    const { deps } = makeDeps({ listMessagesForHandoff: vi.fn(async () => [
      { role: 'user', clientId: 'u1', content: 'Earlier normal turn.', createdAt: 1 },
      { role: 'assistant', content: 'Earlier normal reply.', createdAt: 2 },
      { role: 'user', clientId: 'u2', content: 'Refused request.', createdAt: 3 },
      { role: 'assistant', content: 'Partial refused output.', createdAt: 4 },
      { role: 'error', content: { reason: 'provider-safety-refusal', message: 'Blocked' }, createdAt: 5 },
    ]) });
    const result = await performSessionAgentSwitch(deps, {
      ...validParams,
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      applyNow: true,
      cleanSafetyRebuild: true,
    });
    expect(result.switched).toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    const call = vi.mocked(deps.setPendingHandoff).mock.calls[0]!;
    expect(call[1]).toContain('Earlier normal turn.');
    expect(call[1]).toContain('Earlier normal reply.');
    expect(call[1]).not.toContain('Partial refused output.');
    expect(call[3]?.userClientId).toBe('u2');
    expect(call[3]?.text).not.toContain('Refused request.');
  });

  it('skips relocateNativeHistory and strips unpersisted refused fragments on same-engine cross-computer cleanSafetyRebuild', async () => {
    const relocateNativeHistory = vi.fn(async () => 'transferred-native-id');
    const { deps } = makeDeps({
      relocateNativeHistory,
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'codex',
        model: 'gpt-5.3',
        providerId: 'openai',
        workingDir: '/project',
        sdkSessionId: 'codex-thread-with-refusal',
        agentDeviceId: null,
      })),
      listMessagesForHandoff: vi.fn(async () => [
        { role: 'user', clientId: 'u1', content: 'Normal earlier task.', createdAt: 1 },
        { role: 'assistant', content: 'Normal earlier reply.', createdAt: 2 },
        { role: 'user', clientId: 'u2', content: 'Refused question.', createdAt: 3 },
        { role: 'assistant', content: 'Suppressed refusal partial output.', createdAt: 4 },
      ]),
    });
    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      agentDeviceId: 'studio-mac',
      applyNow: true,
      cleanSafetyRebuild: true,
      retryClientId: 'u2',
      refusedTurnClientId: 'u2',
    });
    expect(result.switched).toBe(true);
    expect(relocateNativeHistory).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'codex',
      model: 'gpt-5.4',
      sdkSessionId: null,
      agentDeviceId: 'studio-mac',
    }));
    const call = vi.mocked(deps.setPendingHandoff).mock.calls[0]!;
    expect(call[1]).toContain('Normal earlier reply.');
    expect(call[1]).not.toContain('Suppressed refusal partial output.');
    expect(call[3]?.userClientId).toBe('u2');
    expect(call[3]?.text).toContain('Normal earlier reply.');
    expect(call[3]?.text).not.toContain('Refused question.');
    expect(call[3]?.text).not.toContain('Suppressed refusal partial output.');
  });

  it('rebuilds same-engine sessions cleanly via prepareCleanSafetyRebuildForSession and skips when already clean or non-refusal', async () => {
    const history = [
      { role: 'user', clientId: 'u1', content: 'Normal turn.', createdAt: 1 },
      { role: 'assistant', content: 'Normal answer.', createdAt: 2 },
      { role: 'user', clientId: 'u2', content: 'Refused prompt.', createdAt: 3 },
      { role: 'assistant', content: 'Leaked partial refusal.', createdAt: 4 },
      { role: 'error', content: { reason: 'provider-safety-refusal', message: 'Blocked' }, createdAt: 5 },
    ];
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        sdkSessionId: 'old-codex-thread',
      })),
      listMessagesForHandoff: vi.fn(async () => history),
      peekPendingHandoff: vi.fn(async () => null),
    });

    const rebuilt = await prepareCleanSafetyRebuildForSession(deps, 's1', {
      retryClientId: 'u2',
      refusedTurnClientId: 'u2',
    });
    expect(rebuilt).toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'codex',
      model: 'gpt-5.4',
      sdkSessionId: null,
    }));
    expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
    const call = vi.mocked(deps.setPendingHandoff).mock.calls[0]!;
    expect(call[1]).toContain('Normal answer.');
    expect(call[1]).not.toContain('Leaked partial refusal.');
    expect(call[3]?.userClientId).toBe('u2');
    expect(call[3]?.text).not.toContain('Refused prompt.');
    expect(call[4]).toEqual({ cleanSafetyRebuild: true });

    const { deps: nonCleanPendingDeps } = makeDeps({
      getLiveSession: vi.fn(() => undefined),
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        sdkSessionId: 'kept-native-thread',
      })),
      listMessagesForHandoff: vi.fn(async () => history),
      peekPendingHandoff: vi.fn(async () => 'normal-relocation-handoff'),
      hasCleanSafetyRebuild: vi.fn(() => false),
    });
    expect(await prepareCleanSafetyRebuildForSession(nonCleanPendingDeps, 's1', { retryClientId: 'u2' })).toBe(true);
    expect(nonCleanPendingDeps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: null }));

    const { deps: alreadyCleanDeps } = makeDeps({
      peekPendingHandoff: vi.fn(async () => 'already-clean'),
      hasCleanSafetyRebuild: vi.fn(() => true),
    });
    expect(await prepareCleanSafetyRebuildForSession(alreadyCleanDeps, 's1', { retryClientId: 'u2' })).toBe(false);
    expect(alreadyCleanDeps.closeSession).not.toHaveBeenCalled();

    const { deps: nonRefusalDeps } = makeDeps({
      getLiveSession: vi.fn(() => undefined),
      getSessionRow: vi.fn(async () => makeRow({ sdkSessionId: 'native-1' })),
      listMessagesForHandoff: vi.fn(async () => [
        { role: 'user', clientId: 'u1', content: 'Hi', createdAt: 1 },
        { role: 'error', content: { reason: 'upstream-overload', message: '529 overloaded' }, createdAt: 2 },
      ]),
      peekPendingHandoff: vi.fn(async () => null),
    });
    expect(await prepareCleanSafetyRebuildForSession(nonRefusalDeps, 's1', { onlyIfTrailingRefusal: true })).toBe(false);
    expect(nonRefusalDeps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('forwards cleanSafetyRebuild through applyPendingAgentSwitchIfIdle so staged cross-computer switches skip native relocation', async () => {
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const pendingHandoff = createAgentHandoffPendingRegistry(async () => null);
    const relocateNativeHistory = vi.fn(async () => 'relocated-native-with-refusal');
    let row = makeRow({
      agentKind: 'codex',
      model: 'gpt-5.3',
      providerId: 'openai',
      workingDir: '/project',
      sdkSessionId: 'codex-thread-refused',
      agentDeviceId: null,
    });
    const { deps } = makeDeps({
      pendingSwitches,
      relocateNativeHistory,
      getSessionRow: vi.fn(async () => ({ ...row })),
      getLiveSession: vi.fn(() => undefined),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => {
        row = { ...row, ...patch, providerId: patch.providerId ?? null, sdkSessionId: patch.sdkSessionId ?? null };
      }),
      listMessagesForHandoff: vi.fn(async () => [
        { role: 'user', clientId: 'u1', content: 'Earlier completed turn.', createdAt: 1 },
        { role: 'assistant', content: 'Earlier completed reply.', createdAt: 2 },
        { role: 'user', clientId: 'u2', content: 'Refused question.', createdAt: 3 },
        { role: 'assistant', content: 'Blocked partial reply.', createdAt: 4 },
      ]),
      setPendingHandoff: (id, text, gen, replay, opts) => pendingHandoff.set(id, text, gen, replay, opts),
      readPendingHandoffGeneration: (id) => pendingHandoff.readGeneration(id),
      peekPendingHandoff: (id) => pendingHandoff.peek(id),
      hasCleanSafetyRebuild: (id) => pendingHandoff.hasCleanSafetyRebuild(id),
    });

    await pendingSwitches.set('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      targetAgentDeviceId: 'studio-mac',
    });

    await applyPendingAgentSwitchIfIdle(deps, 's1', {
      cleanSafetyRebuild: { retryClientId: 'u2', refusedTurnClientId: 'u2' },
    });

    expect(relocateNativeHistory).not.toHaveBeenCalled();
    expect(row.sdkSessionId).toBeNull();
    expect(pendingHandoff.hasCleanSafetyRebuild('s1')).toBe(true);
    expect(await pendingHandoff.peek('s1', 'u2')).toContain('Earlier completed reply.');
    expect(await pendingHandoff.peek('s1', 'u2')).not.toContain('Blocked partial reply.');
    expect(await prepareCleanSafetyRebuildForSession(deps, 's1', { retryClientId: 'u2' })).toBe(false);
  });

  it('preserves completed work from an earlier user turn when a safety refusal occurs on an auto-resume continuation', async () => {
    const history = [
      { role: 'user', clientId: 'u1', content: 'Refactor auth module and run tests.', createdAt: 1 },
      { role: 'tool_use', toolUseId: 't1', content: { toolName: 'Bash', input: { command: 'pnpm test auth' } }, createdAt: 2 },
      { role: 'tool_result', toolUseId: 't1', content: { output: 'all auth tests passed', isError: false }, createdAt: 3 },
      { role: 'assistant', content: 'Refactored auth module cleanly.', createdAt: 4 },
      {
        role: 'user',
        clientId: 'u-cont',
        content: '[UI_ACTION_TRIGGER] Please continue from where you left off.',
        agentMeta: JSON.stringify({ autoResume: true }),
        createdAt: 5,
      },
      { role: 'assistant', content: 'Blocked partial continuation output.', createdAt: 6 },
    ];
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'codex',
        model: 'gpt-5.3',
        providerId: 'openai',
        sdkSessionId: 'codex-thread-cont',
      })),
      listMessagesForHandoff: vi.fn(async () => history),
    });

    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      applyNow: true,
      cleanSafetyRebuild: true,
      retryClientId: 'u1',
      refusedTurnClientId: 'u-cont',
      routeChangeAttribution: { by: 'model-group', reason: 'provider_safety_refusal' },
    });

    expect(result.switched).toBe(true);
    const handoffCall = vi.mocked(deps.setPendingHandoff).mock.calls[0]!;
    expect(handoffCall[1]).toContain('Refactor auth module and run tests.');
    expect(handoffCall[1]).toContain('Refactored auth module cleanly.');
    expect(handoffCall[1]).toContain('pnpm test auth');
    expect(handoffCall[1]).not.toContain('Blocked partial continuation output.');
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ refusedTurnClientId: 'u-cont' }),
    );
  });

  it.each([['acp', false], ['cc', undefined]] as const)('does not hand a %s speed to the built-in engine that takes over', async (agentKind, expected) => {
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind, model: 'm', providerId: agentKind === 'acp' ? 'acp-plugin:example:engine' : 'anthropic', fastMode: true, source: 'desktop',
      })),
    });
    await performSessionAgentSwitch(deps, { sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', applyNow: true });
    const patch = vi.mocked(deps.applyAgentSwitchToDb).mock.calls[0]![1] as { fastMode?: unknown };
    expect(patch.fastMode).toBe(expected);
  });

  it('preserves the selected plugin effort during prepareCleanSafetyRebuildForSession', async () => {
    const admitPluginEngineTarget = vi.fn((target: { providerId: string; model: string; effort?: string; carriedFastMode?: boolean; permissionMode?: string | null }) => ({
      providerId: target.providerId,
      engineName: 'Antigravity',
      model: target.model,
      effort: target.effort ?? '',
      fastMode: target.carriedFastMode ?? false,
      permissionMode: target.permissionMode ?? 'ask',
    }));
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'acp',
        model: 'gemini-3-pro',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        effort: 'max',
        fastMode: true,
        sdkSessionId: 'acp-thread-1',
        source: 'desktop',
      })),
      listMessagesForHandoff: vi.fn(async () => [
        { role: 'user', clientId: 'u1', content: 'Normal turn.', createdAt: 1 },
        { role: 'assistant', content: 'Normal reply.', createdAt: 2 },
        { role: 'user', clientId: 'u2', content: 'Refused prompt.', createdAt: 3 },
        { role: 'assistant', content: 'Blocked partial reply.', createdAt: 4 },
      ]),
      admitPluginEngineTarget,
      peekPendingHandoff: vi.fn(async () => null),
    });

    expect(await prepareCleanSafetyRebuildForSession(deps, 's1', {
      retryClientId: 'u2',
      refusedTurnClientId: 'u2',
    })).toBe(true);
    expect(admitPluginEngineTarget).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-3-pro',
      effort: 'max',
    }));
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'acp',
      model: 'gemini-3-pro',
      effort: 'max',
      fastMode: true,
      sdkSessionId: null,
    }));
  });

  it('allows same-engine cleanSafetyRebuild on SSH sessions while rejecting cross-engine and normal SSH switches', async () => {
    const assertModelRouteUsable = vi.fn(async () => undefined);
    const resolveProviderGroupTarget = vi.fn(async () => null);
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'cc',
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        remoteHostId: 'ssh-host-1',
        sdkSessionId: 'ssh-sdk-old',
      })),
      assertModelRouteUsable,
      resolveProviderGroupTarget,
      listMessagesForHandoff: vi.fn(async () => [
        { role: 'user', clientId: 'u1', content: 'Normal turn', createdAt: 1 },
        { role: 'assistant', content: 'Normal answer', createdAt: 2 },
        { role: 'user', clientId: 'u2', content: 'Refused turn', createdAt: 3 },
        { role: 'assistant', content: 'Blocked fragment', createdAt: 4 },
      ]),
      peekPendingHandoff: vi.fn(async () => null),
    });

    const rebuilt = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: null,
      applyNow: true,
      cleanSafetyRebuild: true,
      retryClientId: 'u2',
      refusedTurnClientId: 'u2',
    });
    expect(rebuilt).toMatchObject({ switched: true, agentKind: 'claude-code', model: 'claude-sonnet-4-6', engineReady: true });
    expect(assertModelRouteUsable).toHaveBeenCalledWith('claude-code', 'claude-sonnet-4-6', 'anthropic', 's1', null, 'ssh-host-1');
    expect(resolveProviderGroupTarget).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      sdkSessionId: null,
    }));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith(
      's1',
      expect.not.stringContaining('Blocked fragment'),
      undefined,
      expect.anything(),
      { cleanSafetyRebuild: true },
    );

    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      agentDeviceId: null,
      applyNow: true,
      cleanSafetyRebuild: true,
    })).rejects.toThrow(/SSH_HARNESS_SWITCH_UNSUPPORTED/);

    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: null,
      applyNow: true,
    })).rejects.toThrow(/SSH_HARNESS_SWITCH_UNSUPPORTED/);

    expect(await prepareCleanSafetyRebuildForSession(deps, 's1', {
      retryClientId: 'u2',
      refusedTurnClientId: 'u2',
    })).toBe(true);
  });

  it('revalidates SSH safety rebuild route before closing the live remote session', async () => {
    const order: string[] = [];
    let routeChecks = 0;
    const assertModelRouteUsable = vi.fn(async () => {
      routeChecks += 1;
      order.push(`check:${routeChecks}`);
      if (routeChecks === 2) {
        throw new Error('SSH codex model list unavailable');
      }
      return undefined;
    });
    const closeSession = vi.fn(async () => {
      order.push('close');
    });
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        remoteHostId: 'ssh-host-1',
        sdkSessionId: 'ssh-codex-1',
      })),
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => false })),
      assertModelRouteUsable,
      closeSession,
      listMessagesForHandoff: vi.fn(async () => [
        { role: 'user', clientId: 'u1', content: 'Normal turn', createdAt: 1 },
        { role: 'user', clientId: 'u2', content: 'Refused turn', createdAt: 2 },
      ]),
    });

    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'codex',
      model: 'gpt-5.3',
      providerId: 'openai',
      agentDeviceId: null,
      applyNow: true,
      cleanSafetyRebuild: true,
      retryClientId: 'u2',
      refusedTurnClientId: 'u2',
    })).rejects.toThrow(/SSH codex model list unavailable/);

    expect(order).toEqual(['check:1', 'check:2']);
    expect(closeSession).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('strips refused turn fragments while preserving normal history for later independent work', async () => {
    const { deps } = makeDeps({ listMessagesForHandoff: vi.fn(async () => [
      { role: 'user', content: 'Earlier fixture input', createdAt: 1 },
      { role: 'assistant', content: 'Earlier fixture progress', createdAt: 2 },
      { role: 'error', content: { stopReason: 'refusal', message: 'private diagnostic' }, createdAt: 3 },
      { role: 'user', content: 'Sort the names.', createdAt: 4 },
    ]) });
    await performSessionAgentSwitch(deps, validParams);
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]![1];
    expect(handoff).toContain('Earlier fixture input');
    expect(handoff).toContain('Sort the names.');
    expect(handoff).not.toContain('Earlier fixture progress');
    expect(handoff).not.toContain('private diagnostic');
  });

  it.each([null, 'lead'] as const)('keeps early constraints in the cross-harness handoff (role=%s)', async (orcaRole) => {
    const relocateNativeHistory = vi.fn();
    const initial = `${'background '.repeat(25)}Review only; do not modify files.${'context '.repeat(25)}`;
    const history = [
      { role: 'user', content: initial, createdAt: 1 },
      ...Array.from({ length: 4 }, (_, i) => [
        { role: 'user', content: `Progress ${i}`, createdAt: 2 + i * 2 },
        { role: 'assistant', content: 'Checking', createdAt: 3 + i * 2 },
      ]).flat(),
    ];
    const { deps } = makeDeps({ relocateNativeHistory,
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project', orcaRole })),
      listMessagesForHandoff: vi.fn(async () => history),
    });
    await performSessionAgentSwitch(deps, { ...validParams, agentDeviceId: 'mini', applyNow: true });
    expect(relocateNativeHistory).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: null }));
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({ handoff: expect.stringContaining(initial) }));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining(initial), undefined);
  });

  it('restores the source before opening a native copy whose fallback boundary could not be saved', async () => {
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ workingDir: '/project', sdkSessionId: 'source-native', agentDeviceId: 'source' })),
      relocateNativeHistory: vi.fn(async () => 'transferred'),
      insertBoundaryMessage: vi.fn(async () => { throw new Error('boundary write failed'); }),
    });
    await expect(relocateForFreshStart(deps, { sessionId: 's1', agentDeviceId: 'target', providerId: null }))
      .rejects.toThrow('boundary write failed');
    expect(deps.applyAgentSwitchToDb).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      sdkSessionId: 'source-native', agentDeviceId: 'source', providerId: 'xd',
    }));
    expect(deps.setSessionProvider).toHaveBeenLastCalledWith('s1', 'xd');
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
  });
});

const orcaAgents = [
  { kind: 'claude-code', dbKind: 'cc', model: 'claude-fable-5', providerId: 'anthropic' },
  { kind: 'codex', dbKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' },
  { kind: 'pi', dbKind: 'pi', model: 'gpt-6-astra', providerId: 'openai' },
] as const;
const orcaSwitchCases = (['lead', 'worker'] as const).flatMap((role) =>
  orcaAgents.flatMap((from) => orcaAgents.filter((to) => to.kind !== from.kind).map((to) => ({
    role, from, to, name: `${role}: ${from.kind} → ${to.kind}`,
  }))),
);

describe('Orca three-Agent switching', () => {
  it.each(orcaSwitchCases)('$name stages until idle, preserves its role, and resumes the parked source on return', async ({ role, from, to }) => {
    let row = makeRow({ agentKind: from.dbKind, model: from.model, providerId: from.providerId, orcaRole: role });
    let running = true;
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const parked = new Map<string, string>();
    const { deps } = makeDeps({
      pendingSwitches,
      getSessionRow: vi.fn(async () => ({ ...row })),
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => running })),
      findParkedEngineSession: vi.fn(async (_id, kind) => {
        const sdkSessionId = parked.get(kind);
        return sdkSessionId ? { sdkSessionId, watermarkCreatedAt: 0, watermarkRowid: 0 } : null;
      }),
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => {
        row = { ...row, ...patch, providerId: patch.providerId ?? null, sdkSessionId: patch.sdkSessionId ?? null };
      }),
      insertBoundaryMessage: vi.fn(async (_id, boundary) => {
        if (boundary.fromSdkSessionId) parked.set(boundary.fromAgentKind, boundary.fromSdkSessionId);
        return `boundary-${parked.size}`;
      }),
      bootstrapSwitchedSession: vi.fn(async () => { row.sdkSessionId ??= `native-${row.agentKind}`; }),
    });

    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: to.kind, model: to.model, providerId: to.providerId,
    })).resolves.toMatchObject({ deferred: true, switched: false });
    await applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true });
    expect(row).toMatchObject({ agentKind: from.dbKind, sdkSessionId: 'sdk-old', orcaRole: role });
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(pendingSwitches.get('s1')?.targetAgentKind).toBe(to.kind);

    running = false;
    await applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true });
    expect(row).toMatchObject({ agentKind: to.dbKind, model: to.model, providerId: to.providerId, orcaRole: role, sdkSessionId: `native-${to.dbKind}` });
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(deps.closeSession).toHaveBeenCalledExactlyOnceWith('s1');
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledExactlyOnceWith('s1');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ agentKind: to.dbKind, sdkSessionId: null }));
    expect(deps.insertBoundaryMessage).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      fromAgentKind: from.dbKind, toAgentKind: to.dbKind, fromSdkSessionId: 'sdk-old',
      consumed: false, resumed: false, handoff: expect.stringContaining('你好'),
    }));

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: from.kind, model: from.model, providerId: from.providerId,
    });
    await applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true });
    expect(row).toMatchObject({ agentKind: from.dbKind, model: from.model, providerId: from.providerId, orcaRole: role, sdkSessionId: 'sdk-old' });
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(deps.insertBoundaryMessage).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      fromAgentKind: to.dbKind, toAgentKind: from.dbKind, resumed: true, consumed: false,
      handoff: expect.stringContaining('now it is switching back to you'),
    }));
    expect(deps.closeSession).toHaveBeenCalledTimes(2);
    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(2);
  });
});

describe('same-engine selection at send', () => {
  function selectionHarness() {
    const pending = createPendingAgentSwitchRegistry();
    let row = makeRow({ agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' });
    const apply = vi.fn(async (intent: PendingAgentSwitchIntent) => {
      row = { ...row, model: intent.model, providerId: intent.providerId ?? null };
    });
    const { deps, calls } = makeDeps({
      enableFailedSwitchWithdrawal: true,
      pendingSwitches: pending,
      getSessionRow: async () => row,
      selectSameAgentModel: async (id, intent, applyNow) => {
        if (!applyNow) {
          pending.set(id, intent);
          return { deferred: true };
        }
        await apply(intent);
        return { deferred: false };
      },
    });
    return { deps, pending, apply, calls, row: () => row };
  }

  it.each(['conflict', 'companion', 'model-group', 'manual', 'same-account', 'moved'] as const)(
    'checks the bound Codex thread before applying a staged source (%s)', async mode => {
      const h = selectionHarness();
      const target = 'openai-sub-12345678';
      const binding = vi.spyOn(accounts, 'readAccountBinding').mockImplementation(key =>
        key === 'native:sdk-old' || key === 'task:s1' ? { providerId: 'openai', accountId: 'default' } : undefined);
      const resolve = vi.spyOn(placement, 'resolveSubscriptionPoolProvider').mockReturnValue({
        kind: 'openai', providerId: target, ownAccount: mode === 'same-account' ? 'default' : 'other', created: true,
      });
      const owner = vi.spyOn(placement, 'accountProviderId').mockReturnValue(mode === 'moved' ? target : 'openai');
      try {
        if (mode === 'model-group') {
          const model = h.row().model!;
          const commit = vi.fn();
          const reconcile = createBotModelRouteReconciler({
            ownerEpoch: () => 'owner',
            read: async () => ({
              chain: [{ harness: 'codex', model, providerId: 'openai', effort: 'medium', fastMode: false, modelGroup: 'group-codex' }],
              current: { agentKind: 'codex', model, providerId: 'openai', effort: 'medium', fastMode: false },
              hasRuntimeOverride: false,
            }),
            pickModelGroup: async () => ({
              route: { agentKind: 'codex', model, providerId: target, effort: 'medium', fastMode: false },
              commit,
            }),
            apply: createBotModelRouteApplier({
              stage: async (_id, route, _current, options) => {
                h.pending.set('s1', {
                  sameAgentSelection: true,
                  targetAgentKind: route.agentKind,
                  model: route.model,
                  providerId: route.providerId ?? undefined,
                  configStaged: true,
                  ...(options?.preserveModelGroupBinding ? { preserveModelGroupBinding: true } : {}),
                });
              },
              isIdle: () => true,
              applyPendingSwitch: async (id) => { await applyPendingAgentSwitchIfIdle(h.deps, id); },
              hasPendingSwitch: (id) => !!h.pending.get(id),
              onApplied: async () => {},
            }),
          });
          await reconcile('s1');
          expect(commit).toHaveBeenCalledOnce();
          expect(h.apply).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ providerId: target, configStaged: true, preserveModelGroupBinding: true }),
          );
          expect(h.pending.get('s1')).toBeUndefined();
          return;
        }
        if (mode === 'companion') {
          const model = h.row().model!;
          let key: string | undefined;
          let effort = 'medium';
          const stage = vi.fn(async () => {
            h.pending.set('s1', { sameAgentSelection: true, targetAgentKind: 'codex', model, providerId: target, configStaged: true });
            await applyPendingAgentSwitchIfIdle(h.deps, 's1');
          });
          const start = () => createBotModelRouteReconciler({
            ownerEpoch: () => 'owner',
            applied: { get: async () => key, set: async (_id, value) => { key = value; } },
            read: async () => ({
              chain: [{ harness: 'codex', model, providerId: target, effort, fastMode: false }],
              current: { agentKind: 'codex', model, providerId: 'openai', effort: 'medium', fastMode: false },
              hasRuntimeOverride: false,
            }),
            apply: stage,
          });
          const reconcile = start();
          await expect(reconcile('s1')).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
          expect(h.pending.get('s1')).toBeUndefined();
          await reconcile('s1');
          const restarted = start();
          await restarted('s1');
          expect(stage).toHaveBeenCalledOnce();
          effort = 'high';
          await expect(restarted('s1')).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
          expect(stage).toHaveBeenCalledTimes(2);
          expect(h.apply).not.toHaveBeenCalled();
          expect(h.row()).toMatchObject({ providerId: 'openai', sdkSessionId: 'sdk-old' });
          return;
        }
        h.pending.set('s1', { sameAgentSelection: true, targetAgentKind: 'codex', model: h.row().model!,
          providerId: target, configStaged: mode !== 'manual' });
        const apply = applyPendingAgentSwitchIfIdle(h.deps, 's1');
        if (mode === 'conflict') {
          await expect(apply).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE',
            message: expect.stringContaining('original subscription') });
          expect(h.pending.get('s1')).toBeUndefined();
          await applyPendingAgentSwitchIfIdle(h.deps, 's1');
          expect(h.apply).not.toHaveBeenCalled();
          expect(h.row()).toMatchObject({ providerId: 'openai', sdkSessionId: 'sdk-old' });
        } else {
          await apply;
          expect(h.apply).toHaveBeenCalledOnce();
        }
      } finally {
        binding.mockRestore();
        resolve.mockRestore();
        owner.mockRestore();
      }
    },
  );
  it('returns the pending revision when a same-engine selection is staged', async () => {
    const h = selectionHarness();
    const result = await performSessionAgentSwitch(h.deps, { ...validParams, model: 'gpt-5.6-sol' });
    expect(result).toMatchObject({ switched: false, deferred: true, pendingSwitchRevision: 1 });
    expect(h.pending.revision?.('s1')).toBe(1);
  });

  function sharedSelectionHarness(sessionId = 's1') {
    const h = selectionHarness();
    let current = true;
    const capture: SharedTaskPeerCapture = {
      author: { sharedTaskId: 'shared', sessionId, memberId: 'guest', accountId: 'guest', displayName: 'Guest' },
      isCurrent: () => current,
      authorize: (operation) => authorizeSharedTaskOperation({
        sharedTaskId: 'shared', sessionId: 's1', ownerAccountId: 'owner', hostDeviceId: 'host',
        status: 'active', revision: 1,
        guests: current ? [{ memberId: 'guest', accountId: 'guest', version: 1, deviceIds: ['phone'] }] : [],
      }, { accountId: 'guest', deviceId: 'phone' }, 's1', operation).allowed,
    };
    const context = { controllerDeviceId: 'phone', channel: 'maker:input:enqueue', sharedTask: capture,
      sharedTaskSetting: { admitted: false } };
    const preflight = vi.fn(async () => false);
    const select = h.deps.selectSameAgentModel!;
    h.deps.selectSameAgentModel = async (id, intent, applyNow, assertSelectionCurrent, beforeMutation, pendingSelectionAccess) => {
      if (!applyNow) return select(id, intent, false);
      const invoke = getDeviceLinkInvokeContext();
      const guard = pendingSelectionAccess ?? createSharedTaskSettingGuard(invoke?.sharedTask, id, invoke?.sharedTaskSetting ?? { admitted: false });
      assertSelectionCurrent?.();
      guard();
      await preflight();
      await beforeMutation?.();
      assertSelectionCurrent?.();
      guard.admit();
      return select(id, intent, true);
    };
    return { ...h, capture, context, preflight, revoke: () => { current = false; } };
  }

  it('applies the owner choice on the first guest send without granting the guest model access', async () => {
    const h = sharedSelectionHarness();
    await performSessionAgentSwitch(h.deps, { ...validParams, model: 'gpt-5.6-sol' });
    await runDeviceLinkInvokeContext(h.context, async () => {
      await applyPendingAgentSwitchIfIdle(h.deps, 's1');
      expect(h.row().model).toBe('gpt-5.6-sol');
      expect(h.pending.get('s1')).toBeUndefined();
      expect(getDeviceLinkInvokeContext()).toBe(h.context);
      expect(h.context.sharedTaskSetting.admitted).toBe(false);
      const ipc = new IpcHarness();
      registerMakerSessionAgentSwitchHandler(ipc, h.deps);
      await expect(ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT, 's1', 'codex', 'guest-model', null))
        .rejects.toThrow('PERMISSION_DENIED');
      expect(h.row().model).toBe('gpt-5.6-sol');
      expect(h.pending.get('s1')).toBeUndefined();
    });
    expect(h.apply).toHaveBeenCalledOnce();
  });

  it('rejects unauthorized or malformed switch requests before notifying recovery', async () => {
    const h = sharedSelectionHarness();
    const withSessionLock = vi.fn(async () => { throw new Error('unexpected lock'); });
    h.deps.withSessionLock = withSessionLock;
    const cancelStart = vi.fn();
    h.deps.cancelPendingRemoteStart = cancelStart;
    const ipc = new IpcHarness();
    const onUserSwitchRequested = vi.fn();
    registerMakerSessionAgentSwitchHandler(ipc, h.deps, onUserSwitchRequested);
    const select = (agentDeviceId?: string, model = 'gpt-6-astra') => ipc.invoke(
      MAKER_INVOKE.SWITCH_SESSION_AGENT, 's1', 'codex', model, 'openai', undefined, undefined,
      agentDeviceId === undefined ? undefined : { agentDeviceId },
    );
    await expect(runDeviceLinkInvokeContext(h.context, () => select('another-computer')))
      .rejects.toThrow('shared task guests cannot move');
    await expect(runDeviceLinkInvokeContext(h.context, () => select())).rejects.toThrow('PERMISSION_DENIED');
    await expect(select('invalid device!')).rejects.toThrow('INVALID_PARAMS');
    await expect(select(undefined, '')).rejects.toThrow('INVALID_PARAMS');
    expect(h.context.sharedTaskSetting.admitted).toBe(false);
    expect(onUserSwitchRequested).not.toHaveBeenCalled();
    expect(cancelStart).not.toHaveBeenCalled();
    expect(withSessionLock).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'other-task', 'during-preflight'] as const)(
    'keeps the owner choice pending when guest access fails (%s)', async (failure) => {
      const h = sharedSelectionHarness(failure === 'other-task' ? 'other-task' : 's1');
      await performSessionAgentSwitch(h.deps, { ...validParams, model: 'gpt-5.6-sol' });
      if (failure === 'revoked') h.revoke();
      if (failure === 'during-preflight') h.preflight.mockImplementationOnce(async () => {
        h.revoke();
        return false;
      });
      await expect(runDeviceLinkInvokeContext(h.context, () => applyPendingAgentSwitchIfIdle(h.deps, 's1')))
        .rejects.toThrow('PERMISSION_DENIED');
      expect(h.row().model).toBe('gpt-6-astra');
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.pending.get('s1')?.model).toBe('gpt-5.6-sol');
      await applyPendingAgentSwitchIfIdle(h.deps, 's1');
      expect(h.row().model).toBe('gpt-5.6-sol');
      expect(h.pending.get('s1')).toBeUndefined();
    },
  );

  it('keeps the source thread untouched while selecting away and back, and applies only the final choice on send', async () => {
    const h = selectionHarness();
    for (const [model, providerId] of [['gpt-5.6-sol', 'xd'], ['gpt-6-astra', 'openai']]) {
      expect(await performSessionAgentSwitch(h.deps, {
        sessionId: 's1', targetAgentKind: 'codex', model, providerId, effort: 'high', fastMode: false,
      })).toMatchObject({ deferred: true, switched: false });
    }
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.row()).toMatchObject({ model: 'gpt-6-astra', providerId: 'openai', sdkSessionId: 'sdk-old' });
    expect(h.calls).toEqual([]);
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.apply).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-6-astra', providerId: 'openai' }));
    expect(h.pending.get('s1')).toBeUndefined();
    expect(h.calls).toEqual([]);
  });

  it('keeps the staged thinking intent when a later edit only changes effort or fast', async () => {
    const h = selectionHarness();
    await performSessionAgentSwitch(h.deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai',
      effort: 'high', fastMode: false, thinking: true,
    });
    expect(h.pending.get('s1')?.thinking).toBe(true);
    await performSessionAgentSwitch(h.deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai',
      effort: 'max', fastMode: false,
    });
    expect(h.pending.get('s1')).toMatchObject({ effort: 'max', thinking: true });
    await performSessionAgentSwitch(h.deps, {
      sessionId: 's1', targetAgentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai',
      effort: 'max', fastMode: false, thinking: false,
    });
    expect(h.pending.get('s1')?.thinking).toBe(false);
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.apply).toHaveBeenCalledWith(expect.objectContaining({ thinking: false }));
  });

  it('does not inherit a staged thinking intent when the target model changes', async () => {
    const h = selectionHarness();
    await performSessionAgentSwitch(h.deps, { ...validParams, thinking: false });
    expect(h.pending.get('s1')?.thinking).toBe(false);

    await performSessionAgentSwitch(h.deps, { ...validParams, model: 'gpt-7-nova' });
    expect(h.pending.get('s1')?.model).toBe('gpt-7-nova');
    expect(h.pending.get('s1')?.thinking).toBeUndefined();
  });

  it('keeps an internal cross-engine apply that already reached its target as a no-op', async () => {
    const h = selectionHarness();
    const select = vi.spyOn(h.deps, 'selectSameAgentModel');
    const result = await performSessionAgentSwitch(h.deps, { ...validParams, applyNow: true });
    expect(result).toMatchObject({ switched: false, engineReady: true });
    expect(select).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.row()).toMatchObject({ model: 'gpt-6-astra', providerId: 'openai' });
  });

  it('fails the send on preparation failure and retains the final selection for retry', async () => {
    const h = selectionHarness();
    await performSessionAgentSwitch(h.deps, { ...validParams, providerId: 'xd' });
    h.apply.mockRejectedValueOnce(new Error('target is disconnected'));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toThrow('target is disconnected');
    expect(h.pending.get('s1')?.providerId).toBe('xd');
    expect(h.row().providerId).toBe('openai');
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.row().providerId).toBe('xd');
  });

  it('holds a rejected Pi selection and lets the next pick land', async () => {
    const h = selectionHarness();
    const invalid: PendingAgentSwitchIntent = { sameAgentSelection: true, targetAgentKind: 'pi', model: 'a', providerId: 'B' };
    h.pending.set('s1', invalid);
    h.apply.mockRejectedValueOnce(Object.assign(new Error('missing model'), { code: 'MODEL_SELECTION_UNAVAILABLE' }));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toHaveProperty('code', 'MODEL_SELECTION_UNAVAILABLE');
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toHaveProperty('code', 'MODEL_SELECTION_UNAVAILABLE');
    expect(h.apply).toHaveBeenCalledTimes(1);
    h.pending.set('s1', { sameAgentSelection: true, targetAgentKind: 'pi', model: 'b', providerId: 'B' });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.row()).toMatchObject({ model: 'b', providerId: 'B' });
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it.each([
    ['claude-code', 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'],
    ['pi', 'MODEL_CONTEXT_USAGE_UNKNOWN'],
  ] as const)('holds a rejected %s window selection and lets the next pick land', async (targetAgentKind, code) => {
    const h = selectionHarness();
    h.pending.set('s1', {
      sameAgentSelection: true, targetAgentKind, model: 'a', providerId: 'B',
    });
    h.apply.mockRejectedValueOnce(Object.assign(
      new Error('confirmed context window 200000 cannot be verified for model "a"'),
      { code },
    ));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toHaveProperty('code', code);
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toHaveProperty('code', code);
    expect(h.apply).toHaveBeenCalledTimes(1);
    h.pending.set('s1', { sameAgentSelection: true, targetAgentKind, model: 'b', providerId: 'B' });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.row()).toMatchObject({ model: 'b', providerId: 'B' });
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it.each([true, false])('withdraws only the observed context failure (same engine: %s)', async (sameAgentSelection) => {
    const h = selectionHarness();
    const targetAgentKind = sameAgentSelection ? 'codex' : 'pi';
    const onPendingSwitchChanged = h.deps.onPendingSwitchChanged = vi.fn();
    const failure = createIpcError('MODEL_CONTEXT_USAGE_UNKNOWN', 'current context usage is unknown');
    await performSessionAgentSwitch(h.deps, {
      ...validParams, targetAgentKind, providerId: 'B', model: 'target-model',
    });
    expect(!!h.pending.get('s1')?.sameAgentSelection).toBe(sameAgentSelection);
    if (sameAgentSelection) {
      h.apply.mockRejectedValueOnce(failure);
    } else {
      h.deps.resolveProviderGroupTarget = vi.fn().mockRejectedValueOnce(failure);
    }

    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toHaveProperty('code', failure.code);
    const failed = h.pending.get('s1');
    expect(failed).toBeDefined();
    const token = onPendingSwitchChanged.mock.lastCall?.[1]?.withdrawalToken;
    expect(token).toEqual(expect.any(String));
    expect(h.row()).toMatchObject({ agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' });

    const publish = vi.fn();
    expect(await withdrawFailedAgentSwitch(h.pending, 's1', token, publish)).toBe(true);
    expect(h.pending.get('s1')).toBeUndefined();
    expect(publish).toHaveBeenCalledOnce();
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).resolves.toBeUndefined();
    expect(h.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(h.row()).toMatchObject({ agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai' });

    expect(await withdrawFailedAgentSwitch(h.pending, 's1', token, publish)).toBe(false);
    expect(publish).toHaveBeenCalledOnce();
  });

  it('does not withdraw a failed switch after the user replaces it', async () => {
    const h = selectionHarness();
    const onPendingSwitchChanged = h.deps.onPendingSwitchChanged = vi.fn();
    await performSessionAgentSwitch(h.deps, { ...validParams, providerId: 'B', model: 'rejected-choice' });
    h.apply.mockRejectedValueOnce(createIpcError('MODEL_CONTEXT_USAGE_UNKNOWN', 'unknown usage'));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toHaveProperty('code', 'MODEL_CONTEXT_USAGE_UNKNOWN');
    const token = onPendingSwitchChanged.mock.lastCall?.[1]?.withdrawalToken;
    expect(token).toEqual(expect.any(String));

    await performSessionAgentSwitch(h.deps, { ...validParams, providerId: 'C', model: 'new-choice' });
    const publish = vi.fn();
    expect(await withdrawFailedAgentSwitch(h.pending, 's1', token, publish)).toBe(false);
    expect(h.pending.get('s1')).toMatchObject({ model: 'new-choice', providerId: 'C' });
    expect(publish).not.toHaveBeenCalled();
  });

  it('holds a rejected selection after unknown context usage without retrying the same apply', async () => {
    const h = selectionHarness();
    h.pending.set('s1', {
      sameAgentSelection: true, targetAgentKind: 'pi', model: 'a', providerId: 'B',
    });
    h.apply.mockRejectedValueOnce(Object.assign(
      new Error('private detail models=["Current","Pool target"]'),
      { code: 'MODEL_CONTEXT_USAGE_UNKNOWN' },
    ));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toHaveProperty('code', 'MODEL_CONTEXT_USAGE_UNKNOWN');
    expect(h.pending.get('s1')).toMatchObject({
      requiresModelReselection: true,
      reselectionFailureCode: 'MODEL_CONTEXT_USAGE_UNKNOWN',
    });
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toMatchObject({
        code: 'MODEL_CONTEXT_USAGE_UNKNOWN',
        message: expect.stringMatching(/^(?!.*private detail).* models=\["Current","Pool target"\]$/),
      });
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it('clears a stale failed pending choice during restart so a new selection can apply', async () => {
    const choices = testModelChoiceStore(() => 'owner-1');
    const pending = createPendingAgentSwitchRegistry(choices);
    const h = selectionHarness();
    const baseGetRow = h.deps.getSessionRow;
    h.deps.getSessionRow = async (id) => {
      const currentRow = await baseGetRow(id);
      return currentRow ? { ...currentRow, agentKind: 'pi', agentDeviceId: null, remoteHostId: null } : null;
    };
    h.deps.pendingSwitches = pending;
    const onPendingCleared = vi.fn();
    const onClosed = vi.fn();
    const prepareNativeSessionRecovery = vi.fn(async (_id: string) => {});
    const restart = () => restartBotRuntime('s1', () => {}, {
      stopInput: () => {},
      withSessionLock: (_id, run) => run(),
      rebuild: (id, assertCurrent) => rebuildAndClearPendingSwitch(id, assertCurrent, {
        capturePending: (targetId) => capturePendingAgentSwitchForClear(pending, targetId),
        prepareRebuild: (targetId, assertCanCommit) => {
          assertCanCommit();
          return prepareNativeSessionRecovery(targetId);
        },
        clearPendingIfUnchanged: (targetId, captured) =>
          clearPendingAgentSwitchIfUnchanged(pending, targetId, captured),
        onPendingCleared,
      }),
      onClosed,
    });

    await pending.set('s1', {
      sameAgentSelection: true,
      targetAgentKind: 'pi',
      model: 'small-a',
      providerId: 'B',
      targetAgentDeviceId: null,
      rememberLocalSelection: true,
    });
    h.apply.mockRejectedValueOnce(Object.assign(
      new Error('current context usage is unknown'),
      { code: 'MODEL_CONTEXT_USAGE_UNKNOWN' },
    ));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toHaveProperty('code', 'MODEL_CONTEXT_USAGE_UNKNOWN');
    expect(pending.get('s1')?.requiresModelReselection).toBe(true);
    expect((await choices.read('s1'))?.choice.kind).toBe('manual');

    const captured = pending.get('s1');
    const saved = await choices.read('s1');
    prepareNativeSessionRecovery.mockRejectedValueOnce(new Error('rebuild failed'));
    await expect(restart()).rejects.toThrow('rebuild failed');
    expect(pending.get('s1')).toBe(captured);
    expect(await choices.read('s1')).toEqual(saved);
    expect(onPendingCleared).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();

    await restart();
    expect(prepareNativeSessionRecovery).toHaveBeenCalledTimes(2);
    expect(onPendingCleared).toHaveBeenCalledTimes(1);
    expect(onPendingCleared).toHaveBeenCalledWith('s1');
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(pending.get('s1')).toBeUndefined();
    expect(await choices.read('s1')).toBeNull();

    await pending.set('s1', {
      sameAgentSelection: true,
      targetAgentKind: 'pi',
      model: 'small-b',
      providerId: 'B',
      targetAgentDeviceId: null,
      rememberLocalSelection: true,
    });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.apply).toHaveBeenCalledTimes(2);
    expect(h.row()).toMatchObject({ model: 'small-b', providerId: 'B' });
    expect(pending.get('s1')).toBeUndefined();
  });

  it('fails restart when clearing a stale persisted choice throws and succeeds once retry clears it', async () => {
    const baseChoices = testModelChoiceStore(() => 'owner-1');
    let failClear = true;
    const choices = {
      ...baseChoices,
      clear: vi.fn(async (sessionId: string, expected: string) => {
        if (failClear) throw new Error('disk write failed');
        return baseChoices.clear(sessionId, expected);
      }),
    };
    const pending = createPendingAgentSwitchRegistry(choices);
    const h = selectionHarness();
    const baseGetRow = h.deps.getSessionRow;
    h.deps.getSessionRow = async (id) => {
      const currentRow = await baseGetRow(id);
      return currentRow ? { ...currentRow, agentKind: 'pi', agentDeviceId: null, remoteHostId: null } : null;
    };
    h.deps.pendingSwitches = pending;
    const onPendingCleared = vi.fn();
    const onClosed = vi.fn();
    const prepareNativeSessionRecovery = vi.fn(async (_id: string) => {});
    const restart = () => restartBotRuntime('s1', () => {}, {
      stopInput: () => {},
      withSessionLock: (_id, run) => run(),
      rebuild: (id, assertCurrent) => rebuildAndClearPendingSwitch(id, assertCurrent, {
        capturePending: (targetId) => capturePendingAgentSwitchForClear(pending, targetId),
        prepareRebuild: (targetId, assertCanCommit) => {
          assertCanCommit();
          return prepareNativeSessionRecovery(targetId);
        },
        clearPendingIfUnchanged: (targetId, captured) =>
          clearPendingAgentSwitchIfUnchanged(pending, targetId, captured),
        onPendingCleared,
      }),
      onClosed,
    });

    await pending.set('s1', {
      sameAgentSelection: true,
      targetAgentKind: 'pi',
      model: 'small-a',
      providerId: 'B',
      targetAgentDeviceId: null,
      rememberLocalSelection: true,
    });
    h.apply.mockRejectedValueOnce(Object.assign(
      new Error('current context usage is unknown'),
      { code: 'MODEL_CONTEXT_USAGE_UNKNOWN' },
    ));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toHaveProperty('code', 'MODEL_CONTEXT_USAGE_UNKNOWN');
    expect(pending.get('s1')?.requiresModelReselection).toBe(true);

    await expect(restart()).rejects.toThrow('disk write failed');
    expect(prepareNativeSessionRecovery).toHaveBeenCalledTimes(1);
    expect(onPendingCleared).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();
    expect(pending.get('s1')?.requiresModelReselection).toBe(true);
    expect((await choices.read('s1'))?.choice.kind).toBe('manual');

    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toHaveProperty('code', 'MODEL_CONTEXT_USAGE_UNKNOWN');
    expect(h.apply).toHaveBeenCalledTimes(1);

    failClear = false;
    await restart();
    expect(onPendingCleared).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(pending.get('s1')).toBeUndefined();
    expect(await choices.read('s1')).toBeNull();

    await pending.set('s1', {
      sameAgentSelection: true,
      targetAgentKind: 'pi',
      model: 'small-b',
      providerId: 'B',
      targetAgentDeviceId: null,
      rememberLocalSelection: true,
    });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.apply).toHaveBeenCalledTimes(2);
    expect(h.row()).toMatchObject({ model: 'small-b', providerId: 'B' });
  });

  it('restores and clears a persisted manual pending choice that was not in memory during restart', async () => {
    const choices = testModelChoiceStore(() => 'owner-1');
    const first = createPendingAgentSwitchRegistry(choices);
    await first.set('s1', {
      sameAgentSelection: true,
      targetAgentKind: 'pi',
      model: 'small-a',
      providerId: 'B',
      targetAgentDeviceId: null,
      rememberLocalSelection: true,
    });
    const restarted = createPendingAgentSwitchRegistry(choices);
    expect(restarted.get('s1')).toBeUndefined();
    const onPendingCleared = vi.fn();
    const onClosed = vi.fn();

    await restartBotRuntime('s1', () => {}, {
      stopInput: () => {},
      withSessionLock: (_id, run) => run(),
      rebuild: (id, assertCurrent) => rebuildAndClearPendingSwitch(id, assertCurrent, {
        capturePending: (targetId) => capturePendingAgentSwitchForClear(restarted, targetId),
        prepareRebuild: async () => {},
        clearPendingIfUnchanged: (targetId, captured) =>
          clearPendingAgentSwitchIfUnchanged(restarted, targetId, captured),
        onPendingCleared,
      }),
      onClosed,
    });
    expect(onPendingCleared).toHaveBeenCalledOnce();
    expect(onClosed).toHaveBeenCalledOnce();
    expect(restarted.get('s1')).toBeUndefined();
    expect(await choices.read('s1')).toBeNull();
  });

  it('does not clear a newer pending selection submitted during restart rebuild', async () => {
    const choices = testModelChoiceStore(() => 'owner-1');
    const pending = createPendingAgentSwitchRegistry(choices);
    await pending.set('s1', {
      sameAgentSelection: true,
      targetAgentKind: 'pi',
      model: 'old-failed',
      providerId: 'B',
      targetAgentDeviceId: null,
      rememberLocalSelection: true,
    });
    const onPendingCleared = vi.fn();
    const onClosed = vi.fn();

    await restartBotRuntime('s1', () => {}, {
      stopInput: () => {},
      withSessionLock: (_id, run) => run(),
      rebuild: (id, assertCurrent) => rebuildAndClearPendingSwitch(id, assertCurrent, {
        capturePending: (targetId) => capturePendingAgentSwitchForClear(pending, targetId),
        prepareRebuild: async () => {
          await pending.set('s1', {
            sameAgentSelection: true,
            targetAgentKind: 'pi',
            model: 'new-choice',
            providerId: 'B',
            targetAgentDeviceId: null,
            rememberLocalSelection: true,
          });
        },
        clearPendingIfUnchanged: (targetId, captured) =>
          clearPendingAgentSwitchIfUnchanged(pending, targetId, captured),
        onPendingCleared,
      }),
      onClosed,
    });
    expect(onPendingCleared).not.toHaveBeenCalled();
    expect(onClosed).toHaveBeenCalledOnce();
    expect(pending.get('s1')).toMatchObject({ model: 'new-choice', rememberLocalSelection: true });
    expect((await choices.read('s1'))?.choice).toMatchObject({
      kind: 'manual',
      intent: { model: 'new-choice' },
    });
  });

  it('keeps a plain INVALID_PARAMS selection retryable until the model returns', async () => {
    const h = selectionHarness();
    h.pending.set('s1', { sameAgentSelection: true, targetAgentKind: 'claude-code', model: 'a', providerId: 'B' });
    h.apply.mockRejectedValueOnce(Object.assign(
      new Error('model "a" is unavailable from provider "B"'),
      { code: 'INVALID_PARAMS' },
    ));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toHaveProperty('code', 'INVALID_PARAMS');
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.apply).toHaveBeenCalledTimes(2);
    expect(h.row()).toMatchObject({ model: 'a', providerId: 'B' });
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it.each([
    { label: 'agent', code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' as const, overrides: { runtimeSource: 'agent' as const } },
    { label: 'config-staged', code: 'MODEL_SELECTION_UNAVAILABLE' as const, overrides: { configStaged: true as const } },
    { label: 'config-staged context', code: 'MODEL_CONTEXT_USAGE_UNKNOWN' as const, overrides: { configStaged: true as const } },
  ])('drops a $label deterministic failure ($code) instead of blocking later sends', async ({ code, overrides }) => {
    const h = selectionHarness();
    h.pending.set('s1', {
      sameAgentSelection: true, targetAgentKind: 'claude-code', model: 'a', providerId: 'B', ...overrides,
    });
    h.apply.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { code }));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toHaveProperty('code', code);
    expect(h.pending.get('s1')).toBeUndefined();
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it('reports a rejected cross-engine automatic selection once and clears it', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const readRow = vi.fn(async () => makeRow());
    const { deps } = makeDeps({ pendingSwitches: pending, getSessionRow: readRow });
    await pending.set('s1', {
      targetAgentKind: 'codex', model: validParams.model, providerId: null, configStaged: true,
    });
    readRow.mockRejectedValueOnce(Object.assign(new Error('context usage is unknown'), {
      code: 'MODEL_CONTEXT_USAGE_UNKNOWN',
    }));
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toHaveProperty('code', 'MODEL_CONTEXT_USAGE_UNKNOWN');
    expect(pending.get('s1')).toBeUndefined();
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('does not clear a newer config-staged selection after a stale context failure', async () => {
    const h = selectionHarness();
    h.pending.set('s1', {
      sameAgentSelection: true, targetAgentKind: 'pi', model: 'old', providerId: 'B', configStaged: true,
    });
    h.apply.mockImplementationOnce(async () => {
      h.pending.set('s1', {
        sameAgentSelection: true, targetAgentKind: 'pi', model: 'new', providerId: 'B', configStaged: true,
      });
      throw Object.assign(new Error('context usage is unknown'), { code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    });

    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1'))
      .rejects.toHaveProperty('code', 'MODEL_CONTEXT_USAGE_UNKNOWN');
    expect(h.pending.get('s1')?.model).toBe('new');
  });

  it('does not apply before a running turn settles, or when send has been canceled', async () => {
    const h = selectionHarness();
    await performSessionAgentSwitch(h.deps, validParams);
    h.deps.getLiveSession = () => ({ isTurnRunning: () => true });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.apply).not.toHaveBeenCalled();
    h.deps.getLiveSession = () => ({ isTurnRunning: () => false });
    const abort = new AbortController();
    abort.abort();
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1', { signal: abort.signal })).rejects.toThrow('aborted');
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.pending.get('s1')).toBeDefined();
  });

  it('coalesces concurrent sends and does not clear a newer pending selection', async () => {
    const h = selectionHarness();
    await performSessionAgentSwitch(h.deps, validParams);
    let finish!: () => void;
    h.apply.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const first = applyPendingAgentSwitchIfIdle(h.deps, 's1');
    const second = applyPendingAgentSwitchIfIdle(h.deps, 's1');
    h.pending.set('s1', { targetAgentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai', sameAgentSelection: true });
    finish();
    await Promise.all([first, second]);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.pending.get('s1')?.model).toBe('gpt-6-astra');
  });
});

describe('performSessionAgentSwitch', () => {
  it('stages and forwards the Pi thinking intent across an engine switch', async () => {
    let row = makeRow();
    const bootstraps: Array<{ thinkingEnabled?: boolean } | undefined> = [];
    const remembered: Array<{
      agentKind: string;
      providerId: string | null;
      model: string;
      thinking: boolean;
    }> = [];
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const { deps } = makeDeps({
      pendingSwitches,
      rememberThinkingIntent: (input) => {
        remembered.push(input);
      },
      getSessionRow: async () => ({ ...row }),
      applyAgentSwitchToDb: async (_id, patch) => {
        row = {
          ...row,
          agentKind: patch.agentKind,
          model: patch.model,
          providerId: patch.providerId ?? null,
        };
      },
      bootstrapSwitchedSession: async (_id, opts) => {
        bootstraps.push(opts);
      },
    });

    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'pi',
      model: 'deepseek-v4.1-flash',
      providerId: 'opencode-go',
      thinking: true,
    });
    expect(deps.pendingSwitches?.get('s1')?.thinking).toBe(true);

    await applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true });
    expect(bootstraps.at(-1)).toEqual({ thinkingEnabled: true });
    expect(remembered.at(-1)).toEqual({
      agentKind: 'pi',
      providerId: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      thinking: true,
    });
  });

  it('inherits the staged Pi thinking intent when a same-target cross-engine intent is re-registered', async () => {
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const { deps } = makeDeps({
      pendingSwitches,
      getSessionRow: async () => ({ ...makeRow() }),
    });

    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'pi',
      model: 'deepseek-v4.1-flash',
      providerId: 'opencode-go',
      thinking: false,
    });
    expect(pendingSwitches.get('s1')?.thinking).toBe(false);

    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'pi',
      model: 'deepseek-v4.1-flash',
      providerId: 'opencode-go',
      effort: 'high',
    });
    expect(pendingSwitches.get('s1')?.thinking).toBe(false);

    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'pi',
      model: 'deepseek-v4.2-flash',
      providerId: 'opencode-go',
      effort: 'high',
    });
    expect(pendingSwitches.get('s1')?.thinking).toBeUndefined();
  });

  it('keeps the config-staged identity through resume-fallback recovery re-entry', async () => {
    let row = makeRow();
    let failFallback = true;
    const onUserRouteSelectionLanded = vi.fn();
    const pending = createPendingAgentSwitchRegistry();
    const { deps } = makeDeps({
      pendingSwitches: pending,
      onUserRouteSelectionLanded,
      getSessionRow: async () => ({ ...row }),
      findParkedEngineSession: async (_id, kind) =>
        kind === 'codex' ? { sdkSessionId: 'broken-codex', watermarkCreatedAt: 0, watermarkRowid: 0 } : null,
      applyAgentSwitchToDb: async (_id, patch) => {
        row = { ...row, ...patch, providerId: patch.providerId ?? null, sdkSessionId: patch.sdkSessionId ?? null };
      },
      insertBoundaryMessage: async () => 'boundary-1',
      bootstrapSwitchedSession: async () => {
        throw new Error('resume failed');
      },
      applyResumeFallbackAtomically: async () => {
        if (failFallback) throw new Error('db locked');
        row.sdkSessionId = null;
      },
    });
    await performSessionAgentSwitch(deps, { ...validParams, configStaged: true });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(pending.get('s1')?.resumeFallbackRecovery).toBeDefined();
    expect(onUserRouteSelectionLanded).not.toHaveBeenCalled();

    failFallback = false;
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(onUserRouteSelectionLanded).not.toHaveBeenCalled();
    expect(pending.get('s1')).toBeUndefined();
  });

  it('cycles Claude → Codex → Pi → Claude → Codex and recovers a broken parked thread once', async () => {
    let row = makeRow();
    const parked = new Map<string, string>();
    const boundaries: Array<{ fromAgentKind: string; fromSdkSessionId: string | null; handoff: string }> = [];
    let bootstraps = 0;
    const { deps } = makeDeps({
      getSessionRow: async () => ({ ...row }),
      findParkedEngineSession: async (_sessionId, kind) => {
        const sdkSessionId = parked.get(kind);
        return sdkSessionId ? { sdkSessionId, watermarkCreatedAt: 0, watermarkRowid: 0 } : null;
      },
      applyAgentSwitchToDb: async (_sessionId, patch) => {
        row = { ...row, ...patch, providerId: patch.providerId ?? null, sdkSessionId: patch.sdkSessionId ?? null };
      },
      insertBoundaryMessage: async (_sessionId, boundary) => {
        if (boundary.fromSdkSessionId) parked.set(boundary.fromAgentKind, boundary.fromSdkSessionId);
        boundaries.push(boundary);
        return `boundary-${boundaries.length}`;
      },
      bootstrapSwitchedSession: async () => {
        bootstraps++;
        if (row.sdkSessionId === 'broken-codex') throw new Error('thread history projection expected ordinal 15, got 3');
        row.sdkSessionId ??= `native-${row.agentKind}-${bootstraps}`;
      },
      applyResumeFallbackAtomically: async (_sessionId, boundaryId, boundary) => {
        row.sdkSessionId = null;
        boundaries[Number(boundaryId.split('-')[1]) - 1] = boundary;
      },
    });
    const choices = [
      { targetAgentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai', effort: 'high', fastMode: true },
      { targetAgentKind: 'pi', model: 'grok-4.6', providerId: 'xai', effort: 'high', fastMode: false },
      { targetAgentKind: 'claude-code', model: 'claude-fable-5', providerId: 'xd', effort: 'medium', fastMode: false },
      { targetAgentKind: 'codex', model: 'codex/gpt-5.6-sol', providerId: 'xd', effort: 'high', fastMode: false },
    ];
    for (const [index, choice] of choices.entries()) {
      if (index === 3) parked.set('codex', 'broken-codex');
      const result = await performSessionAgentSwitch(deps, { sessionId: 's1', ...choice, applyNow: true });
      expect(result).toMatchObject({ switched: true, engineReady: true });
      expect(row.model).toBe(choice.model);
      expect(row.providerId).toBe(choice.providerId);
      expect(boundaries.at(-1)?.handoff).toContain('你好');
    }
    expect(bootstraps).toBe(5);
    expect(boundaries).toHaveLength(4);
    expect(row.sdkSessionId).toBe('native-codex-5');
    expect(boundaries.at(-1)).toMatchObject({ resumed: false });
  });

  it('happy path:close → DB 提交 → 边界行 → pending → bootstrap,顺序正确', async () => {
    const { deps, calls } = makeDeps();
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toEqual({ switched: true, agentKind: 'codex', model: 'gpt-5.5', engineReady: true });
    expect(calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending', 'bootstrap']);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      sdkSessionId: null,
    });
    expect(deps.setSessionProvider).toHaveBeenCalledWith('s1', null);
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.fromAgentKind).toBe('cc');
    expect(boundary.toAgentKind).toBe('codex');
    expect(boundary.fromModel).toBe('claude-fable-5');
    expect(boundary.toModel).toBe('gpt-5.5');
    expect(boundary.fromProviderId).toBe('xd');
    expect(boundary.toProviderId).toBeNull();
    expect(boundary.fromSdkSessionId).toBe('sdk-old');
    expect(boundary.resumed).toBe(false);
    expect(boundary.consumed).toBe(false);
    expect(boundary.handoff).toContain('Claude Code');
    expect(deps.withCloseSuppressed).toHaveBeenCalledTimes(1);
  });

  it('codex → claude-code 方向同样工作', async () => {
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentKind: 'codex', model: 'gpt-5.5' })),
    });
    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-fable-5',
    });
    expect(result.switched).toBe(true);
    expect(deps.setSessionProvider).not.toHaveBeenCalled();
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.fromAgentKind).toBe('codex');
    expect(boundary.toAgentKind).toBe('cc');
    expect(boundary.fromProviderId).toBe('xd');
    expect(boundary.toProviderId).toBe('xd');
  });

  it('codex → pi + OpenAI 关闭旧会话并保持目标 provider route', async () => {
    const { deps, calls } = makeDeps({
      getSessionRow: vi.fn(async () =>
        makeRow({ agentKind: 'codex', model: 'gpt-5.5-codex', sdkSessionId: 'codex-thread' }),
      ),
    });

    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'pi',
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      applyNow: true,
    });

    expect(result).toMatchObject({ switched: true, agentKind: 'pi', engineReady: true });
    expect(calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending', 'bootstrap']);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'pi',
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      sdkSessionId: null,
    });
    expect(deps.setSessionProvider).toHaveBeenCalledWith('s1', 'openai');
  });

  it('claude-code → pi 不会被参数校验拒绝', async () => {
    const { deps } = makeDeps();
    const result = await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'pi',
      model: 'gpt-5.5',
      applyNow: true,
    });
    expect(result).toMatchObject({ switched: true, agentKind: 'pi' });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentKind: 'pi' }),
    );
  });

  it('跨引擎 DB 提交后立即覆盖旧 provider route', async () => {
    const { deps } = makeDeps();

    await performSessionAgentSwitch(deps, {
      ...validParams,
      providerId: 'anthropic',
    });

    expect(deps.setSessionProvider).toHaveBeenCalledWith('s1', 'anthropic');
    expect(vi.mocked(deps.applyAgentSwitchToDb).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.setSessionProvider).mock.invocationCallOrder[0],
    );
  });

  it.each([
    ['空白值', '  ', null],
    ['首尾空格', ' anthropic ', 'anthropic'],
  ])('%s providerId 在 DB 与内存路由中使用同一归一化值', async (_case, providerId, expected) => {
    const { deps } = makeDeps();

    await performSessionAgentSwitch(deps, {
      ...validParams,
      providerId,
    });

    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ providerId: expected }),
    );
    expect(deps.setSessionProvider).toHaveBeenCalledWith('s1', expected);
  });

  it('参数校验:非法 sessionId / targetAgentKind / model 抛 INVALID_PARAMS', async () => {
    const { deps } = makeDeps();
    await expect(performSessionAgentSwitch(deps, { ...validParams, sessionId: 7 })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'gemini' }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(performSessionAgentSwitch(deps, { ...validParams, model: '' })).rejects.toThrow(/INVALID_PARAMS/);
  });

  it('会话不存在或已删除抛 NOT_FOUND', async () => {
    const missing = makeDeps({ getSessionRow: vi.fn(async () => null) });
    await expect(performSessionAgentSwitch(missing.deps, validParams)).rejects.toThrow(/NOT_FOUND/);
    const deleted = makeDeps({ getSessionRow: vi.fn(async () => makeRow({ status: 'deleted' })) });
    await expect(performSessionAgentSwitch(deleted.deps, validParams)).rejects.toThrow(/NOT_FOUND/);
  });

  it('Review 审计任务拒绝切换 harness', async () => {
    const { deps, calls } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ source: 'review' })),
    });

    await expect(performSessionAgentSwitch(deps, validParams)).rejects.toThrow(
      /Review task settings are fixed/,
    );
    expect(calls).toEqual([]);
  });

  it('远程会话仍拒绝切换，Orca Lead/Worker 复用跨引擎交接事务', async () => {
    const remote = makeDeps({ getSessionRow: vi.fn(async () => makeRow({ remoteHostId: 'host-1' })) });
    await expect(performSessionAgentSwitch(remote.deps, validParams)).rejects.toThrow(/SSH_HARNESS_SWITCH_UNSUPPORTED/);
    const orca = makeDeps({ getSessionRow: vi.fn(async () => makeRow({ orcaRole: 'lead' })) });
    await expect(performSessionAgentSwitch(orca.deps, validParams)).resolves.toMatchObject({
      switched: true,
      agentKind: 'codex',
      model: 'gpt-5.5',
    });
    expect(orca.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'codex',
      model: 'gpt-5.5',
    }));
  });

  it('同引擎目标 = no-op 成功,不发生任何状态变更', async () => {
    const { deps, calls } = makeDeps();
    const result = await performSessionAgentSwitch(deps, {
      ...validParams,
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-5',
    });
    expect(result.switched).toBe(false);
    expect(calls).toEqual([]);
  });

  it('同引擎 no-op 通过真实 registry CAS 清意图并返回因果修订号', async () => {
    const pendingSwitches = createPendingAgentSwitchRegistry();
    pendingSwitches.set('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
    });
    const onPendingSwitchChanged = vi.fn();
    const { deps } = makeDeps({ pendingSwitches, onPendingSwitchChanged });

    const result = await performSessionAgentSwitch(deps, {
      ...validParams,
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-5',
    });

    expect(result).toMatchObject({
      switched: false,
      sameEngineRevision: 2,
    });
    expect(pendingSwitches.get('s1')).toBeUndefined();
    expect(pendingSwitches.revision?.('s1')).toBe(2);
    expect(onPendingSwitchChanged).toHaveBeenCalledWith('s1', null);
  });

  it('回归:同引擎 no-op 在 await 期间被外部 set→clear ABA 超车时不再应用旧选择', async () => {
    const pendingSwitches = createPendingAgentSwitchRegistry();
    pendingSwitches.set('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
    });
    let releaseRouteCheck!: () => void;
    let routeCheckStarted!: () => void;
    const routeCheckGate = new Promise<void>((resolve) => {
      releaseRouteCheck = resolve;
    });
    const routeCheckEntered = new Promise<void>((resolve) => {
      routeCheckStarted = resolve;
    });
    const onPendingSwitchChanged = vi.fn();
    const { deps } = makeDeps({
      pendingSwitches,
      onPendingSwitchChanged,
      assertModelRouteUsable: vi.fn(async () => {
        routeCheckStarted();
        await routeCheckGate;
        return undefined;
      }),
    });

    const request = performSessionAgentSwitch(deps, {
      ...validParams,
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-5',
    });
    await routeCheckEntered;
    pendingSwitches.set('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.5-codex',
      providerId: 'openai',
    });
    pendingSwitches.clear('s1');
    releaseRouteCheck();

    await expect(request).resolves.toMatchObject({
      switched: false,
      sameEngineSuperseded: true,
    });
    expect(pendingSwitches.revision?.('s1')).toBe(3);
    expect(onPendingSwitchChanged).not.toHaveBeenCalled();
  });

  it('passes the switched task to the route check so a task whose agent runs elsewhere is judged there', async () => {
    const assertModelRouteUsable = vi.fn(async () => undefined);
    const { deps } = makeDeps({ assertModelRouteUsable });
    await performSessionAgentSwitch(deps, validParams);
    expect(assertModelRouteUsable).toHaveBeenCalled();
    for (const call of assertModelRouteUsable.mock.calls as unknown[][]) {
      expect(call[3]).toBe(validParams.sessionId);
    }
  });

  it('turn 进行中抛 SESSION_RUNNING,不触碰任何状态', async () => {
    const { deps, calls } = makeDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => true })),
    });
    await expect(performSessionAgentSwitch(deps, validParams)).rejects.toThrow(/SESSION_RUNNING/);
    expect(calls).toEqual([]);
  });

  it('无 live session 时跳过 close,其余照常', async () => {
    const { deps, calls } = makeDeps({ getLiveSession: vi.fn(() => null) });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result.switched).toBe(true);
    expect(calls).toEqual(['db', 'provider', 'boundary', 'pending', 'bootstrap']);
  });

  it('边界行插入失败降级:仍设 pending 并 bootstrap,返回成功', async () => {
    const { deps, calls } = makeDeps({
      insertBoundaryMessage: vi.fn(async () => {
        throw new Error('db write failed');
      }),
    });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result.switched).toBe(true);
    expect(calls).toEqual(['close', 'db', 'provider', 'pending', 'bootstrap']);
    expect(deps.log.warn).toHaveBeenCalled();
  });

  it('bootstrap 失败返回 engineReady=false(切换已提交,下一条消息 lazy-create 重试)', async () => {
    const { deps } = makeDeps({
      bootstrapSwitchedSession: vi.fn(async () => {
        throw new Error('spawn failed');
      }),
    });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toMatchObject({ switched: true, engineReady: false });
    expect(deps.setPendingHandoff).toHaveBeenCalled();
  });

  it('DB 提交失败原样抛出,不插边界行、不设 pending', async () => {
    const { deps, calls } = makeDeps({
      applyAgentSwitchToDb: vi.fn(async () => {
        throw new Error('db locked');
      }),
    });
    await expect(performSessionAgentSwitch(deps, validParams)).rejects.toThrow('db locked');
    expect(calls).toEqual(['close']);
    expect(deps.setSessionProvider).not.toHaveBeenCalled();
  });
});

describe('deferred switch (turn running)', () => {
  it('refuses to apply a newer intent using an older switch receipt', async () => {
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const { deps } = makeDeps({ pendingSwitches });
    const first = await performSessionAgentSwitch(deps, validParams);
    const second = await performSessionAgentSwitch(deps, { ...validParams, effort: 'high' });
    expect(first.pendingSwitchRevision).toBe(1);
    expect(second.pendingSwitchRevision).toBe(2);
    expect(() => applyPendingAgentSwitchIfIdle(deps, 's1', { expectedRevision: first.pendingSwitchRevision }))
      .toThrow('HARNESS_SWITCH_NOT_READY');
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(pendingSwitches.get('s1')?.effort).toBe('high');
  });

  function makeDepsWithPending(overrides: Partial<MakerSessionAgentSwitchHandlerDeps> = {}) {
    const base = makeDeps(overrides);
    const store = new Map<string, PendingAgentSwitchIntent>();
    base.deps.pendingSwitches = {
      set: (id, intent) => void store.set(id, intent),
      get: (id) => store.get(id),
      clear: (id) => void store.delete(id),
    };
    return { ...base, store };
  }

  it('turn 运行中登记 pending 并返回 deferred,不触碰任何状态', async () => {
    const { deps, calls, store } = makeDepsWithPending({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => true })),
    });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toMatchObject({ switched: false, deferred: true, agentKind: 'codex', model: 'gpt-5.5' });
    expect(calls).toEqual([]);
    expect(store.get('s1')).toEqual({ targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
  });

  it('意图制:空闲时外部调用同样只登记意图(不关引擎/不建交接/不插边界行)', async () => {
    const onPendingSwitchChanged = vi.fn();
    const { deps, calls, store } = makeDepsWithPending({ onPendingSwitchChanged });
    const result = await performSessionAgentSwitch(deps, {
      ...validParams,
      effort: 'xhigh',
      fastMode: true,
    });
    expect(result).toMatchObject({ switched: false, deferred: true });
    expect(calls).toEqual([]);
    expect(deps.listMessagesForHandoff).not.toHaveBeenCalled();
    expect(store.get('s1')).toEqual({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'xhigh',
      fastMode: true,
    });
    expect(onPendingSwitchChanged).toHaveBeenCalledWith('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'xhigh',
      fastMode: true,
    });
  });

  it('跨引擎意图淘汰较早的 pending credential switch', async () => {
    const supersedePendingCredentialSwitch = vi.fn();
    const { deps, store } = makeDepsWithPending({ supersedePendingCredentialSwitch });

    await performSessionAgentSwitch(deps, validParams);

    expect(supersedePendingCredentialSwitch).toHaveBeenCalledWith('s1');
    expect(store.get('s1')).toMatchObject({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
    });
  });

  it('意图制:反复改选只覆盖意图,applyNow 才执行真切换', async () => {
    const { deps, calls, store } = makeDepsWithPending();
    await performSessionAgentSwitch(deps, validParams);
    await performSessionAgentSwitch(deps, { ...validParams, model: 'gpt-5.5-codex' });
    expect(calls).toEqual([]);
    expect(store.get('s1')).toMatchObject({ model: 'gpt-5.5-codex' });
    const result = await performSessionAgentSwitch(deps, {
      ...validParams,
      model: 'gpt-5.5-codex',
      applyNow: true,
      skipBootstrap: true,
    });
    expect(result).toMatchObject({ switched: true });
    expect(calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending']);
  });

  it('意图制:effort/fastMode 经意图透传到 applyAgentSwitchToDb', async () => {
    const { deps, store } = makeDepsWithPending();
    store.set('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
    });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      sdkSessionId: null,
      effort: 'high',
      fastMode: true,
    });
  });

  it('同引擎 no-op 清除已登记的 pending(用户改主意)', async () => {
    const { deps, store } = makeDepsWithPending();
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    await performSessionAgentSwitch(deps, { ...validParams, targetAgentKind: 'claude-code', model: 'claude-sonnet-5' });
    expect(store.has('s1')).toBe(false);
  });

  it('applyPendingAgentSwitchIfIdle:空闲时清 pending 并执行切换(skipBootstrap)', async () => {
    const onPendingSwitchChanged = vi.fn();
    const { deps, calls, store } = makeDepsWithPending({ onPendingSwitchChanged });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(store.has('s1')).toBe(false);
    expect(calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending']);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      sdkSessionId: null,
    });
    expect(onPendingSwitchChanged).toHaveBeenLastCalledWith('s1', null);
  });

  it('只读查询返回公开 intent 投影，不泄露 resume recovery payload', async () => {
    const store = new Map<string, PendingAgentSwitchIntent>();
    store.set('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
      resumeFallbackRecovery: {
        boundaryClientId: 'boundary-1',
        boundaryContent: {
          fromAgentKind: 'cc',
          toAgentKind: 'codex',
          fromModel: 'claude-fable-5',
          toModel: 'gpt-5.5',
          fromSdkSessionId: 'sdk-old',
          handoff: 'private recovery handoff',
        },
        handoff: 'private recovery handoff',
      },
    });
    const { deps } = makeDeps({
      pendingSwitches: {
        set: (id, intent) => void store.set(id, intent),
        get: (id) => store.get(id),
        clear: (id) => void store.delete(id),
      },
    });
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, deps);

    await expect(ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, 's1')).resolves.toEqual({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
    });
    await expect(ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, '')).rejects.toThrow(/INVALID_PARAMS/);
  });

  it('IPC 切换与 send / SET_MODEL 共用 session 锁', async () => {
    const withSessionLockSpy = vi.fn();
    const withSessionLock: NonNullable<MakerSessionAgentSwitchHandlerDeps['withSessionLock']> =
      async <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
        withSessionLockSpy(sessionId, task);
        return task();
      };
    const { deps } = makeDeps({ withSessionLock });
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, deps);

    await ipc.invoke(
      MAKER_INVOKE.SWITCH_SESSION_AGENT,
      's1',
      'claude-code',
      'claude-sonnet-5',
      null,
      undefined,
      undefined,
    );

    expect(withSessionLockSpy).toHaveBeenCalledTimes(1);
    expect(withSessionLockSpy).toHaveBeenCalledWith('s1', expect.any(Function));
  });

  it('applyPendingAgentSwitchIfIdle:直发路径可要求切换后同步 bootstrap', async () => {
    const { deps, store } = makeDepsWithPending();
    store.set('s1', {
      targetAgentKind: 'codex',
      model: 'gpt-5.5-codex',
      providerId: null,
    });

    await applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true });

    expect(deps.bootstrapSwitchedSession).toHaveBeenCalledWith('s1');
    expect(store.has('s1')).toBe(false);
  });

  it('applyPendingAgentSwitchIfIdle:turn 仍在跑时保留 pending 本次不动', async () => {
    const { deps, calls, store } = makeDepsWithPending({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => true })),
    });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(store.has('s1')).toBe(true);
    expect(calls).toEqual([]);
  });

  it('applyPendingAgentSwitchIfIdle:无 pending 时 no-op', async () => {
    const { deps, calls } = makeDepsWithPending();
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(calls).toEqual([]);
  });

  it('applyPendingAgentSwitchIfIdle:执行失败继续发送，公开失败原因并保留目标供重试', async () => {
    const { deps, store } = makeDepsWithPending({
      applyAgentSwitchToDb: vi.fn(async () => {
        throw new Error('db locked');
      }),
    });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).resolves.toBeUndefined();
    expect(store.has('s1')).toBe(true);
    expect(store.get('s1')).toMatchObject({ preparation: 'failed', preparationError: 'db locked' });
    expect(deps.log.warn).toHaveBeenCalled();
  });

  it('times out read-only preparation and ignores its late result after re-selection', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const read = new Promise<string | undefined>(resolve => { release = () => resolve(undefined); });
    const { deps, store } = makeDepsWithPending({ assertModelRouteUsable: vi.fn(() => read),
      onPendingSwitchChanged: vi.fn() });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' });
    try {
      const applying = applyPendingAgentSwitchIfIdle(deps, 's1');
      expect(store.get('s1')?.preparation).toBe('preparing');
      await vi.advanceTimersByTimeAsync(120_000);
      await applying;
      expect(store.get('s1')).toMatchObject({ preparation: 'failed', preparationError: expect.stringContaining('timed out') });
      const newer = { targetAgentKind: 'pi' as const, model: 'newer', providerId: 'xd' };
      store.set('s1', newer);
      release();
      await read;
      expect(store.get('s1')).toBe(newer);
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    } finally { release(); vi.useRealTimers(); }
  });

  it('Stop cancels read-only preparation without starting or committing a switch', async () => {
    const controller = new AbortController();
    const { deps, store } = makeDepsWithPending({ assertModelRouteUsable: vi.fn(() => new Promise<string | undefined>(() => {})) });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' });
    const applying = applyPendingAgentSwitchIfIdle(deps, 's1', { signal: controller.signal });
    controller.abort(new Error('Stopped by user'));
    await expect(applying).rejects.toThrow('Stopped by user');
    expect(store.get('s1')?.preparation).toBeUndefined();
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('applyPendingAgentSwitchIfIdle:同 session 并发调用复用同一 in-flight,只执行一次切换', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { deps, store } = makeDepsWithPending({
      applyAgentSwitchToDb: vi.fn(async () => gate),
    });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    const first = applyPendingAgentSwitchIfIdle(deps, 's1');
    const second = applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(second).toBe(first);
    release();
    await Promise.all([first, second]);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledTimes(1);
    expect(store.has('s1')).toBe(false);
  });

  it('applyPendingAgentSwitchIfIdle:pre-check 后 running 竞态失败仍保留 intent', async () => {
    let reads = 0;
    const { deps, store } = makeDepsWithPending({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => ++reads > 1 })),
    });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(store.has('s1')).toBe(true);
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });
  it('applyPendingAgentSwitchIfIdle completes the switch when abort arrives during close', async () => {
    const controller = new AbortController();
    const { deps, store, calls } = makeDepsWithPending({
      closeSession: vi.fn(async () => {
        calls.push('close');
        controller.abort();
      }),
    });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });

    await expect(applyPendingAgentSwitchIfIdle(deps, 's1', { signal: controller.signal })).rejects.toThrow();

    expect(calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending']);
    expect(store.has('s1')).toBe(false);
  });
});

describe('SET_MODEL cancels agent switch intent only after success', () => {
  it('成功后清 main intent 并广播 renderer rollback', async () => {
    const registry = {
      set: vi.fn(),
      get: vi.fn(),
      clear: vi.fn(),
    };
    const broadcast = vi.fn();
    await expect(applySetModelThenCancelAgentSwitchIntent(
      registry,
      's1',
      async () => 'ok',
      broadcast,
    )).resolves.toBe('ok');
    expect(registry.clear).toHaveBeenCalledWith('s1');
    expect(broadcast).toHaveBeenCalledWith('s1');
  });

  it('SET_MODEL 失败时 main intent 与 renderer 乐观态都保留', async () => {
    const registry = {
      set: vi.fn(),
      get: vi.fn(),
      clear: vi.fn(),
    };
    const broadcast = vi.fn();
    await expect(applySetModelThenCancelAgentSwitchIntent(
      registry,
      's1',
      async () => { throw new Error('set model failed'); },
      broadcast,
    )).rejects.toThrow('set model failed');
    expect(registry.clear).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('Phase 2:切回停泊引擎(resume + 增量交接)', () => {
  const parked = { sdkSessionId: 'sdk-parked-codex', watermarkCreatedAt: 100, watermarkRowid: 7 };

  function makeResumeDeps(overrides: Partial<MakerSessionAgentSwitchHandlerDeps> = {}) {
    return makeDeps({
      findParkedEngineSession: vi.fn(async () => parked),
      listMessagesForHandoff: vi.fn(async (_sessionId: string, after?: { createdAt: number; rowid: number }) =>
        after
          ? [{ role: 'user', content: '离开期间的问题', createdAt: 200 }]
          : [
              { role: 'user', content: '最早的问题', createdAt: 1 },
              { role: 'tool_use', content: { toolUseId: 't1', toolName: 'Edit', input: { file_path: '/repo/a.ts' } }, createdAt: 2 },
              { role: 'user', content: '离开期间的问题', createdAt: 200 },
            ],
      ),
      ...overrides,
    });
  }

  it.each([false, true])('Agent recovery retains its source and blocks sending (missing boundary=%s)', async (missingBoundary) => {
    const pending = createPendingAgentSwitchRegistry();
    const { deps } = makeResumeDeps({
      pendingSwitches: pending,
      bootstrapSwitchedSession: vi.fn(async () => { throw new Error('resume unavailable'); }),
      applyResumeFallbackAtomically: vi.fn(async () => { throw new Error('transaction unavailable'); }),
      ...(missingBoundary ? { insertBoundaryMessage: vi.fn(async () => { throw new Error('boundary unavailable'); }) } : {}),
    });
    await performSessionAgentSwitch(deps, { ...validParams, runtimeSource: 'agent' });
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow('recovery is pending');
    expect(pending.get('s1')).toMatchObject({ runtimeSource: 'agent', resumeFallbackRecovery: { boundaryClientId: missingBoundary ? null : 'boundary-client-1' } });
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow(missingBoundary ? 'boundary unavailable' : 'transaction unavailable');
    expect(pending.get('s1')?.runtimeSource).toBe('agent');
  });

  it('consumes an Agent harness selection through the existing history handoff transaction', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const { deps, calls } = makeResumeDeps({ pendingSwitches: pending });
    await performSessionAgentSwitch(deps, { ...validParams, runtimeSource: 'agent' });
    expect(calls).toEqual([]);
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(calls).toContain('db');
    expect(calls).toContain('boundary');
    expect(calls).toContain('bootstrap');
    expect(pending.get('s1')).toBeUndefined();
  });

  it('有停泊绑定:DB 落停泊 id、交接为增量模式、边界行标 resumed', async () => {
    const { deps } = makeResumeDeps({
      findParkedEngineSession: vi.fn(async () => ({ ...parked, parkedContextTokens: 12_000 })),
    });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toMatchObject({ switched: true, engineReady: true });
    expect(deps.findParkedEngineSession).toHaveBeenCalledWith('s1', 'codex', null);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      sdkSessionId: 'sdk-parked-codex',
      contextTokens: 12_000,
    });
    expect(deps.listMessagesForHandoff).toHaveBeenCalledTimes(1);
    expect(deps.listMessagesForHandoff).toHaveBeenCalledWith('s1');
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.resumed).toBe(true);
    expect(boundary.fromAgentDeviceId).toBeNull();
    expect(boundary).not.toHaveProperty('toAgentDeviceId');
    expect(boundary.handoff).toContain('now it is switching back to you');
    expect(boundary.handoff).not.toContain('/repo/a.ts');
    expect(boundary.handoffWorkLedgerCount).toBe(0);
    expect(boundary.handoff).not.toContain('最早的问题');
    expect(boundary.handoff).toContain('离开期间的问题');
  });

  it.each([
    { overflowRowid: 8, coverage: 'condensed' },
    { overflowRowid: 7, coverage: 'complete' },
  ])('compares the newest omitted row to the parked watermark ($coverage)', async ({ overflowRowid, coverage }) => {
    const { deps } = makeResumeDeps({
      listMessagesForHandoff: vi.fn(async () => ({
        messages: [
          { role: 'plan_review', content: { status: 'approved', plan: 'Older decision' }, createdAt: 1, rowid: 1 },
          { role: 'user', content: 'Request in the contiguous page', createdAt: 101, rowid: 10 },
        ],
        truncated: true,
        overflowCursor: { createdAt: 100, rowid: overflowRowid },
      })),
    });
    await performSessionAgentSwitch(deps, validParams);
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary).toMatchObject({ resumed: true, handoffCoverage: coverage });
    expect(boundary.handoff).toContain('Request in the contiguous page');
    expect(boundary.handoff?.includes('Some records omitted or abbreviated')).toBe(coverage === 'condensed');
  });

  it('downgrades an overfull parked session to fresh full handoff', async () => {
    const { deps } = makeResumeDeps({
      findParkedEngineSession: vi.fn(async () => ({
        sdkSessionId: 'sdk-parked-full',
        watermarkCreatedAt: 100,
        watermarkRowid: 7,
        parkedContextTokens: 170_000,
      })),
      resolveHandoffWindow: vi.fn(async () => 200_000),
    });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toMatchObject({ switched: true, engineReady: true });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      sdkSessionId: null,
    }));
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.resumed).toBe(false);
    expect(boundary.parkedDowngradedToFresh).toBe(true);
    expect(boundary.handoff).toContain('最早的问题');
    expect(boundary.handoff).toContain('离开期间的问题');
  });

  it('downgrades a parked session when providerId changed', async () => {
    const { deps } = makeResumeDeps({
      findParkedEngineSession: vi.fn(async () => ({
        sdkSessionId: 'sdk-parked-other-provider',
        watermarkCreatedAt: 100,
        watermarkRowid: 7,
        parkedProviderId: 'provider-old',
      })),
    });
    await performSessionAgentSwitch(deps, { ...validParams, providerId: 'provider-new' });
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      sdkSessionId: null,
    }));
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.resumed).toBe(false);
    expect(boundary.parkedDowngradedToFresh).toBe(true);
  });

  it('writes empty handoff as consumed when switching an empty session and honors sqlTruncated', async () => {
    const empty = makeDeps({ listMessagesForHandoff: vi.fn(async () => []) });
    await performSessionAgentSwitch(empty.deps, validParams);
    const emptyBoundary = vi.mocked(empty.deps.insertBoundaryMessage).mock.calls[0][1];
    expect(emptyBoundary.handoff).toBe('');
    expect(emptyBoundary.consumed).toBe(true);

    const truncated = makeDeps({
      listMessagesForHandoff: vi.fn(async () => ({
        messages: [{ role: 'user', content: 'Recent ask', createdAt: 1 }],
        truncated: true,
      })),
    });
    await performSessionAgentSwitch(truncated.deps, validParams);
    const truncBoundary = vi.mocked(truncated.deps.insertBoundaryMessage).mock.calls[0][1];
    expect(truncBoundary.handoffCoverage).toBe('condensed');
    expect(truncBoundary.handoff).toContain('Some records omitted');
  });

  it('uses rowid to place a delivered answer in the departure millisecond', async () => {
    const { deps } = makeResumeDeps({ listMessagesForHandoff: vi.fn(async () => [
      { role: 'ask_user', content: { requestId: 'q', status: 'answered', question: 'Which fruit?', reply: 'Apple' },
        createdAt: 1, rowid: 1 },
      { role: 'assistant', content: 'Before departure', createdAt: 100, rowid: 6 },
      { role: 'user', clientId: 'question-reply:answered:q:a', content: '', createdAt: 100, rowid: 8 },
    ]) });
    await performSessionAgentSwitch(deps, validParams);
    const handoff = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1].handoff;
    expect(handoff.match(/Apple/g)).toHaveLength(1);
    expect(handoff).not.toContain('Before departure');
  });

  it('passes the task device so a thread parked on another computer is not resumed', async () => {
    const { deps } = makeResumeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentDeviceId: 'device-remote' })),
    });
    await performSessionAgentSwitch(deps, validParams);
    expect(deps.findParkedEngineSession).toHaveBeenCalledWith('s1', 'codex', 'device-remote');
  });

  it('无停泊绑定(查询返回 null):v1 全量行为不变', async () => {
    const { deps } = makeResumeDeps({ findParkedEngineSession: vi.fn(async () => null) });
    await performSessionAgentSwitch(deps, validParams);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sdkSessionId: null }),
    );
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.resumed).toBe(false);
    expect(boundary.handoff).toContain('最早的问题');
  });

  it('resume 模式无视 skipBootstrap:pending-apply 路径也 eager spawn(回落窗口)', async () => {
    const { deps, calls } = makeResumeDeps();
    await performSessionAgentSwitch(deps, { ...validParams, skipBootstrap: true });
    expect(calls).toContain('bootstrap');
  });

  it('resume bootstrap 失败:清停泊 id → 边界行改写全量交接 → fresh 重试成功', async () => {
    const bootstrap = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error('resume transcript missing'));
    const { deps } = makeResumeDeps({ bootstrapSwitchedSession: bootstrap });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toMatchObject({ switched: true, engineReady: true });
    const rewritten = vi.mocked(deps.applyResumeFallbackAtomically).mock.calls[0];
    expect(rewritten[1]).toBe('boundary-client-1');
    expect(rewritten[2].resumed).toBe(false);
    expect(rewritten[2].handoff).toContain('最早的问题');
    const lastPending = vi.mocked(deps.setPendingHandoff).mock.calls.at(-1)![1];
    expect(lastPending).toContain('最早的问题');
    expect(bootstrap).toHaveBeenCalledTimes(2);
  });

  it('resume 原子回落失败:不再重试 spawn,engineReady=false 并保留完整切换意图', async () => {
    const bootstrap = vi.fn(async () => {
      throw new Error('resume transcript missing');
    });
    const store = new Map<string, Parameters<NonNullable<MakerSessionAgentSwitchHandlerDeps['pendingSwitches']>['set']>[1]>();
    const { deps } = makeResumeDeps({
      bootstrapSwitchedSession: bootstrap,
      applyResumeFallbackAtomically: vi.fn(async () => {
        throw new Error('db locked');
      }),
      pendingSwitches: {
        set: (id, intent) => void store.set(id, intent),
        get: (id) => store.get(id),
        clear: (id) => void store.delete(id),
      },
    });
    const result = await performSessionAgentSwitch(deps, { ...validParams, applyNow: true });
    expect(result).toMatchObject({ switched: true, engineReady: false, retryPending: true });
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(store.get('s1')).toMatchObject({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      resumeFallbackRecovery: {
        boundaryClientId: 'boundary-client-1',
        boundaryContent: { resumed: false },
      },
    });
  });

  it('resume 原子回落失败后,下一次 send 自动重试恢复并清 intent', async () => {
    const store = new Map<string, Parameters<NonNullable<MakerSessionAgentSwitchHandlerDeps['pendingSwitches']>['set']>[1]>();
    const fallback = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error('db temporarily locked'));
    const { deps } = makeResumeDeps({
      bootstrapSwitchedSession: vi.fn(async () => { throw new Error('parked session missing'); }),
      applyResumeFallbackAtomically: fallback,
      pendingSwitches: {
        set: (id, intent) => void store.set(id, intent),
        get: (id) => store.get(id),
        clear: (id) => void store.delete(id),
      },
    });
    store.set('s1', { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });

    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(store.get('s1')?.resumeFallbackRecovery).toBeDefined();
    await applyPendingAgentSwitchIfIdle(deps, 's1');

    expect(fallback).toHaveBeenCalledTimes(2);
    expect(store.has('s1')).toBe(false);
    expect(deps.setPendingHandoff).toHaveBeenLastCalledWith(
      's1',
      expect.stringContaining('最早的问题'),
      undefined,
    );
  });

  it('resume 两段 bootstrap 都失败:engineReady=false,pending 为全量交接', async () => {
    const bootstrap = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const { deps } = makeResumeDeps({ bootstrapSwitchedSession: bootstrap });
    const result = await performSessionAgentSwitch(deps, validParams);
    expect(result).toMatchObject({ switched: true, engineReady: false });
    expect(bootstrap).toHaveBeenCalledTimes(2);
    const lastPending = vi.mocked(deps.setPendingHandoff).mock.calls.at(-1)![1];
    expect(lastPending).toContain('最早的问题');
  });

  it('回落覆盖走真实 registry:第二次写入不被自己先前那次的代次挡掉', async () => {
    const registry = createAgentHandoffPendingRegistry(async () => null);
    const bootstrap = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const { deps } = makeResumeDeps({
      bootstrapSwitchedSession: bootstrap,
      setPendingHandoff: (sessionId, handoff, expectedGeneration) =>
        registry.set(sessionId, handoff, expectedGeneration),
      readPendingHandoffGeneration: (sessionId) => registry.readGeneration(sessionId),
    });

    await performSessionAgentSwitch(deps, validParams);

    const pending = await registry.peek('s1');
    expect(pending).toContain('最早的问题');
  });
});

describe('settleSystemRouteSwitchIntent', () => {
  const intent = { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 'openai' };

  it('reports a swallowed cross-engine apply failure during scheduled baseline preparation', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const assertModelRouteUsable = vi.fn(async () => undefined);
    const { deps } = makeDeps({ pendingSwitches: pending, assertModelRouteUsable });
    await performSessionAgentSwitch(deps, validParams);
    const staged = pending.get('s1');
    expect(staged).toBeDefined();
    assertModelRouteUsable.mockRejectedValueOnce(new Error('target model disabled'));
    await expect(reconcileScheduledModelRouteBeforeBaseline({
      reconcile: async () => {},
      hasPendingRoute: () => !!pending.get('s1'),
      hasPendingSwitch: () => !!pending.get('s1'),
      isIdle: () => true,
      applyPendingSwitch: async () => {
        const stagedIntent = pending.get('s1');
        await applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true });
        return settleSystemRouteSwitchIntent({
          stagedIntent, remainingIntent: pending.get('s1'), sessionIdle: true,
        });
      },
    })).rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
    expect(pending.get('s1')).toBe(staged);
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(deps.log.warn).toHaveBeenCalledWith(
      'agent-switch: pending apply failed; intent retained for next send',
      expect.objectContaining({ err: 'target model disabled' }),
    );
  });

  it('reports applied once the intent is gone', () => {
    expect(
      settleSystemRouteSwitchIntent({ stagedIntent: intent, remainingIntent: undefined, sessionIdle: true }),
    ).toBe('applied');
  });

  it('keeps a post-commit resume fallback tail staged for the next message', () => {
    const recovery = { ...intent, resumeFallbackRecovery: { boundaryClientId: null } };
    expect(
      settleSystemRouteSwitchIntent({ stagedIntent: recovery, remainingIntent: recovery, sessionIdle: true }),
    ).toBe('staged');
  });

  it('treats a busy session or a superseding pick as staged', () => {
    expect(
      settleSystemRouteSwitchIntent({ stagedIntent: intent, remainingIntent: intent, sessionIdle: false }),
    ).toBe('staged');
    const newer = { ...intent, model: 'gpt-5.6' };
    expect(
      settleSystemRouteSwitchIntent({ stagedIntent: intent, remainingIntent: newer, sessionIdle: true }),
    ).toBe('staged');
  });

  it('flags a swallowed apply failure so the caller withdraws the intent', () => {
    expect(
      settleSystemRouteSwitchIntent({ stagedIntent: intent, remainingIntent: intent, sessionIdle: true }),
    ).toBe('failed');
  });
});

describe('landed user route selection', () => {
  function pickHarness() {
    const pending = createPendingAgentSwitchRegistry();
    const landed: string[] = [];
    const { deps } = makeDeps({
      pendingSwitches: pending,
      selectSameAgentModel: async (id, choice, applyNow) => {
        if (!applyNow) {
          pending.set(id, choice);
          return { deferred: true };
        }
        return { deferred: false };
      },
      onUserRouteSelectionLanded: (id) => {
        landed.push(id);
      },
    });
    return { deps, landed };
  }

  it('reports a user pick when it lands — 同值重选也要永久脱离跟随', async () => {
    const h = pickHarness();
    await performSessionAgentSwitch(h.deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-fable-5',
      providerId: 'xd',
    });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.landed).toEqual(['s1']);
  });

  it('reports a cross-engine user pick but not system-staged or agent selections', async () => {
    const h = pickHarness();
    await performSessionAgentSwitch(h.deps, { ...validParams });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.landed).toEqual(['s1']);

    h.landed.length = 0;
    await performSessionAgentSwitch(h.deps, { ...validParams, configStaged: true });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.landed).toEqual([]);

    await performSessionAgentSwitch(h.deps, {
      ...validParams,
      model: 'gpt-6',
      runtimeSource: 'agent',
    });
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.landed).toEqual([]);
  });

  it('keeps the intent when the manual-override marker cannot be persisted', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const { deps } = makeDeps({
      pendingSwitches: pending,
      selectSameAgentModel: async (id, choice, applyNow) => {
        if (!applyNow) {
          pending.set(id, choice);
          return { deferred: true };
        }
        return { deferred: false };
      },
      onUserRouteSelectionLanded: async () => {
        throw new Error('db closed');
      },
    });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'claude-fable-5',
      providerId: 'xd',
    });

    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow('db closed');
    expect(pending.get('s1')).toBeDefined();
  });

  it('blocks the send for a cross-engine pick too when the marker cannot be persisted', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const { deps } = makeDeps({
      pendingSwitches: pending,
      onUserRouteSelectionLanded: async () => {
        throw new Error('db closed');
      },
    });
    await performSessionAgentSwitch(deps, { ...validParams });

    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow('db closed');
    expect(pending.get('s1')).toBeDefined();
  });
});

describe('远程 Agent:选模型时换 Agent 所在电脑', () => {
  it.each(['handoff-expired', 'drained-expired', 'no-live-expired', 'closing-expired',
    'runtime-replaced', 'own-close', 'user-takeover'] as const)(
    'admits forced shared relocation at its first actual mutation: %s', async mode => {
      let clock = 0, grantActive = true, inputCurrent = true, admitted = false;
      let historyRead = false, checksAfterHistory = 0;
      const source = { isTurnRunning: () => false, hasStartedClosing: () => mode === 'closing-expired' };
      let live: typeof source | null = mode === 'no-live-expired' ? null : source;
      const mutations: string[] = [];
      const assertCurrent = () => {
        if (!inputCurrent || (!admitted && (!grantActive || clock >= 10))) throw new Error('recovery is not current');
      };
      const { deps } = makeDeps({
        getSessionRow: vi.fn(async () => makeRow({ source: 'bot', agentDeviceId: 'share:owner' })),
        getLiveSession: () => live,
        listMessagesForHandoff: vi.fn(async () => {
          historyRead = true;
          if (mode === 'handoff-expired') clock = 11;
          if (mode === 'drained-expired') live = null;
          if (mode === 'runtime-replaced') live = { ...source };
          return [{ role: 'user', content: 'continue', createdAt: 1 }];
        }),
        closeSession: vi.fn(async () => {
          if (!live || live.hasStartedClosing()) return;
          mutations.push('close'); live = null; grantActive = false;
          if (mode === 'user-takeover') inputCurrent = false;
        }),
        applyAgentSwitchToDb: vi.fn(async () => { mutations.push('db'); }),
      });
      const result = performSessionAgentSwitch(deps, {
        sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-fable-5',
        providerId: 'xd', agentDeviceId: 'share:owner', applyNow: true,
        providerGroupRelocation: true, forceRelocation: true, assertSelectionCurrent: assertCurrent,
        beforeMutation: async () => {
          if (historyRead && ++checksAfterHistory === 2
            && ['drained-expired', 'no-live-expired', 'closing-expired'].includes(mode)) clock = 11;
        },
        onRelocationMutationStart: () => { assertCurrent(); admitted = true; },
      });
      if (mode === 'own-close') await expect(result).resolves.toMatchObject({ switched: true, engineReady: true });
      else await expect(result).rejects.toThrow(mode === 'runtime-replaced' ? 'runtime changed' : 'not current');
      expect(mutations).toEqual(mode === 'own-close' ? ['close', 'db'] : mode === 'user-takeover' ? ['close'] : []);
      expect(deps.insertBoundaryMessage).toHaveBeenCalledTimes(mode === 'own-close' ? 1 : 0);
      expect(deps.setPendingHandoff).toHaveBeenCalledTimes(mode === 'own-close' ? 1 : 0);
      expect(deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(mode === 'own-close' ? 1 : 0);
    },
  );

  it.each(['handoff', 'native-transfer', 'route-recheck'] as const)(
    'stops companion relocation when eligibility is revoked during %s', async phase => {
      let eligible = true;
      let routeChecks = 0;
      const { deps } = makeDeps({
        getSessionRow: vi.fn(async () => makeRow({ source: 'bot', workingDir: '/project', agentDeviceId: 'source' })),
        listMessagesForHandoff: vi.fn(async () => {
          if (phase === 'handoff') eligible = false;
          return [{ role: 'user', content: 'continue the task', createdAt: 1 }];
        }),
        relocateNativeHistory: vi.fn(async () => {
          if (phase === 'native-transfer') eligible = false;
          return 'transferred';
        }),
        assertModelRouteUsable: vi.fn(async () => {
          if (++routeChecks > 1 && phase === 'route-recheck') eligible = false;
          return undefined;
        }),
      });
      await expect(performSessionAgentSwitch(deps, {
        sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-fable-5',
        providerId: 'xd', agentDeviceId: 'target', applyNow: true, providerGroupRelocation: true,
        beforeMutation: async () => { if (!eligible) throw new Error('companion is no longer eligible'); },
      })).rejects.toThrow('companion is no longer eligible');
      expect(deps.closeSession).toHaveBeenCalledTimes(phase === 'handoff' ? 0 : 1);
      expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
      expect(deps.insertBoundaryMessage).not.toHaveBeenCalled();
      expect(deps.setPendingHandoff).not.toHaveBeenCalled();
      expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
    },
  );

  function relocationHarness(rowOverrides: Partial<AgentSwitchSessionRow> = {}) {
    const pending = createPendingAgentSwitchRegistry();
    const row = makeRow({ agentDeviceId: 'studio-mac', providerId: 'anthropic', ...rowOverrides });
    const selectSameAgentModel = vi.fn(async (id: string, intent: PendingAgentSwitchIntent) => {
      pending.set(id, intent);
      return { deferred: true };
    });
    const assertAgentDeviceRouteUsable = vi.fn(async () => undefined);
    const findParkedEngineSession = vi.fn(async () => ({
      sdkSessionId: 'sdk-parked',
      watermarkCreatedAt: 1,
      watermarkRowid: 1,
    }));
    const { deps, calls } = makeDeps({
      pendingSwitches: pending,
      getSessionRow: vi.fn(async () => row),
      selectSameAgentModel,
      assertAgentDeviceRouteUsable,
      findParkedEngineSession,
      describeAgentDevice: (deviceId) => (deviceId ? 'Studio Mac' : 'Office PC'),
    });
    return { deps, calls, pending, selectSameAgentModel, assertAgentDeviceRouteUsable, findParkedEngineSession };
  }

  const backToTaskComputer = {
    sessionId: 's1',
    targetAgentKind: 'claude-code',
    model: 'anthropic/claude-opus-5-5[1m]',
    providerId: 'xd',
    agentDeviceId: null,
  };

  it('同引擎改回任务所在电脑:登记带位置的完整切换意图,不走同引擎换模型', async () => {
    const h = relocationHarness();
    const result = await performSessionAgentSwitch(h.deps, backToTaskComputer);
    expect(result).toMatchObject({ deferred: true, switched: false });
    expect(h.selectSameAgentModel).not.toHaveBeenCalled();
    expect(h.assertAgentDeviceRouteUsable).not.toHaveBeenCalled();
    expect(h.pending.get('s1')).toMatchObject({ model: 'anthropic/claude-opus-5-5[1m]', targetAgentDeviceId: null });
    expect(h.calls).toEqual([]);
  });

  it('发送时落地:全量交接、不续接停泊会话、写入新位置并在分隔条记下两台电脑', async () => {
    const h = relocationHarness();
    await performSessionAgentSwitch(h.deps, backToTaskComputer);
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');

    expect(h.findParkedEngineSession).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending']);
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'cc',
      model: 'anthropic/claude-opus-5-5[1m]',
      providerId: 'xd',
      sdkSessionId: null,
      agentDeviceId: null,
    }));
    const boundary = vi.mocked(h.deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary).toMatchObject({
      fromAgentKind: 'cc',
      toAgentKind: 'cc',
      fromAgentDeviceId: 'studio-mac',
      toAgentDeviceId: null,
      fromAgentDeviceName: 'Studio Mac',
      toAgentDeviceName: 'Office PC',
      resumed: false,
    });
    expect(boundary.handoff).toContain('Claude Code (on a different computer)');
    expect(boundary).not.toHaveProperty('switchReason');
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('供应商组按用户确认、为了先用那台的配额换电脑：分隔条写明原因(provider-groups.md §6.2)', async () => {
    const h = relocationHarness();
    await performSessionAgentSwitch(h.deps, {
      ...backToTaskComputer,
      applyNow: true,
      providerGroupRelocation: true,
      providerGroupSwitchReason: 'quota-rebalance',
    });
    expect(vi.mocked(h.deps.insertBoundaryMessage).mock.calls[0][1]).toMatchObject({
      fromAgentDeviceId: 'studio-mac',
      toAgentDeviceId: null,
      switchReason: 'quota-rebalance',
    });
  });

  it('挪到另一台电脑:登记前与落地前都按那台的目录校验', async () => {
    const h = relocationHarness({ agentDeviceId: null, providerId: 'xd' });
    await performSessionAgentSwitch(h.deps, {
      ...backToTaskComputer,
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'studio-mac',
    });
    expect(h.assertAgentDeviceRouteUsable).toHaveBeenCalledWith('studio-mac', 'claude-code', 'claude-opus-5-5', 'anthropic');
    expect(h.pending.get('s1')).toMatchObject({ targetAgentDeviceId: 'studio-mac' });

    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.assertAgentDeviceRouteUsable).toHaveBeenCalledTimes(2);
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: 'studio-mac' }));
  });

  it('那台电脑没有这个模型:选择时直接拒绝,不留意图', async () => {
    const h = relocationHarness({ agentDeviceId: null });
    h.assertAgentDeviceRouteUsable.mockRejectedValueOnce(new Error('not offered'));
    await expect(performSessionAgentSwitch(h.deps, {
      ...backToTaskComputer,
      agentDeviceId: 'studio-mac',
    })).rejects.toThrow('not offered');
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('不带位置(旧控制端 / 内部调用)保持原位置,同引擎仍走换模型', async () => {
    const h = relocationHarness();
    const { agentDeviceId: _omit, ...withoutLocation } = backToTaskComputer;
    await performSessionAgentSwitch(h.deps, withoutLocation);
    expect(h.selectSameAgentModel).toHaveBeenCalledTimes(1);
    expect(h.pending.get('s1')?.targetAgentDeviceId).toBeUndefined();
  });

  it('换位置在发送时失败:挡住这次发送并保留意图,不悄悄留在原来那台继续', async () => {
    const h = relocationHarness({ agentDeviceId: null });
    await performSessionAgentSwitch(h.deps, { ...backToTaskComputer, agentDeviceId: 'studio-mac' });
    h.assertAgentDeviceRouteUsable.mockRejectedValueOnce(new Error('offline'));
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toThrow('offline');
    expect(h.pending.get('s1')).toMatchObject({ targetAgentDeviceId: 'studio-mac' });
    expect(h.calls).toEqual([]);
  });

  it('供应商组替分享的人换电脑:位置不变也强制全量交接、新建会话,分隔条不写电脑名', async () => {
    const h = relocationHarness({ agentDeviceId: 'share:alice-share', providerId: 'alice-anthropic' });
    const result = await performSessionAgentSwitch(h.deps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: 'anthropic/claude-opus-5-5[1m]',
      providerId: 'alice-anthropic',
      agentDeviceId: 'share:alice-share',
      applyNow: true,
      forceRelocation: true,
    });
    expect(result).toMatchObject({ switched: true });
    expect(h.selectSameAgentModel).not.toHaveBeenCalled();
    expect(h.findParkedEngineSession).not.toHaveBeenCalled();
    expect(h.assertAgentDeviceRouteUsable).toHaveBeenCalledWith('share:alice-share', 'claude-code', 'anthropic/claude-opus-5-5[1m]', 'alice-anthropic');
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({ sdkSessionId: null }));
    const boundary = vi.mocked(h.deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary).toMatchObject({
      fromAgentDeviceId: 'share:alice-share',
      toAgentDeviceId: 'share:alice-share',
      fromAgentDeviceName: null,
      toAgentDeviceName: null,
      resumed: false,
    });
    expect(boundary.handoff).toContain('Claude Code (on a different computer)');
  });

  it('强制换电脑只认内部立即执行:选择器登记与任务所在电脑上的任务都不受影响', async () => {
    const staged = relocationHarness({ agentDeviceId: 'share:alice-share' });
    await performSessionAgentSwitch(staged.deps, {
      ...backToTaskComputer,
      agentDeviceId: 'share:alice-share',
      forceRelocation: true,
    });
    expect(staged.selectSameAgentModel).toHaveBeenCalledTimes(1);
    expect(staged.calls).toEqual([]);

    const local = relocationHarness({ agentDeviceId: null });
    const result = await performSessionAgentSwitch(local.deps, {
      ...backToTaskComputer,
      applyNow: true,
      forceRelocation: true,
    });
    expect(result).toMatchObject({ switched: false });
    expect(local.deps.insertBoundaryMessage).not.toHaveBeenCalled();
  });

  it.each(['lead', 'worker'])('协同任务 %s:用户换电脑与普通任务一样登记意图,发送时落地', async (orcaRole) => {
    const h = relocationHarness({ orcaRole, agentDeviceId: null, providerId: 'xd' });
    await performSessionAgentSwitch(h.deps, {
      ...backToTaskComputer,
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'share:alice-share',
    });
    expect(h.selectSameAgentModel).not.toHaveBeenCalled();
    expect(h.assertAgentDeviceRouteUsable).toHaveBeenCalledWith('share:alice-share', 'claude-code', 'claude-opus-5-5', 'anthropic');
    expect(h.pending.get('s1')).toMatchObject({ targetAgentDeviceId: 'share:alice-share' });

    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentDeviceId: 'share:alice-share',
      sdkSessionId: null,
    }));
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('协同任务:供应商组内部的立即换位置照常可用(同引擎同模型)', async () => {
    const lead = relocationHarness({ orcaRole: 'lead', model: 'anthropic/claude-opus-5-5[1m]' });
    const result = await performSessionAgentSwitch(lead.deps, {
      ...backToTaskComputer,
      providerId: 'anthropic',
      agentDeviceId: 'office-pc',
      applyNow: true,
      providerGroupRelocation: true,
    });
    expect(result).toMatchObject({ switched: true });
    expect(lead.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentDeviceId: 'office-pc',
      model: 'anthropic/claude-opus-5-5[1m]',
      sdkSessionId: null,
    }));

    const worker = relocationHarness({ orcaRole: 'worker', model: 'anthropic/claude-opus-5-5[1m]' });
    await expect(performSessionAgentSwitch(worker.deps, {
      ...backToTaskComputer,
      agentDeviceId: 'office-pc',
      applyNow: true,
      providerGroupRelocation: true,
    })).resolves.toMatchObject({ switched: true });
  });

  it.each([
    { orcaRole: null, orcaRemoteLead: JSON.stringify({ leadDeviceId: 'lead-device', leadSessionId: 'lead-1', workerLabel: 'worker' }) },
    { orcaRole: null, orcaRemoteLead: JSON.stringify({ leadDeviceId: 'lead-device', leadSessionId: 'lead-1', workerLabel: 'worker', releasedAt: 1 }) },
  ])('execution-device Worker moves its Agent like a normal task (2026-11-12): %j', async (identity) => {
    const row = { ...identity, model: 'anthropic/claude-opus-5-5[1m]' };
    const { agentDeviceId: _omit, ...withoutLocation } = backToTaskComputer;
    const userMove = relocationHarness(row);
    await expect(performSessionAgentSwitch(userMove.deps, { ...backToTaskComputer, agentDeviceId: 'share:s-1' }))
      .resolves.toMatchObject({ deferred: true, switched: false });
    expect(userMove.assertAgentDeviceRouteUsable).toHaveBeenCalled();
    expect(userMove.pending.get('s1')).toMatchObject({ targetAgentDeviceId: 'share:s-1' });
    expect(userMove.calls).toEqual([]);
    await applyPendingAgentSwitchIfIdle(userMove.deps, 's1');
    expect(userMove.findParkedEngineSession).not.toHaveBeenCalled();
    expect(userMove.calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending']);
    expect(userMove.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentDeviceId: 'share:s-1',
      sdkSessionId: null,
    }));
    expect(userMove.pending.get('s1')).toBeUndefined();
    const otherModel = relocationHarness(row);
    await expect(performSessionAgentSwitch(otherModel.deps, {
      ...withoutLocation,
      model: 'claude-sonnet-5',
      applyNow: true,
    })).resolves.toMatchObject({ switched: false });
    const otherEngine = relocationHarness(row);
    await expect(performSessionAgentSwitch(otherEngine.deps, {
      ...withoutLocation,
      targetAgentKind: 'codex',
      applyNow: true,
      })).resolves.toMatchObject({ switched: true });
  });

  it.each([undefined, null, 'office-pc'])('scheduled execution-device Worker applies the saved location: %j', async (agentDeviceId) => {
    const h = relocationHarness({ agentDeviceId: null, orcaRole: null,
      orcaRemoteLead: JSON.stringify({ leadDeviceId: 'lead-device', leadSessionId: 'lead-1', workerLabel: 'worker' }),
    });
    const choice: ScheduledModelSelection = { agentKind: 'codex', agentDeviceId,
      model: 'gpt-5.5', providerId: 'openai', effort: null, fastMode: false };
    const applyModel = vi.fn(async () => {});
    const result = applyScheduledModelSelection(choice, {
      getTarget: async () => ({ agentKind: 'claude-code', agentDeviceId: null, status: 'active' }),
      isBusy: () => false,
      resolveSelection: async (value) => value,
      switchHarness: (value) => performSessionAgentSwitch({ ...h.deps, pendingSwitches: undefined }, {
        sessionId: 's1', targetAgentKind: value.agentKind, model: value.model,
        agentDeviceId: value.agentDeviceId, providerId: value.providerId,
        effort: value.effort, fastMode: value.fastMode, applyNow: true, configStaged: true,
      }),
      applyModel,
    });
    const expected = agentDeviceId ?? null;
    await expect(result).resolves.toMatchObject({ agentKind: 'codex', agentDeviceId: expected });
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentKind: 'codex', ...(agentDeviceId ? { agentDeviceId } : {}),
    }));
    expect(applyModel).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'codex', agentDeviceId: expected }));
  });

  it('协同 Lead 离开远程电脑:关闭旧远程会话遇链路错误仍提交新位置', async () => {
    const linkError = Object.assign(
      new Error('[REMOTE_AGENT_UNAVAILABLE] [DEVICE_LINK_DEVICE_OFFLINE] target offline'),
      { code: 'DEVICE_OFFLINE' },
    );
    const applyNow = relocationHarness({ orcaRole: 'lead', agentDeviceId: 'office-pc' });
    vi.mocked(applyNow.deps.closeSession).mockImplementationOnce(async () => {
      applyNow.calls.push('close');
      throw linkError;
    });
    await expect(
      performSessionAgentSwitch(applyNow.deps, { ...backToTaskComputer, applyNow: true }),
    ).resolves.toMatchObject({ switched: true });
    expect(applyNow.deps.applyAgentSwitchToDb).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: null }),
    );
    expect(applyNow.deps.bootstrapSwitchedSession).toHaveBeenCalledWith('s1');
    expect(applyNow.deps.log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/returning|home|close/i),
      expect.objectContaining({ sessionId: 's1', code: expect.any(String) }),
    );
    expect(applyNow.calls).toEqual(['close', 'db', 'provider', 'boundary', 'pending', 'bootstrap']);

    const pending = relocationHarness({ orcaRole: 'lead', agentDeviceId: 'office-pc' });
    await performSessionAgentSwitch(pending.deps, backToTaskComputer);
    vi.mocked(pending.deps.closeSession).mockImplementationOnce(async () => {
      pending.calls.push('close');
      throw linkError;
    });
    await expect(applyPendingAgentSwitchIfIdle(pending.deps, 's1')).resolves.toBeUndefined();
    expect(pending.deps.applyAgentSwitchToDb).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: null }),
    );
    expect(pending.pending.get('s1')).toBeUndefined();
  });

  it('协同 Lead 离开远程电脑:关闭失败非链路类仍中止且不写库', async () => {
    const h = relocationHarness({ orcaRole: 'lead', agentDeviceId: 'office-pc' });
    vi.mocked(h.deps.closeSession).mockImplementationOnce(async () => {
      h.calls.push('close');
      throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Cindy on the other computer is too old');
    });
    await expect(
      performSessionAgentSwitch(h.deps, { ...backToTaskComputer, applyNow: true }),
    ).rejects.toThrow(/REMOTE_AGENT_PEER_TOO_OLD/);
    expect(h.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['close']);

    const unavailable = relocationHarness({ orcaRole: 'lead', agentDeviceId: 'office-pc' });
    vi.mocked(unavailable.deps.closeSession).mockRejectedValueOnce(
      new Error('[REMOTE_AGENT_UNAVAILABLE] the agent did not start on that computer'),
    );
    await expect(
      performSessionAgentSwitch(unavailable.deps, { ...backToTaskComputer, applyNow: true }),
    ).rejects.toThrow(/REMOTE_AGENT_UNAVAILABLE/);
    expect(unavailable.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it.each([
    ['DEVICE_OFFLINE', 'target device offline'],
    ['INVOKE_TIMEOUT', 'invoke timed out'],
    ['DEVICE_UNRESPONSIVE', 'device unresponsive'],
    ['NOT_CONNECTED', 'not connected'],
    ['LINK_NOT_OPEN', 'link not open'],
    ['PEER_RESET', 'peer reset'],
    ['BACKPRESSURE', 'request expired before socket write within 10000ms'],
  ] as const)('协同 Lead 离开远程电脑:remoteAgentLinkError(%s) 后仍提交新位置', async (code, message) => {
    const wrapped = remoteAgentLinkError(Object.assign(new Error(message), { code }));
    const h = relocationHarness({ orcaRole: 'lead', agentDeviceId: 'office-pc' });
    vi.mocked(h.deps.closeSession).mockImplementationOnce(async () => {
      h.calls.push('close');
      throw wrapped;
    });
    await expect(
      performSessionAgentSwitch(h.deps, { ...backToTaskComputer, applyNow: true }),
    ).resolves.toMatchObject({ switched: true });
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: null }),
    );
    expect(h.deps.log.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(h.deps.log.warn).mock.calls[0][1]).toEqual({ sessionId: 's1', code });
  });

  it.each([
    ['REMOTE_DISABLED', 'remote control is disabled'],
    ['CHANNEL_NOT_ALLOWED', "channel 'remote-agent' not allowed remotely"],
    ['ACCESS_REVOKED', 'access revoked'],
    ['VERSION_MISMATCH', 'version mismatch'],
    [undefined, '[REMOTE_AGENT_UNAVAILABLE] the agent did not start on that computer'],
    ['TIMEOUT', 'local timeout'],
  ] as const)('协同 Lead 离开远程电脑:非链路码 %s 仍中止且不写库', async (code, message) => {
    const wrapped = code === undefined
      ? new Error(message)
      : remoteAgentLinkError(Object.assign(new Error(message), { code }));
    const h = relocationHarness({ orcaRole: 'lead', agentDeviceId: 'office-pc' });
    vi.mocked(h.deps.closeSession).mockImplementationOnce(async () => {
      throw wrapped;
    });
    await expect(
      performSessionAgentSwitch(h.deps, { ...backToTaskComputer, applyNow: true }),
    ).rejects.toBeDefined();
    expect(h.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('普通任务关闭旧远程会话遇链路错误仍中止', async () => {
    const wrapped = remoteAgentLinkError(
      Object.assign(new Error('request expired before socket write within 10000ms'), { code: 'BACKPRESSURE' }),
    );
    const h = relocationHarness({ agentDeviceId: 'office-pc' });
    vi.mocked(h.deps.closeSession).mockImplementationOnce(async () => {
      throw wrapped;
    });
    await expect(
      performSessionAgentSwitch(h.deps, { ...backToTaskComputer, applyNow: true }),
    ).rejects.toThrow(/BACKPRESSURE|REMOTE_AGENT_UNAVAILABLE/);
    expect(h.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('协同 Worker 关闭旧远程会话遇链路错误仍中止(容错只给 Lead)', async () => {
    const wrapped = remoteAgentLinkError(
      Object.assign(new Error('target device offline'), { code: 'DEVICE_OFFLINE' }),
    );
    const h = relocationHarness({ orcaRole: 'worker', agentDeviceId: 'office-pc' });
    vi.mocked(h.deps.closeSession).mockImplementationOnce(async () => {
      throw wrapped;
    });
    await expect(
      performSessionAgentSwitch(h.deps, { ...backToTaskComputer, applyNow: true }),
    ).rejects.toThrow(/REMOTE_AGENT_UNAVAILABLE|offline/);
    expect(h.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('非法位置参数被拒绝', async () => {
    const h = relocationHarness();
    await expect(performSessionAgentSwitch(h.deps, { ...backToTaskComputer, agentDeviceId: 'bad id!' }))
      .rejects.toThrow(/INVALID_PARAMS/);
    await expect(performSessionAgentSwitch(h.deps, { ...backToTaskComputer, agentDeviceId: 42 }))
      .rejects.toThrow(/INVALID_PARAMS/);
  });

  it('IPC 第 7 参带位置透传;意图投影带上位置', async () => {
    const h = relocationHarness();
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, h.deps);
    await ipc.invoke(
      MAKER_INVOKE.SWITCH_SESSION_AGENT,
      's1', 'claude-code', 'anthropic/claude-opus-5-5[1m]', 'xd', undefined, undefined,
      { agentDeviceId: null },
    );
    await expect(ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, 's1')).resolves.toMatchObject({
      model: 'anthropic/claude-opus-5-5[1m]',
      agentDeviceId: null,
    });
  });

  it('passes a local window acknowledgement to same-Agent selection but rejects remote claims', async () => {
    const h = relocationHarness({ orcaRole: 'worker', agentDeviceId: null });
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, h.deps);
    const select = (confirmedContextWindow: unknown) => ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT,
      's1', 'claude-code', 'small-model', 'xd', 'high', false, { confirmedContextWindow });
    await select(200000);
    expect(h.pending.get('s1')?.confirmedContextWindow).toBe(200000);
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel: MAKER_INVOKE.SWITCH_SESSION_AGENT },
      () => select(100000))).rejects.toThrow(/PRECONDITION_FAILED/);
    for (const invalid of [0, -1, 1.5, Number.NaN, '200000']) {
      await expect(select(invalid)).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(h.pending.get('s1')?.confirmedContextWindow).toBe(200000);
  });
});

describe('换到供应商组那一项：由组选一台能用的电脑(provider-groups.md §6)', () => {
  function groupHarness(resolve: MakerSessionAgentSwitchHandlerDeps['resolveProviderGroupTarget']) {
    const pending = createPendingAgentSwitchRegistry();
    const row = makeRow({ agentDeviceId: null, providerId: 'xd' });
    const resolveProviderGroupTarget = vi.fn(resolve);
    const { deps } = makeDeps({
      pendingSwitches: pending,
      getSessionRow: vi.fn(async () => row),
      assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
      resolveProviderGroupTarget,
    });
    return { deps, pending, resolveProviderGroupTarget };
  }
  const toGroup = {
    sessionId: 's1',
    targetAgentKind: 'claude-code',
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    agentDeviceId: 'group-host',
  };

  it('登记时不选，发送时按组此刻的状态选一台，换到那台', async () => {
    const h = groupHarness(async () => ({ agentDeviceId: 'office-pc', providerId: 'anthropic-2' }));
    await performSessionAgentSwitch(h.deps, toGroup);
    expect(h.resolveProviderGroupTarget).not.toHaveBeenCalled();
    expect(h.pending.get('s1')).toMatchObject({ targetAgentDeviceId: 'group-host' });

    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.resolveProviderGroupTarget).toHaveBeenCalledWith('s1', {
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'group-host',
      current: { agentDeviceId: null, providerId: 'xd' },
    });
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentDeviceId: 'office-pc',
      providerId: 'anthropic-2',
    }));
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('不是组那一项时照用户选的位置换', async () => {
    const h = groupHarness(async () => null);
    await performSessionAgentSwitch(h.deps, toGroup);
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentDeviceId: 'group-host',
      providerId: 'anthropic',
    }));
  });

  it('绑定保存失败不重放已提交的跨电脑切换，仍保留交接并消费意图', async () => {
    const commitBinding = vi.fn(async () => { throw new Error('binding file lock timeout'); });
    const h = groupHarness(async () => ({ agentDeviceId: 'office-pc', providerId: 'anthropic-2', commitBinding }));
    await performSessionAgentSwitch(h.deps, toGroup);
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1', { bootstrapAfterSwitch: true })).resolves.toBeUndefined();
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledTimes(1);
    expect(h.deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromAgentDeviceId: null, toAgentDeviceId: 'office-pc', handoff: expect.stringContaining('你好'),
    }));
    expect(h.deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('你好'), undefined);
    expect(h.deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(1);
    expect(h.pending.get('s1')).toBeUndefined();
    expect(h.deps.log.warn).toHaveBeenCalledWith(
      'agent-switch: provider group binding save failed after switch committed',
      { sessionId: 's1', err: 'binding file lock timeout' },
    );
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.deps.applyAgentSwitchToDb).toHaveBeenCalledTimes(1);
    expect(commitBinding).toHaveBeenCalledTimes(1);
  });

  it('切换提交失败时不写组绑定，保留选择等待重试', async () => {
    const commitBinding = vi.fn(async () => undefined);
    const h = groupHarness(async () => ({ agentDeviceId: 'office-pc', providerId: 'anthropic-2', commitBinding }));
    vi.mocked(h.deps.applyAgentSwitchToDb).mockRejectedValueOnce(new Error('db write failed'));
    await performSessionAgentSwitch(h.deps, toGroup);
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toThrow('db write failed');
    expect(commitBinding).not.toHaveBeenCalled();
    expect(h.pending.get('s1')).toBeDefined();
    expect(h.deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('组选回当前位置：模型已应用后绑定失败不保留或重放选择', async () => {
    const commitBinding = vi.fn(async () => { throw new Error('disk write failed'); });
    const h = groupHarness(async () => ({ agentDeviceId: null, providerId: 'xd', commitBinding }));
    const select = vi.fn(async () => ({ deferred: false }));
    h.deps.selectSameAgentModel = select;
    await performSessionAgentSwitch(h.deps, toGroup);
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(h.pending.get('s1')).toBeUndefined();
    await applyPendingAgentSwitchIfIdle(h.deps, 's1');
    expect(select).toHaveBeenCalledTimes(1);
    expect(commitBinding).toHaveBeenCalledTimes(1);
    expect(h.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('组里都不能用：不换、不发，意图留着', async () => {
    const h = groupHarness(async () => {
      throw new Error('[REMOTE_AGENT_GROUP_UNAVAILABLE] no computer in the provider group can run this task right now');
    });
    await performSessionAgentSwitch(h.deps, toGroup);
    await expect(applyPendingAgentSwitchIfIdle(h.deps, 's1')).rejects.toThrow('REMOTE_AGENT_GROUP_UNAVAILABLE');
    expect(h.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
    expect(h.pending.get('s1')).toBeDefined();
  });

  it('供应商组自己换电脑时不再经组选一次', async () => {
    const h = groupHarness(async () => ({ agentDeviceId: 'office-pc', providerId: 'anthropic-2' }));
    await performSessionAgentSwitch(h.deps, { ...toGroup, applyNow: true, providerGroupRelocation: true });
    expect(h.resolveProviderGroupTarget).not.toHaveBeenCalled();
  });

  it('组把这次换电脑选回了当前位置时，新模型还是要落地，不能被同引擎同位置的 no-op 悄悄丢弃(greptile-apps P1, PR #5792 review)', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const row = makeRow({ agentKind: 'cc', model: 'claude-fable-5', providerId: 'xd', agentDeviceId: null });
    const selectSameAgentModel = vi.fn(async (_id: string, intent: PendingAgentSwitchIntent) => {
      row.model = intent.model;
      row.providerId = intent.providerId ?? null;
      return { deferred: false };
    });
    const resolveProviderGroupTarget = vi.fn(async () => ({ agentDeviceId: null, providerId: 'xd' }));
    const { deps } = makeDeps({
      pendingSwitches: pending,
      getSessionRow: vi.fn(async () => row),
      assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
      resolveProviderGroupTarget,
      selectSameAgentModel,
    });
    const toGroupNewModel = {
      sessionId: 's1',
      targetAgentKind: 'claude-code' as const,
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'group-host',
    };
    await performSessionAgentSwitch(deps, toGroupNewModel);
    expect(pending.get('s1')).toMatchObject({ model: 'claude-opus-5-5', targetAgentDeviceId: 'group-host' });

    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(resolveProviderGroupTarget).toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: 'group-host' }));
    expect(selectSameAgentModel).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ model: 'claude-opus-5-5', providerId: 'xd' }),
      true,
      expect.any(Function),
      undefined,
    );
    expect(row.model).toBe('claude-opus-5-5');
    expect(pending.get('s1')).toBeUndefined();
  });

  it.each(['lead', 'worker', 'remote-worker'])('协同任务 %s:组选回当前位置时按交接重建,不走需要点选窗口确认的原地换模型', async (role) => {
    const orcaRole = role === 'remote-worker' ? null : role;
    const orcaRemoteLead = role === 'remote-worker'
      ? JSON.stringify({ leadDeviceId: 'lead-device', leadSessionId: 'lead-1', workerLabel: 'worker' })
      : null;
    const pending = createPendingAgentSwitchRegistry();
    const row = makeRow({ agentKind: 'cc', model: 'claude-fable-5', providerId: 'xd', agentDeviceId: null, orcaRole, orcaRemoteLead });
    const selectSameAgentModel = vi.fn(async () => ({ deferred: false }));
    const commitBinding = vi.fn(async () => undefined);
    const { deps } = makeDeps({
      pendingSwitches: pending,
      getSessionRow: vi.fn(async () => row),
      assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
      resolveProviderGroupTarget: vi.fn(async () => ({ agentDeviceId: null, providerId: 'xd', commitBinding })),
      selectSameAgentModel,
    });
    await performSessionAgentSwitch(deps, { ...toGroup, model: 'claude-haiku-5-5' });
    await applyPendingAgentSwitchIfIdle(deps, 's1');

    expect(selectSameAgentModel).not.toHaveBeenCalled();
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      model: 'claude-haiku-5-5',
      providerId: 'xd',
      sdkSessionId: null,
    }));
    expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: expect.anything() }));
    expect(deps.insertBoundaryMessage).toHaveBeenCalledWith('s1', expect.objectContaining({
      fromModel: 'claude-fable-5',
      toModel: 'claude-haiku-5-5',
      resumed: false,
    }));
    expect(deps.setPendingHandoff).toHaveBeenCalledTimes(1);
    expect(commitBinding).toHaveBeenCalledTimes(1);
    expect(pending.get('s1')).toBeUndefined();
  });

  it('协同任务已在另一台电脑:组选回那台时提交带上位置,窗口按那台的目录判断', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const row = makeRow({ agentKind: 'cc', model: 'claude-fable-5', providerId: 'xd', agentDeviceId: 'studio-mac', orcaRole: 'lead' });
    const { deps } = makeDeps({
      pendingSwitches: pending,
      getSessionRow: vi.fn(async () => row),
      assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
      resolveProviderGroupTarget: vi.fn(async () => ({ agentDeviceId: 'studio-mac', providerId: 'xd' })),
      selectSameAgentModel: vi.fn(async () => ({ deferred: false })),
    });
    await performSessionAgentSwitch(deps, { ...toGroup, model: 'claude-haiku-5-5' });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
      model: 'claude-haiku-5-5',
      agentDeviceId: 'studio-mac',
      sdkSessionId: null,
    }));
  });

  it('clears stale provider-group binding after DB commit and before bootstrap when switching to a standalone builtin route', async () => {
    const order: string[] = [];
    const pending = createPendingAgentSwitchRegistry();
    let row = makeRow({ agentKind: 'cc', model: 'claude-opus-5-5', providerId: 'anthropic', agentDeviceId: 'mac-mini' });
    const clearProviderGroupBinding = vi.fn(async () => { order.push('clear'); });
    const { deps } = makeDeps({
      pendingSwitches: pending,
      getSessionRow: vi.fn(async () => ({ ...row })),
      resolveProviderGroupTarget: vi.fn(async () => null),
      clearProviderGroupBinding,
      applyAgentSwitchToDb: vi.fn(async (_id, patch) => {
        order.push('db');
        row = { ...row, ...patch, providerId: patch.providerId ?? null, agentDeviceId: patch.agentDeviceId ?? null };
      }),
      bootstrapSwitchedSession: vi.fn(async () => { order.push('bootstrap'); }),
    });

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-opus-5-5',
      providerId: 'anthropic', agentDeviceId: null,
    });
    expect(clearProviderGroupBinding).not.toHaveBeenCalled();

    await applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true });
    expect(clearProviderGroupBinding).toHaveBeenCalledTimes(1);
    expect(clearProviderGroupBinding).toHaveBeenCalledWith('s1');
    expect(order).toEqual(['db', 'clear', 'bootstrap']);
  });

  it('clears stale provider-group binding for internal Smart Routing switches off a remote group, while preserving DB rollback on failure', async () => {
    const clearProviderGroupBinding = vi.fn(async () => undefined);
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentKind: 'cc', model: 'claude-opus-5-5', providerId: 'anthropic', agentDeviceId: 'mac-mini' })),
      resolveProviderGroupTarget: vi.fn(async () => null),
      clearProviderGroupBinding,
    });

    vi.mocked(deps.applyAgentSwitchToDb).mockRejectedValueOnce(new Error('db write failed'));
    await expect(performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-opus-5-5',
      providerId: 'anthropic', agentDeviceId: null, applyNow: true, configStaged: true, preserveModelGroupBinding: true,
    })).rejects.toThrow('db write failed');
    expect(clearProviderGroupBinding).not.toHaveBeenCalled();

    await performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-opus-5-5',
      providerId: 'anthropic', agentDeviceId: null, applyNow: true, configStaged: true, preserveModelGroupBinding: true,
    });
    expect(clearProviderGroupBinding).toHaveBeenCalledTimes(1);
    expect(clearProviderGroupBinding).toHaveBeenCalledWith('s1');
  });

  it('preserves provider-group binding on internal group relocation, group-resolved target, and same-device same-provider engine switch', async () => {
    const clearProviderGroupBinding = vi.fn(async () => undefined);
    const makeSwitchDeps = (rowOverride: Partial<AgentSwitchSessionRow>, resolved?: { agentDeviceId: string | null; providerId: string | null }) => makeDeps({
      getSessionRow: vi.fn(async () => makeRow(rowOverride)),
      assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
      resolveProviderGroupTarget: vi.fn(async () => resolved ?? null),
      clearProviderGroupBinding,
    }).deps;

    await performSessionAgentSwitch(makeSwitchDeps({ agentDeviceId: 'mac-mini', providerId: 'anthropic' }), {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-opus-5-5',
      providerId: 'anthropic', agentDeviceId: null, applyNow: true, providerGroupRelocation: true,
    });
    await performSessionAgentSwitch(makeSwitchDeps({ agentDeviceId: 'mac-mini', providerId: 'anthropic' }, { agentDeviceId: 'office-pc', providerId: 'anthropic' }), {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-opus-5-5',
      providerId: 'anthropic', agentDeviceId: 'group-host', applyNow: true,
    });
    await performSessionAgentSwitch(makeSwitchDeps({ agentKind: 'cc', agentDeviceId: 'mac-mini', providerId: 'anthropic' }), {
      sessionId: 's1', targetAgentKind: 'pi', model: 'claude-opus-5-5',
      providerId: 'anthropic', agentDeviceId: 'mac-mini', applyNow: true,
    });
    expect(clearProviderGroupBinding).not.toHaveBeenCalled();
  });

  it('passes keepLocalBinding when an implicit same-device provider becomes explicit and clears on same-engine provider switch', async () => {
    const clearProviderGroupBinding = vi.fn(async () => undefined);
    const { deps: implicitDeps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentKind: 'cc', agentDeviceId: null, providerId: null })),
      resolveProviderGroupTarget: vi.fn(async () => null),
      clearProviderGroupBinding,
    });
    await performSessionAgentSwitch(implicitDeps, {
      sessionId: 's1', targetAgentKind: 'pi', model: 'claude-opus-5-5',
      providerId: 'anthropic', agentDeviceId: null, applyNow: true,
    });
    expect(clearProviderGroupBinding).toHaveBeenCalledWith('s1', {
      keepLocalBinding: { agentDeviceId: null, providerId: 'anthropic' },
    });

    clearProviderGroupBinding.mockClear();
    const { deps: sameEngineDeps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentKind: 'cc', agentDeviceId: null, providerId: 'anthropic' })),
      selectSameAgentModel: vi.fn(async () => ({ deferred: false })),
      clearProviderGroupBinding,
    });
    await performSessionAgentSwitch(sameEngineDeps, {
      sessionId: 's1', targetAgentKind: 'claude-code', model: 'claude-opus-5-5',
      providerId: 'anthropic-2', agentDeviceId: null,
    });
    expect(clearProviderGroupBinding).toHaveBeenCalledTimes(1);
    expect(clearProviderGroupBinding).toHaveBeenCalledWith('s1');
  });
});

describe('relocateForFreshStart (opening a task elsewhere when its own computer failed to start)', () => {
  it('drops the native session, records the move from the failed computer and leaves a full handoff for the next send', async () => {
    const { deps, calls } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentDeviceId: 'studio', providerId: 'anthropic-1' })),
      describeAgentDevice: vi.fn((id: string | null) => (id ? `PC ${id}` : null)),
    });
    await relocateForFreshStart(deps, {
      sessionId: 's1',
      agentDeviceId: 'studio',
      providerId: 'anthropic-1',
      from: { agentDeviceId: 'mini', providerId: 'anthropic' },
    });

    expect(calls).toEqual(['db', 'provider', 'boundary', 'pending']);
    expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'cc',
      model: 'claude-fable-5',
      providerId: 'anthropic-1',
      sdkSessionId: null,
      agentDeviceId: 'studio',
    });
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary).toMatchObject({
      fromAgentKind: 'cc',
      toAgentKind: 'cc',
      fromProviderId: 'anthropic',
      toProviderId: 'anthropic-1',
      fromAgentDeviceId: 'mini',
      toAgentDeviceId: 'studio',
      fromAgentDeviceName: 'PC mini',
      toAgentDeviceName: 'PC studio',
      fromSdkSessionId: 'sdk-old',
      resumed: false,
    });
    const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0][1];
    expect(handoff).toContain('你好!');
    expect(boundary.handoff).toBe(handoff);
  });

  it('hides computer names when the provider group of a share picks the computer', async () => {
    const { deps } = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({ agentDeviceId: 'share:s1', providerId: 'anthropic' })),
      describeAgentDevice: vi.fn(() => 'Friend PC'),
    });
    await relocateForFreshStart(deps, {
      sessionId: 's1',
      agentDeviceId: 'share:s1',
      providerId: 'anthropic',
      sharedRelocation: true,
    });
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.fromAgentDeviceName).toBeNull();
    expect(boundary.toAgentDeviceName).toBeNull();
    expect(deps.setPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it('rechecks the deferred handoff generation at publication, before publishing its pending text', async () => {
    let generation = 0;
    const { deps } = makeDeps({
      readPendingHandoffGeneration: () => generation,
      insertBoundaryMessage: vi.fn(async (_id, _body, publication) => {
        generation++;
        publication!.beforePublish();
        publication!.onPublished();
        return 'boundary';
      }),
    });
    const relocation = await relocateForFreshStart(deps, {
      sessionId: 's1', agentDeviceId: 'share:s1', providerId: 'anthropic',
      sharedRelocation: true, deferSharedCommit: true,
    });
    await expect(relocation.commit!()).rejects.toThrow('Session history changed during agent relocation');
    expect(deps.insertBoundaryMessage).toHaveBeenCalledOnce();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('allows shared fresh-start handoff for a shared plugin engine while keeping non-shared acp relocation rejected', async () => {
    const shared = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        agentDeviceId: 'share:s-agy',
        sdkSessionId: 'old-agy-native',
      })),
      resolveHandoffWindow: vi.fn(async () => 200_000),
      describePluginEngine: vi.fn(() => 'Antigravity'),
    });
    const res = await relocateForFreshStart(shared.deps, {
      sessionId: 's1',
      agentDeviceId: 'share:s-agy',
      providerId: 'acp-plugin:antigravity:agy',
      sharedRelocation: true,
    });
    expect(res.nativeId).toBeNull();
    expect(shared.deps.resolveHandoffWindow).not.toHaveBeenCalled();
    expect(shared.deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', {
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:antigravity:agy',
      sdkSessionId: null,
      agentDeviceId: 'share:s-agy',
    });
    const boundary = vi.mocked(shared.deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary).toMatchObject({
      fromAgentKind: 'acp',
      toAgentKind: 'acp',
      fromSdkSessionId: 'old-agy-native',
      fromEngineName: 'Antigravity',
      toEngineName: 'Antigravity',
      fromAgentDeviceName: null,
      toAgentDeviceName: null,
    });
    expect(shared.deps.setPendingHandoff).toHaveBeenCalledTimes(1);

    const nonShared = makeDeps({
      getSessionRow: vi.fn(async () => makeRow({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        agentDeviceId: 'studio-mac',
      })),
    });
    await expect(relocateForFreshStart(nonShared.deps, {
      sessionId: 's1',
      agentDeviceId: 'other-mac',
      providerId: 'acp-plugin:antigravity:agy',
    })).rejects.toThrow('plugin engine');
  });

  it('still leaves the handoff when the boundary row cannot be written', async () => {
    const { deps, calls } = makeDeps({
      insertBoundaryMessage: vi.fn(async () => {
        throw new Error('disk full');
      }),
    });
    await relocateForFreshStart(deps, { sessionId: 's1', agentDeviceId: 'studio', providerId: 'xd' });
    expect(calls).toEqual(['db', 'provider', 'pending']);
  });

  it('refuses a task that is gone or has no model', async () => {
    const gone = makeDeps({ getSessionRow: vi.fn(async () => null) });
    await expect(relocateForFreshStart(gone.deps, { sessionId: 's1', agentDeviceId: 'studio', providerId: 'xd' }))
      .rejects.toMatchObject({ message: expect.stringContaining('not found') });
    const noModel = makeDeps({ getSessionRow: vi.fn(async () => makeRow({ model: null })) });
    await expect(relocateForFreshStart(noModel.deps, { sessionId: 's1', agentDeviceId: 'studio', providerId: 'xd' }))
      .rejects.toBeTruthy();
    expect(noModel.deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  });

  it('persists routeChangeAttribution on agent_switch boundary and records runtime lastRouteChange', async () => {
    const { clearSessionRuntimeControlState, getSessionRuntimeControlSnapshot } = await import('../sessionRuntimeControl.js');
    clearSessionRuntimeControlState('s1');
    const pending = createPendingAgentSwitchRegistry();
    const { deps } = makeDeps({
      pendingSwitches: pending,
      getSessionRow: vi.fn(async () => makeRow({ agentKind: 'cc', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null })),
      assertAgentDeviceRouteUsable: vi.fn(async () => null),
    });
    await performSessionAgentSwitch(deps, {
      sessionId: 's1',
      targetAgentKind: 'codex',
      model: 'gpt-5.6',
      providerId: 'openai',
      agentDeviceId: 'mac-studio',
      runtimeSource: 'agent',
      routeChangeAttribution: { by: 'model-group', reason: 'provider_safety_refusal' },
    });
    expect(getSessionRuntimeControlSnapshot('s1').lastRouteChange).toBeNull();

    await applyPendingAgentSwitchIfIdle(deps, 's1');
    const boundary = vi.mocked(deps.insertBoundaryMessage).mock.calls[0][1];
    expect(boundary.attribution).toMatchObject({
      by: 'model-group',
      reason: 'provider_safety_refusal',
      at: expect.any(String),
    });
    expect(getSessionRuntimeControlSnapshot('s1').lastRouteChange).toMatchObject({
      by: 'model-group',
      reason: 'provider_safety_refusal',
      from: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null },
      to: { agentKind: 'codex', model: 'gpt-5.6', providerId: 'openai', agentDeviceId: 'mac-studio' },
    });
    clearSessionRuntimeControlState('s1');
  });

  it('clears persisted deferred smart-route choices on direct concrete model selection and notifies projection', async () => {
    const store = testModelChoiceStore(() => 'owner-1');
    const onDeferredRouteCleared = vi.fn();
    const pending = createPendingAgentSwitchRegistry({
      ...store,
      onDeferredRouteCleared,
    });

    await store.write('s1', { kind: 'route', selection: { type: 'route', id: 'auto:antigravity' }, options: {} });
    expect(await pending.clearDeferredRoute?.('s1')).toBe(true);
    expect(await store.read('s1')).toBeNull();
    expect(await pending.clearDeferredRoute?.('s1')).toBe(false);

    await pending.set('s1', {
      targetAgentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:antigravity',
      targetAgentDeviceId: 'seoul-desktop',
      rememberRemoteSelection: true,
    });
    expect(await pending.clearDeferredRoute?.('s1')).toBe(false);
    expect((await store.read('s1'))?.choice.kind).toBe('manual');

    await store.write('s2', { kind: 'route', selection: { type: 'route', id: 'coding' }, options: {} });
    await pending.set('s2', {
      targetAgentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:antigravity',
      targetAgentDeviceId: 'seoul-desktop',
      rememberRemoteSelection: true,
    });
    expect((await store.read('s2'))?.choice.kind).toBe('manual');
    expect(onDeferredRouteCleared).toHaveBeenCalledWith('s2');
  });
});

it.each(['cancel', 'owner'] as const)('does not mutate a local session after plugin admission is interrupted by %s', async cause => {
  let owner = 1;
  const controller = new AbortController();
  const beforeMutation = vi.fn(async () => {});
  const { deps } = makeDeps({
    getSessionRow: vi.fn(async () => makeRow({
      source: 'desktop', agentKind: 'acp', providerId: 'acp-plugin:example:ag', model: 'test',
      agentDeviceId: null, sdkSessionId: 'native-local',
    })),
    readOwnerGeneration: () => owner,
    admitPluginEngineTarget: async () => {
      await Promise.resolve();
      if (cause === 'cancel') controller.abort(new Error('switch cancelled'));
      else owner++;
      return { model: 'test', effort: 'high', permissionMode: 'default', fastMode: false, engineName: 'Example' };
    },
  });
  await expect(performSessionAgentSwitch(deps, {
    sessionId: 's1', targetAgentKind: 'acp', model: 'test', providerId: 'acp-plugin:_root__example:ag',
    agentDeviceId: null, applyNow: true, skipBootstrap: true, signal: controller.signal, beforeMutation,
  })).rejects.toThrow(cause === 'cancel' ? 'switch cancelled' : 'signed-in account changed');
  expect(beforeMutation).not.toHaveBeenCalled();
  expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
});

it.each(['available', 'missing', 'disabled'])('rechecks scheduled ACP on the current remote computer when the plugin is %s', async state => {
  const providerId = 'acp-plugin:_root__example:ag';
  const engine = {
    key: '_root__example:ag', providerId, ghostId: '_root__example', harnessId: 'ag', name: 'Example',
    availability: { state: 'available' }, models: [{ id: 'test', displayName: 'Test' }],
    remoteUse: { supported: true, enabled: true },
  };
  let row = makeRow({ source: 'desktop', agentKind: 'codex', providerId: 'openai', agentDeviceId: 'studio' });
  const listEngines = vi.fn(async (_deviceId: string) => ({ ok: true, result: [engine] }));
  const admitRemote = (deviceId: string, target: Parameters<typeof admitRemotePluginEngineSwitchTarget>[2]) =>
    admitRemotePluginEngineSwitchTarget({ listEngines, unreachableCode: 'PRECONDITION_FAILED' }, deviceId, target);
  const { deps } = makeDeps({
    getSessionRow: async () => ({ ...row }),
    admitRemotePluginEngineTarget: admitRemote,
    admitPluginEngineTarget: vi.fn(() => {
      if (state === 'available') throw new Error('Plugin missing locally');
      return { model: 'test', effort: '', permissionMode: 'default', fastMode: false, engineName: 'Example' };
    }),
    applyAgentSwitchToDb: async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; },
  });
  const run = applyScheduledModelSelection({ agentKind: 'acp', providerId, model: 'test', effort: null, fastMode: false }, {
    getTarget: async () => ({ agentKind: row.agentKind === 'acp' ? 'acp' : 'codex', status: 'active', agentDeviceId: row.agentDeviceId }),
    isBusy: () => false,
    resolveSelection: async route => {
      await admitRemote(route.agentDeviceId!, route);
      if (state === 'missing') listEngines.mockResolvedValue({ ok: true, result: [] });
      if (state === 'disabled') listEngines.mockResolvedValue({ ok: true, result: [{ ...engine, remoteUse: { supported: true, enabled: false } }] });
      return route;
    },
    switchHarness: route => performSessionAgentSwitch(deps, {
      sessionId: 's1', targetAgentKind: route.agentKind, agentDeviceId: route.agentDeviceId,
      providerId: route.providerId, model: route.model, effort: route.effort, fastMode: route.fastMode,
      applyNow: true, configStaged: true, scheduledModelSwitch: true,
    }),
    applyModel: vi.fn(),
  });
  if (state === 'available') {
    const expected = { agentKind: 'acp', agentDeviceId: 'studio', providerId, model: 'test' };
    await expect(run).resolves.toMatchObject(expected);
    expect(row).toMatchObject(expected);
  } else {
    await expect(run).rejects.toThrow('停用或卸载');
    expect(row.agentKind).toBe('codex');
    expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
  }
  expect(listEngines.mock.calls).toEqual(state === 'available'
    ? [['studio'], ['studio'], ['studio']] : [['studio'], ['studio']]);
  expect(deps.admitPluginEngineTarget).not.toHaveBeenCalled();
});

it.each([true, false])('switches a plugin engine to another computer with an explicit handoff (keeps group: %s)', async group => {
  const clearProviderGroupBinding = vi.fn(async () => {});
  const { deps } = makeDeps({
    getSessionRow: vi.fn(async () => makeRow({
      source: 'desktop', agentKind: 'acp', providerId: 'acp-plugin:example:ag', model: 'test',
      agentDeviceId: null, sdkSessionId: 'native-local',
    })),
    admitRemotePluginEngineTarget: vi.fn(async () => ({
      model: 'test', effort: '', permissionMode: 'default', fastMode: false, engineName: 'Example',
    })),
    listMessagesForHandoff: vi.fn(async () => [
      { role: 'user', content: 'Sort the fruit names.', createdAt: 1 },
      { role: 'assistant', content: 'Collected names: pear, apple', createdAt: 2 },
      { role: 'tool_use', content: { toolName: 'Edit', input: { file_path: '/repo/fruits.ts' } }, createdAt: 3 },
      { role: 'tool_result', content: 'edit ok', createdAt: 4 },
    ]),
    clearProviderGroupBinding,
    hasCindyHelper: () => true,
  });
  const result = await performSessionAgentSwitch(deps, {
    sessionId: 's1', targetAgentKind: 'acp', model: 'test', providerId: 'acp-plugin:_root__example:ag',
    agentDeviceId: 'mini', applyNow: true, providerGroupRelocation: group, skipBootstrap: true,
  });
  expect(result).toMatchObject({ switched: true, engineReady: true });
  expect(deps.applyAgentSwitchToDb).toHaveBeenCalledWith('s1', expect.objectContaining({
    agentKind: 'acp', providerId: 'acp-plugin:_root__example:ag', agentDeviceId: 'mini', sdkSessionId: null,
  }));
  const handoff = vi.mocked(deps.setPendingHandoff).mock.calls[0]![1];
  expect(handoff).toContain('Sort the fruit names.');
  expect(handoff).toContain('Collected names: pear, apple');
  expect(handoff).toContain('/repo/fruits.ts');
  expect(handoff).toContain('search_chat_history');
  expect(handoff).toContain('"session_ids":["s1"]');
  expect(deps.bootstrapSwitchedSession).not.toHaveBeenCalled();
  expect(clearProviderGroupBinding).toHaveBeenCalledTimes(group ? 0 : 1);
});

it('blocks native-resume switch before closing session or writing DB when working directory is not ready', async () => {
  const pending = createPendingAgentSwitchRegistry();
  const { deps } = makeDeps({
    pendingSwitches: pending,
    getSessionRow: vi.fn(async () => makeRow({
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'claude-fable-5',
      providerId: 'anthropic',
      agentDeviceId: null,
      sdkSessionId: 'pi-native-1',
    })),
    relocateNativeHistory: vi.fn(async () => 'pi-native-2'),
    prepareWorkingDirForStart: vi.fn(async () => false),
    assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
  });
  await performSessionAgentSwitch(deps, {
    sessionId: 's1',
    targetAgentKind: 'pi',
    model: 'claude-fable-5',
    providerId: 'anthropic',
    agentDeviceId: 'studio-mac',
  });
  await expect(applyPendingAgentSwitchIfIdle(deps, 's1', { bootstrapAfterSwitch: true }))
    .rejects.toBeInstanceOf(WorkingDirectoryNotReadyError);
  expect(deps.closeSession).not.toHaveBeenCalled();
  expect(deps.relocateNativeHistory).not.toHaveBeenCalled();
  expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
  expect(pending.get('s1')).toBeDefined();
});

it('falls back to full replay handoff without starting a fresh engine when working directory disappears before relocated native resume', async () => {
  const { deps } = makeDeps({
    getSessionRow: vi.fn(async () => makeRow({
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'claude-fable-5',
      providerId: 'anthropic',
      agentDeviceId: null,
      sdkSessionId: 'pi-native-1',
    })),
    relocateNativeHistory: vi.fn(async () => 'pi-native-2'),
    prepareWorkingDirForStart: vi.fn(async () => true),
    assertAgentDeviceRouteUsable: vi.fn(async () => undefined),
    bootstrapSwitchedSession: vi.fn(async () => {
      throw new WorkingDirectoryNotReadyError('s1');
    }),
  });
  const result = await performSessionAgentSwitch(deps, {
    sessionId: 's1',
    targetAgentKind: 'pi',
    model: 'claude-fable-5',
    providerId: 'anthropic',
    agentDeviceId: 'studio-mac',
    applyNow: true,
  });
  expect(result).toMatchObject({ switched: true, engineReady: false });
  expect(deps.applyResumeFallbackAtomically).toHaveBeenCalledTimes(1);
  expect(deps.bootstrapSwitchedSession).toHaveBeenCalledTimes(1);
});
