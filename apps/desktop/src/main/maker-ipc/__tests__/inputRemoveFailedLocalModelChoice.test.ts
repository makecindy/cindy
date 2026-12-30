import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { MAKER_INVOKE } from '../channels.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  prepareFailedLocalModelChoiceWithdrawal,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore.js';

const registerSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const removeChannel = registerSource.indexOf('    MAKER_INVOKE.INPUT_REMOVE,');
const removeStart = registerSource.lastIndexOf('  ipcMain.handle(', removeChannel);
const removeEnd = registerSource.indexOf('\n  );', removeChannel);
if (removeChannel < 0 || removeStart < 0 || removeEnd < removeChannel) {
  throw new Error('INPUT_REMOVE handler not found in register.ts');
}
const compiledRemove = transpileModule(registerSource.slice(removeStart, removeEnd + '\n  );'.length), {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;

function makeRow(overrides: Partial<AgentSwitchSessionRow> = {}): AgentSwitchSessionRow {
  return {
    id: 's1',
    agentKind: 'codex',
    model: 'gpt-5.4',
    providerId: 'source-a',
    status: 'active',
    remoteHostId: null,
    orcaRole: null,
    sdkSessionId: 'sdk-1',
    agentDeviceId: null,
    ...overrides,
  };
}

function makeRemoveHarness(options: {
  remote: boolean;
  origin?: 'owner' | 'scoped';
  agentSwitchPending: ReturnType<typeof createPendingAgentSwitchRegistry>;
  pendingQueue: Array<{ clientId: string }>;
}) {
  const queue = [...options.pendingQueue];
  const ensureQueueRestored = vi.fn(async () => undefined);
  const publishCanceledAgentSwitch = vi.fn();
  const notifyQueueEmptied = vi.fn();
  const ownerToken = { id: 'owner-db' };
  const inputCoordinator = {
    ensureQueueRestored,
    isQueueRestored: () => true,
    hasKnownClientId: (_sid: string, cid: string) => queue.some((item) => item.clientId === cid),
    getProjection: () => ({
      pendingQueue: [...queue],
      steeringQueueClientIds: [] as string[],
      error: null,
      recovery: null,
    }),
    remove: (_sid: string, cid: string) => {
      const idx = queue.findIndex((item) => item.clientId === cid);
      if (idx >= 0) queue.splice(idx, 1);
      return inputCoordinator.getProjection();
    },
    hasPendingQueuedWork: () => queue.length > 0,
    mutateUnsentInput: vi.fn(),
  };
  let handler!: (event: unknown, sid: string, cid: string, opts?: unknown) => Promise<unknown>;
  const bindings = {
    ipcMain: { handle: (_channel: string, fn: typeof handler) => { handler = fn; } },
    MAKER_INVOKE,
    requireSessionId: (id: string) => id,
    requireClientId: (id: string) => id,
    isDeviceLinkInvoke: () => options.remote,
    readDeviceLinkModelSelectionOrigin: () => options.remote ? options.origin : undefined,
    readUnsentInputMutation: () => null,
    assertTrustedAppRendererEvent: vi.fn(),
    getDeviceLinkInvokeContext: () => null,
    getCurrentDbClientSnapshot: () => ownerToken,
    assertRemoteInputControlBoundary: async () => undefined,
    assertRemoteInputClearNotInFlight: () => undefined,
    inputCoordinator,
    agentSwitchPending: options.agentSwitchPending,
    prepareFailedLocalModelChoiceWithdrawal,
    saveCancelledInputDelivery: async () => true,
    awaitAgentInputQueueSnapshotPersistence: async () => undefined,
    publishCanceledAgentSwitch,
    getAgentIslandService: () => ({ notifyQueueEmptied }),
    throwIpcError,
  };
  new Function(...Object.keys(bindings), compiledRemove)(...Object.values(bindings));
  return {
    invoke: (sid: string, cid: string, opts?: unknown) => handler({}, sid, cid, opts),
    ensureQueueRestored,
    publishCanceledAgentSwitch,
    notifyQueueEmptied,
    remaining: () => [...queue],
  };
}

describe('INPUT_REMOVE clearing a blocked local model choice after restart', () => {
  const localIntent = {
    targetAgentKind: 'codex' as const,
    model: 'gpt-5.5',
    providerId: 'openai',
    targetAgentDeviceId: null,
    rememberLocalSelection: true as const,
    sameAgentSelection: true,
  };

  async function seedBlockedChoice() {
    const store = testModelChoiceStore(() => 'owner');
    const first = createPendingAgentSwitchRegistry(store);
    await first.set('s1', { ...localIntent });
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      getSessionRow: async () => makeRow(),
      getLiveSession: () => undefined,
      closeSession: async () => undefined,
      listMessagesForHandoff: async () => [],
      applyAgentSwitchToDb: async () => undefined,
      setSessionProvider: vi.fn(),
      insertBoundaryMessage: async () => 'b1',
      applyResumeFallbackAtomically: async () => undefined,
      setPendingHandoff: vi.fn(),
      bootstrapSwitchedSession: async () => undefined,
      withCloseSuppressed: (_id, run) => run(),
      pendingSwitches: first,
      selectSameAgentModel: async () => {
        throw createIpcError('MODEL_SELECTION_UNAVAILABLE', 'Select an available model');
      },
      log: { info: vi.fn(), warn: vi.fn() },
    };
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1', { inputClientId: 'queued-1' }))
      .rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
    return store;
  }

  it.each([
    { label: 'desktop local', remote: false, origin: undefined, shouldClear: true },
    { label: 'same-account remote owner', remote: true, origin: 'owner' as const, shouldClear: true },
    { label: 'scoped remote peer', remote: true, origin: 'scoped' as const, shouldClear: false },
  ])('$label withdrawing the only blocked message (shouldClear: $shouldClear)', async ({ remote, origin, shouldClear }) => {
    const store = await seedBlockedChoice();
    const restarted = createPendingAgentSwitchRegistry(store);
    const harness = makeRemoveHarness({
      remote,
      origin,
      agentSwitchPending: restarted,
      pendingQueue: [{ clientId: 'queued-1' }],
    });

    await harness.invoke('s1', 'queued-1');

    expect(harness.remaining()).toEqual([]);
    if (shouldClear) {
      expect(harness.ensureQueueRestored).toHaveBeenCalledExactlyOnceWith('s1');
      expect(await store.read('s1')).toBeNull();
      expect(restarted.get('s1')).toBeUndefined();
      expect(harness.publishCanceledAgentSwitch).toHaveBeenCalledExactlyOnceWith('s1');
    } else {
      expect(await store.read('s1')).not.toBeNull();
      expect(harness.publishCanceledAgentSwitch).not.toHaveBeenCalled();
    }
  });
});
