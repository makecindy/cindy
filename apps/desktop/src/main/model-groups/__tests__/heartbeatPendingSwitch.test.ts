import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors.js';
import type { ModelGroupSelection } from '../../../shared/modelGroups.js';
import type { StoredSessionModelChoice } from '../../localDb/sessionModelChoice.js';
import { CredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch.js';
import { ScheduledModelSelectionBusyError } from '../../maker-ipc/modelSelectionBusyError.js';
import { runModelGroupBeforeSend, type RunModelGroupBeforeSendPorts } from '../applyTurnRouting.js';

vi.mock('../sessionBindings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sessionBindings.js')>();
  return {
    ...actual,
    bindModelGroupSession: vi.fn(() => true),
    readModelGroupBindingForDispatch: vi.fn(async () => null),
    readModelGroupSessionBinding: vi.fn(() => null),
    isModelGroupSessionDetachedForDispatch: vi.fn(async () => false),
  };
});

const SELECTION: ModelGroupSelection = { type: 'route', id: 'route-cross-provider' };

function deferredChoice(revision = 'rev-1'): StoredSessionModelChoice {
  return {
    raw: JSON.stringify({ schema: 1, revision, kind: 'route', selection: SELECTION, options: {} }),
    revision,
    choice: { kind: 'route', selection: SELECTION, options: {} },
  };
}

function makeDeferredPorts(overrides: Partial<RunModelGroupBeforeSendPorts> = {}): RunModelGroupBeforeSendPorts {
  return {
    readSession: vi.fn(async () => ({
      source: 'desktop',
      agentKind: 'pi',
      providerId: 'open-design',
      model: 'deepseek-v4.1-flash-eco-1214',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
    })),
    readDeferredChoice: vi.fn(async () => deferredChoice()),
    resolveDeferredSelection: vi.fn(async () => ({
      outcome: 'routed' as const,
      groupName: 'Smart Route',
      modelName: 'deepseek-v4.1-flash',
      sourceName: 'opencode-go',
      why: 'order' as const,
      quota: null,
      decisionId: 'dec-opencode-go',
      route: {
        agentKind: 'pi' as const,
        providerId: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        effort: 'high',
      },
      trace: [],
    })),
    commitDeferredSelection: vi.fn(),
    settleAppliedChoice: vi.fn(async () => {}),
    evaluateTurnRouting: vi.fn(async () => ({ action: 'keep' as const, reason: 'current-optimal' as const })),
    pinLocalSource: vi.fn(async () => {}),
    releaseLocalProviderGroup: vi.fn(async () => {}),
    applySameEngineRoute: vi.fn(async () => ({
      deferred: false,
      superseded: false,
      effectiveModelId: 'deepseek-v4.1-flash',
      effectiveProviderId: 'opencode-go',
    })),
    performCrossSwitch: vi.fn(async () => ({ switched: true })),
    hasPendingCredentialSwitch: vi.fn(() => false),
    commitRoutePick: vi.fn(),
    ...overrides,
  };
}

describe('runModelGroupBeforeSend scheduled pending credential switch handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws ScheduledModelSelectionBusyError instead of MODEL_SELECTION_UNAVAILABLE when a deferred cross-provider switch is deferred until turn end, then settles once after turn end', async () => {
    let inTurn = true;
    let stored: StoredSessionModelChoice | null = deferredChoice();
    const applySameEngineRoute = vi.fn(async () => {
      if (inTurn) return { deferred: true, superseded: false };
      stored = null;
      return {
        deferred: false,
        superseded: false,
        persistedRoute: true,
        effectiveModelId: 'deepseek-v4.1-flash',
        effectiveProviderId: 'opencode-go',
      };
    });
    const ports = makeDeferredPorts({
      readDeferredChoice: vi.fn(async () => stored),
      applySameEngineRoute,
    });

    await expect(
      runModelGroupBeforeSend(ports, 'session-hb', { scheduled: true }),
    ).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(ports.settleAppliedChoice).not.toHaveBeenCalled();
    expect(ports.commitDeferredSelection).not.toHaveBeenCalled();
    expect(ports.releaseLocalProviderGroup).not.toHaveBeenCalled();

    inTurn = false;
    const settled = await runModelGroupBeforeSend(ports, 'session-hb', { scheduled: true });
    expect(settled.switched).toBe(true);
    expect(ports.settleAppliedChoice).toHaveBeenCalledExactlyOnceWith('session-hb');
    expect(ports.commitDeferredSelection).toHaveBeenCalledExactlyOnceWith('dec-opencode-go');
    expect(ports.releaseLocalProviderGroup).toHaveBeenCalledExactlyOnceWith('session-hb', 'opencode-go');
    expect(ports.pinLocalSource).toHaveBeenLastCalledWith('session-hb', { providerId: 'opencode-go' });
  });

  it('throws ScheduledModelSelectionBusyError without applying or clobbering when a pending credential switch is already registered', async () => {
    let pendingSwitch = true;
    const ports = makeDeferredPorts({
      hasPendingCredentialSwitch: vi.fn(() => pendingSwitch),
    });

    await expect(
      runModelGroupBeforeSend(ports, 'session-pending', { scheduled: true }),
    ).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(ports.resolveDeferredSelection).not.toHaveBeenCalled();
    expect(ports.pinLocalSource).not.toHaveBeenCalled();
    expect(ports.applySameEngineRoute).not.toHaveBeenCalled();
    expect(ports.performCrossSwitch).not.toHaveBeenCalled();

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      runModelGroupBeforeSend(ports, 'session-pending', { scheduled: true, signal: aborted.signal }),
    ).resolves.toEqual({ switched: false });

    pendingSwitch = false;
    const settled = await runModelGroupBeforeSend(ports, 'session-pending', { scheduled: true });
    expect(settled.switched).toBe(true);
    expect(ports.applySameEngineRoute).toHaveBeenCalledTimes(1);
    expect(ports.settleAppliedChoice).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'same-engine CredentialModeSwitchBusyError',
      cross: false,
      applySameEngineRoute: async () => { throw new CredentialModeSwitchBusyError(['session-busy']); },
    },
    {
      label: 'cross-path deferred return',
      cross: true,
      performCrossSwitch: async () => ({ switched: false, deferred: true }),
    },
    {
      label: 'cross-path SESSION_RUNNING',
      cross: true,
      performCrossSwitch: async () => { throw createIpcError('SESSION_RUNNING', 'Session is running a turn'); },
    },
    {
      label: 'cross-path CredentialModeSwitchBusyError',
      cross: true,
      performCrossSwitch: async () => { throw new CredentialModeSwitchBusyError(['session-busy']); },
    },
  ])('maps scheduled $label to ScheduledModelSelectionBusyError', async ({ cross, applySameEngineRoute, performCrossSwitch }) => {
    const ports = makeDeferredPorts({
      ...(cross
        ? {
            resolveDeferredSelection: vi.fn(async () => ({
              outcome: 'routed' as const,
              groupName: 'Smart Route',
              modelName: 'gpt-6-astra',
              sourceName: 'openai',
              why: 'order' as const,
              quota: null,
              decisionId: 'dec-cross',
              route: {
                agentKind: 'codex' as const,
                providerId: 'openai',
                model: 'gpt-6-astra',
                effort: 'high',
              },
              trace: [],
            })),
          }
        : {}),
      ...(applySameEngineRoute ? { applySameEngineRoute: vi.fn(applySameEngineRoute) } : {}),
      ...(performCrossSwitch ? { performCrossSwitch: vi.fn(performCrossSwitch) } : {}),
    });

    await expect(
      runModelGroupBeforeSend(ports, 'session-busy', { scheduled: true }),
    ).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(ports.commitDeferredSelection).not.toHaveBeenCalled();
  });

  it('defers reserve-blocked scheduled switch when same-engine route is deferred, but still blocks superseded or window-confirmation outcomes', async () => {
    const reserveDecision = {
      action: 'switch' as const,
      cause: 'preflight-unavailable' as const,
      currentBelowReserve: true as const,
      selection: SELECTION,
      groupName: 'Smart Route',
      fromLabel: 'open-design',
      toLabel: 'opencode-go',
      target: {
        agentKind: 'pi' as const,
        providerId: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        effort: 'high',
        agentDeviceId: null,
      },
      crossEngine: false,
      crossLocation: false,
    };

    const deferredPorts = makeDeferredPorts({
      readDeferredChoice: vi.fn(async () => null),
      evaluateTurnRouting: vi.fn(async () => reserveDecision),
      applySameEngineRoute: vi.fn(async () => ({ deferred: true, superseded: false })),
    });
    await expect(
      runModelGroupBeforeSend(deferredPorts, 'session-reserve', { scheduled: true }),
    ).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);

    const supersededPorts = makeDeferredPorts({
      readDeferredChoice: vi.fn(async () => null),
      evaluateTurnRouting: vi.fn(async () => reserveDecision),
      applySameEngineRoute: vi.fn(async () => ({ deferred: false, superseded: true })),
    });
    await expect(
      runModelGroupBeforeSend(supersededPorts, 'session-reserve', { scheduled: true }),
    ).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
  });

  it.each([
    {
      label: 'superseded deferred choice',
      ports: () => makeDeferredPorts({
        applySameEngineRoute: vi.fn(async () => ({ deferred: false, superseded: true })),
      }),
      scheduled: true,
    },
    {
      label: 'context window confirmation required',
      ports: () => makeDeferredPorts({
        applySameEngineRoute: vi.fn(async () => ({
          deferred: false,
          superseded: false,
          contextWindowConfirmationRequired: 128_000,
        })),
      }),
      scheduled: true,
    },
    {
      label: 'genuinely unavailable route',
      ports: () => makeDeferredPorts({
        resolveDeferredSelection: vi.fn(async () => ({
          outcome: 'unavailable' as const,
          groupName: 'Smart Route',
          trace: [{
            agentKind: 'pi' as const,
            providerId: 'opencode-go',
            model: 'deepseek-v4.1-flash',
            modelName: 'deepseek-v4.1-flash',
            sourceName: 'opencode-go',
            quota: null,
            state: 'skipped' as const,
            why: 'off' as const,
          }],
        })),
      }),
      scheduled: true,
    },
    {
      label: 'revoked provider error',
      ports: () => makeDeferredPorts({
        applySameEngineRoute: vi.fn(async () => {
          throw createIpcError('MODEL_SELECTION_UNAVAILABLE', 'Provider access revoked');
        }),
      }),
      scheduled: true,
    },
    {
      label: 'non-scheduled deferred choice',
      ports: () => makeDeferredPorts({
        applySameEngineRoute: vi.fn(async () => ({ deferred: true, superseded: false })),
      }),
      scheduled: false,
    },
  ])('preserves MODEL_SELECTION_UNAVAILABLE fail-closed for $label', async ({ ports, scheduled }) => {
    await expect(
      runModelGroupBeforeSend(ports(), 'session-fail-closed', { scheduled }),
    ).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
  });
});
