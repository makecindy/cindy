import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineKind, SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GhostControlPointData, InstalledGhost } from '../../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { createRuntimeContextProviders } from '../../cindy-brain/runtimeContext.js';
import { createRuntimePluginControl, RuntimePluginControlError } from '../../cindy-brain/runtimeControl.js';
import { createStaticPromptProvider } from '../../cindy-brain/staticPrompt.js';
import * as runtimePreferences from '../../maker-host/runtime-plugin-settings.js';
import * as ownerContext from '../../ownerContext.js';
import { createMakerSendTransaction, type MakerSendTransactionDeps, type MakerSendTransactionSession } from '../makerSendTransaction.js';
import { createPrepareTaskRuntimePluginTurn, createRuntimePluginTaskPrompt } from '../runtimePluginTaskBindings.js';
import { createTaskRuntimePlugins } from '../runtimePlugins.js';
import { createSessionOptionsReconciler } from '../sessionOptionsReconciler.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

function createMockSession(overrides: Partial<MakerSendTransactionSession> = {}): MakerSendTransactionSession {
  return {
    id: 'session-acp-1',
    instanceId: 'inst-acp-1',
    agentKind: 'acp',
    workDir: '/repo',
    remoteHostId: null,
    stablePermissionModeState: { mode: 'ask', generation: 0 },
    stablePlanModeState: { enabled: false, generation: 0 },
    isTurnRunning: vi.fn(() => false),
    send: vi.fn(async (_message: UserMessage | string, opts?: SessionSendOptions) => {
      await opts?.beforeProviderStart?.();
      await opts?.onAccepted?.();
      await opts?.resolveAutoReviewUserIntent?.();
      opts?.onDispatching?.();
      return { accepted: true } satisfies SessionSendResult;
    }),
    ...overrides,
  };
}

function createTransactionDeps(
  overrides: Partial<MakerSendTransactionDeps> = {},
  initialSession?: MakerSendTransactionSession,
) {
  let live: MakerSendTransactionSession | undefined = initialSession;
  const createdSessions: MakerSendTransactionSession[] = [];
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
  };
  const deps: MakerSendTransactionDeps = {
    planOrcaRosterNote: async () => null,
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'plain',
    readMcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
    readScheduledPermissions: vi.fn(async () => ({ permissionMode: 'ask', planModeEnabled: false })),
    getSession: vi.fn((sessionId: string) => (live && live.id === sessionId ? live : undefined)),
    closeSession: vi.fn(async () => { live = undefined; }),
    closeSessionIfCurrent: vi.fn(async () => { live = undefined; }),
    preflightBotRuntimeResources: vi.fn(async () => {}),
    getSessionMeta: vi.fn(async () => ({ title: 'Orca Lead' })),
    ensureRemoteReadyForSessionStart: vi.fn(async () => {}),
    checkWorkDirExists: vi.fn(async () => true),
    statDirectory: vi.fn(async () => ({ isDirectory: () => true })),
    isOrcaMcpHydrated: vi.fn(() => true),
    buildCreateOptsWithStderr: vi.fn((opts: MakerSessionCreateOpts) => ({ ...opts })),
    synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => false),
    readSessionExtraDirsFromDb: vi.fn(async () => []),
    readSessionWorkingDirFromDb: vi.fn(async () => '/repo'),
    readSessionWorkingDirState: vi.fn(async () => ({ exists: true, workingDir: '/repo' })),
    readWorkingDirectoryRecoveryCreateOpts: vi.fn(async () => ({
      agentKind: 'acp' as EngineKind,
      workingDir: '/repo',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    })),
    withRehydrateCloseSuppressed: vi.fn(async (_sessionId, fn) => await fn()),
    bootstrapSession: vi.fn(async (opts: MakerSessionCreateOpts) => {
      const next = createMockSession({
        id: opts.id ?? 'session-acp-1',
        agentKind: opts.agentKind,
        workDir: opts.workingDir,
        remoteHostId: opts.remoteHostId ?? null,
      });
      live = next;
      createdSessions.push(next);
      return {
        session: next,
        didInjectOrcaInstructions: false,
        didInjectProjectContext: false,
      };
    }),
    markOrcaRoleIfNeeded: vi.fn(async () => {}),
    broadcastSessionCreated: vi.fn(),
    prepareSendUserMessage: vi.fn(async (_sessionId, message) => message as UserMessage | string),
    createDbMessage: vi.fn(async () => {}),
    linkPiUserEntry: vi.fn(async () => true),
    previewUserPrompt: vi.fn(),
    dispatchUserPromptPreview: vi.fn(),
    commitUserPromptPreview: vi.fn(),
    rollbackUserPromptPreview: vi.fn(),
    isSessionRunningError: vi.fn(() => false),
    log,
    ...overrides,
  };
  return { deps, log, createdSessions, getLive: () => live };
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function useRuntimePluginPrefsFile(tasks: Record<string, RuntimePluginSettings>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-acp-runtime-plugins-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'runtime-plugin-prefs.json');
  fs.writeFileSync(file, JSON.stringify({ tasks }));
  vi.spyOn(ownerContext, 'ownerScopedPath').mockReturnValue(file);
  vi.spyOn(ownerContext, 'activeDataOwnerId').mockReturnValue('acp-switch-test-owner');
  runtimePreferences.warmRuntimePluginSettings();
}

describe('ACP switch runtime plugin preparation and failure observability (#17914)', () => {
  it('dispatches a queued mixed-engine message after CC -> ACP switch and restart without PLUGIN_TURN_BLOCKED', async () => {
    const sessionId = 'orca-lead-switched-acp';
    useRuntimePluginPrefsFile({
      [sessionId]: {
        'will-start-turn': [{ pluginId: 'router', onFailure: 'allow' }],
        'will-model-request': [{ pluginId: 'optimizer', onFailure: 'skip-optimization' }],
        'will-compose-context': [{ pluginId: 'kev', onFailure: 'allow' }],
        'system-prompt': [{ pluginId: 'prompt-pack', onFailure: 'block' }],
      },
    });
    const screen = vi.fn(async (point: string) => (
      point === 'will-compose-context'
        ? { action: 'allow' as const }
        : { action: 'allow' as const }
    ));
    const runtimePluginControl = createRuntimePluginControl({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      readTaskSettings: runtimePreferences.readTaskRuntimePluginSettings,
      captureOwner: () => () => true,
      screen,
    });
    const contextProviders = createRuntimeContextProviders(runtimePluginControl);
    const ghostTaskSystemPrompt = createStaticPromptProvider({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      find: () => undefined,
    });
    const readSessionRuntimeProfiles = vi.fn(async () => null);
    const maker = {
      createSession: vi.fn(),
      getSession: vi.fn(() => undefined),
      closeSession: vi.fn(async () => {}),
      getSessionMeta: vi.fn(async () => ({
        id: sessionId,
        agentKind: 'acp' as const,
        model: 'gemini-4-neon',
      })),
    };
    const { prepareTaskPromptForSend } = createRuntimePluginTaskPrompt({
      maker: maker as never,
      ghostTaskSystemPrompt,
      readSessionRuntimeProfiles,
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: maker as never,
      runtimePluginControl,
      readSessionRuntimeProfiles,
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      managedAcpRequestSupported: vi.fn(async () => false),
      log,
    });
    const reconcileCreateOptsWithDb = createSessionOptionsReconciler({
      log,
      readSession: async () => ({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        sdkSessionId: 'acp-native-1',
        effort: undefined,
        fastMode: false,
        permissionMode: 'ask',
        planModeEnabled: false,
        agentDeviceId: null,
        remoteHostId: null,
      }),
    });
    const { deps, createdSessions } = createTransactionDeps({
      log,
      prepareRuntimeTurn,
      prepareRuntimePrompt: prepareTaskPromptForSend,
      composeRuntimeContext: (id, readText, signal) => contextProviders.compose(id, readText, signal),
      reconcileCreateOptsWithDb,
    });

    const staleMixedCreateOpts: MakerSessionCreateOpts = {
      id: sessionId,
      agentKind: 'claude-code',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
      workingDir: '/repo',
    };
    const result = await createMakerSendTransaction(deps).sendToAgentAccepted(
      sessionId,
      'continue after switching to antigravity',
      staleMixedCreateOpts,
    );

    expect(result).toEqual(expect.objectContaining({ accepted: true }));
    expect(deps.bootstrapSession).toHaveBeenCalledOnce();
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      id: sessionId,
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
      resumeSessionId: 'acp-native-1',
    }));
    expect(createdSessions).toHaveLength(1);
    expect(createdSessions[0]!.send).toHaveBeenCalledOnce();
    expect(screen).toHaveBeenCalledTimes(1);
    expect(screen).toHaveBeenCalledWith(
      'will-compose-context',
      expect.objectContaining({ sessionId }),
      expect.objectContaining({ pluginId: 'kev', onFailure: 'allow' }),
      expect.any(Number),
    );
    expect(log.info).toHaveBeenCalledWith('runtime plugin skipped turn control', {
      sessionId,
      pluginId: 'router',
      reason: 'unsupported-engine',
    });
    expect(log.info).toHaveBeenCalledWith('runtime plugin skipped model request control', {
      sessionId,
      pluginId: 'optimizer',
      reason: 'unsupported-engine',
    });
    expect(log.warn).not.toHaveBeenCalledWith('runtime plugin stopped send preparation', expect.anything());
  });

  it.each(['allow', 'skip', 'block'] as const)(
    'applies will-start-turn failure policy on ACP sessions without a built-in route: %s',
    async onFailure => {
      const sessionId = `acp-turn-${onFailure}`;
      useRuntimePluginPrefsFile({
        [sessionId]: {
          'will-start-turn': [{ pluginId: 'router', onFailure }],
        },
      });
      const screen = vi.fn(async () => ({ action: 'allow' as const }));
      const runtimePluginControl = createRuntimePluginControl({
        readSettings: runtimePreferences.readRuntimePluginSettings,
        captureOwner: () => () => true,
        screen,
      });
      const log = { info: vi.fn(), warn: vi.fn() };
      const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
        readPendingSelection: () => undefined,
        maker: { getSession: vi.fn(() => undefined) } as never,
        runtimePluginControl,
        readSessionRuntimeProfiles: vi.fn(async () => null),
        isPluginModelRouteAvailableNow: vi.fn(async () => true),
        applyRoute: vi.fn(async () => {}),
        log,
      });

      const prepared = await prepareRuntimeTurn(sessionId, 'hello');
      expect(screen).not.toHaveBeenCalled();

      if (onFailure === 'allow') {
        expect(prepared).toEqual({ options: {} });
        expect(log.info).toHaveBeenCalledWith('runtime plugin skipped turn control', {
          sessionId,
          pluginId: 'router',
          reason: 'unsupported-engine',
        });
        expect(log.warn).not.toHaveBeenCalled();
      } else {
        const expectedCode = onFailure === 'skip' ? 'PLUGIN_TURN_SKIPPED' : 'PLUGIN_TURN_BLOCKED';
        expect(prepared).toMatchObject({
          failure: {
            accepted: false,
            reason: expectedCode,
            outcome: {
              kind: 'host-send',
              code: expectedCode,
              message: 'The selected runtime plugin stopped this reply. (unsupported-engine)',
            },
          },
        });
        expect(log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
          sessionId,
          stage: 'turn',
          action: onFailure,
          pluginId: 'router',
          failure: true,
          reason: 'unsupported-engine',
        });
      }
    },
  );

  it.each(['allow', 'skip', 'block'] as const)(
    'applies will-start-turn failure policy when route lookup throws: %s',
    async onFailure => {
      const settings: RuntimePluginSettings = {
        'will-start-turn': [{ pluginId: 'router', onFailure }],
      };
      const screen = vi.fn(async () => ({ action: 'allow' as const }));
      const skippedTurn = vi.fn();
      const control = createRuntimePluginControl({
        readSettings: () => settings,
        captureOwner: () => () => true,
        screen,
      });
      const service = createTaskRuntimePlugins({
        control,
        diagnose: vi.fn(),
        readSettings: () => settings,
        readRoute: async () => { throw new Error('Account changed'); },
        routeAvailable: vi.fn(),
        applyRoute: vi.fn(),
        changed: vi.fn(),
        skippedTurn,
      });
      const result = service.prepare('task-lookup-err', 'hello');
      if (onFailure === 'allow') {
        await expect(result).resolves.toEqual({});
      } else {
        await expect(result).rejects.toMatchObject({
          action: onFailure,
          pluginId: 'router',
          failure: true,
          reason: 'task-unavailable',
        });
      }
      expect(skippedTurn).not.toHaveBeenCalled();
      expect(screen).not.toHaveBeenCalled();
    },
  );

  it('allows cold-start ACP prompt preparation while still rejecting genuinely missing tasks with logged reason', async () => {
    const acpId = 'cold-acp-prompt';
    const missingId = 'missing-task-prompt';
    useRuntimePluginPrefsFile({
      [acpId]: { 'system-prompt': [{ pluginId: 'prompt-pack', onFailure: 'block' }] },
      [missingId]: { 'system-prompt': [{ pluginId: 'prompt-pack', onFailure: 'block' }] },
    });
    const ghostTaskSystemPrompt = createStaticPromptProvider({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      find: () => undefined,
    });
    const maker = {
      createSession: vi.fn(),
      getSession: vi.fn(() => undefined),
      closeSession: vi.fn(async () => {}),
      getSessionMeta: vi.fn(async (id: string) => (
        id === acpId ? { id: acpId, agentKind: 'acp' as const, model: 'gemini-4-neon' } : null
      )),
    };
    const { prepareTaskPromptForSend } = createRuntimePluginTaskPrompt({
      maker: maker as never,
      ghostTaskSystemPrompt,
      readSessionRuntimeProfiles: vi.fn(async () => null),
    });

    await expect(prepareTaskPromptForSend(acpId)).resolves.toBeUndefined();

    const { deps, log } = createTransactionDeps({
      prepareRuntimePrompt: prepareTaskPromptForSend,
    });
    const missingResult = await createMakerSendTransaction(deps).sendToAgentAccepted(missingId, 'hello');
    expect(missingResult).toMatchObject({
      accepted: false,
      outcome: {
        kind: 'host-send',
        code: 'PLUGIN_TURN_BLOCKED',
        message: 'The selected system prompt provider is unavailable. (task-unavailable)',
      },
    });
    expect(log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
      sessionId: missingId,
      stage: 'prompt',
      action: 'block',
      pluginId: null,
      failure: true,
      reason: 'task-unavailable',
    });
  });

  it('still enforces genuine plugin block and skip verdicts across turn, prompt, and context stages with structured logs', async () => {
    const turnBlockId = 'turn-explicit-block';
    const promptUnavailableId = 'prompt-unavailable-cc';
    const contextBlockId = 'context-explicit-skip';
    const contextSelectionChangedId = 'context-selection-changed';
    useRuntimePluginPrefsFile({
      [turnBlockId]: { 'will-start-turn': [{ pluginId: 'policy-guard', onFailure: 'block' }] },
      [promptUnavailableId]: { 'system-prompt': [{ pluginId: 'missing-prompt', onFailure: 'block' }] },
      [contextBlockId]: { 'will-compose-context': [{ pluginId: 'ctx-guard', onFailure: 'block' }] },
      [contextSelectionChangedId]: { 'will-compose-context': [{ pluginId: 'ctx-guard', onFailure: 'block' }] },
    });

    const screen = vi.fn(async (point: string, data: GhostControlPointData) => {
      const targetSessionId = 'sessionId' in data ? data.sessionId : '';
      if (point === 'will-start-turn' && targetSessionId === turnBlockId) {
        return { action: 'block' as const, ghostId: 'policy-guard', ghostName: 'Policy Guard', failure: false, reason: 'Blocked by secret policy' };
      }
      if (point === 'will-compose-context' && targetSessionId === contextBlockId) {
        return { action: 'skip' as const, ghostId: 'ctx-guard', ghostName: 'Ctx Guard', failure: false, reason: 'Skip this turn' };
      }
      return { action: 'allow' as const };
    });
    let ownerCurrent = true;
    const runtimePluginControl = createRuntimePluginControl({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      captureOwner: () => () => ownerCurrent,
      screen,
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: { getSession: vi.fn(() => undefined) } as never,
      runtimePluginControl,
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
        effective: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
        control: { generation: 0, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
        pendingMutation: null,
      })),
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      log,
    });

    const turnBlocked = await prepareRuntimeTurn(turnBlockId, 'hello');
    expect(turnBlocked).toMatchObject({
      failure: {
        accepted: false,
        reason: 'PLUGIN_TURN_BLOCKED',
        outcome: {
          kind: 'host-send',
          code: 'PLUGIN_TURN_BLOCKED',
          message: 'The selected runtime plugin stopped this reply.',
        },
      },
    });
    expect(log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
      sessionId: turnBlockId,
      stage: 'turn',
      action: 'block',
      pluginId: 'policy-guard',
      failure: false,
      reason: 'plugin-verdict',
    });

    const ghostTaskSystemPrompt = createStaticPromptProvider({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      find: () => undefined as InstalledGhost | undefined,
    });
    const { prepareTaskPromptForSend } = createRuntimePluginTaskPrompt({
      maker: {
        createSession: vi.fn(),
        getSession: vi.fn(() => undefined),
        closeSession: vi.fn(async () => {}),
        getSessionMeta: vi.fn(async () => ({ id: promptUnavailableId, agentKind: 'claude-code' as const, model: 'claude-sonnet' })),
      } as never,
      ghostTaskSystemPrompt,
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
        effective: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
        control: { generation: 0, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
        pendingMutation: null,
      })),
    });
    const promptTx = createTransactionDeps({
      prepareRuntimePrompt: prepareTaskPromptForSend,
    }, createMockSession({ id: promptUnavailableId, agentKind: 'claude-code' }));
    const promptBlocked = await createMakerSendTransaction(promptTx.deps).sendToAgentAccepted(promptUnavailableId, 'hello');
    expect(promptBlocked).toMatchObject({
      accepted: false,
      outcome: {
        kind: 'host-send',
        code: 'PLUGIN_TURN_BLOCKED',
        message: 'The selected system prompt provider is unavailable. (prompt-provider-unavailable)',
      },
    });
    expect(promptTx.log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
      sessionId: promptUnavailableId,
      stage: 'prompt',
      action: 'block',
      pluginId: 'missing-prompt',
      failure: true,
      reason: 'prompt-provider-unavailable',
    });

    const providers = createRuntimeContextProviders(runtimePluginControl);
    const contextSkipTx = createTransactionDeps({
      composeRuntimeContext: (id, readText, signal) => providers.compose(id, readText, signal),
    }, createMockSession({ id: contextBlockId, agentKind: 'acp' }));
    const contextSkipped = await createMakerSendTransaction(contextSkipTx.deps).sendToAgentAccepted(contextBlockId, 'hello');
    expect(contextSkipped).toMatchObject({
      accepted: false,
      outcome: {
        kind: 'host-send',
        code: 'PLUGIN_TURN_SKIPPED',
        message: 'The selected runtime plugin stopped this reply.',
      },
    });
    expect(contextSkipTx.log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
      sessionId: contextBlockId,
      stage: 'context',
      action: 'skip',
      pluginId: 'ctx-guard',
      failure: false,
      reason: 'plugin-verdict',
    });

    ownerCurrent = false;
    const contextInternalTx = createTransactionDeps({
      composeRuntimeContext: (id, readText, signal) => providers.compose(id, readText, signal),
    }, createMockSession({ id: contextSelectionChangedId, agentKind: 'acp' }));
    const contextInternalBlocked = await createMakerSendTransaction(contextInternalTx.deps).sendToAgentAccepted(contextSelectionChangedId, 'hello');
    expect(contextInternalBlocked).toMatchObject({
      accepted: false,
      outcome: {
        kind: 'host-send',
        code: 'PLUGIN_TURN_BLOCKED',
        message: 'The selected runtime plugin stopped this reply. (selection-changed)',
      },
    });
    expect(contextInternalTx.log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
      sessionId: contextSelectionChangedId,
      stage: 'context',
      action: 'block',
      pluginId: null,
      failure: true,
      reason: 'selection-changed',
    });
  });

  it.each(['block', 'skip-optimization', 'allow'] as const)(
    'handles managedAcpRequestSupported errors safely and avoids false skipped logs when managed ACP supports control: %s',
    async onFailure => {
      const settings: RuntimePluginSettings = {
        'will-model-request': [{ pluginId: 'guard', onFailure }],
      };
      const control = createRuntimePluginControl({
        readSettings: () => settings,
        captureOwner: () => () => true,
        screen: vi.fn(async () => ({ action: 'allow' as const })),
      });
      const skipped = vi.fn();
      const managedService = createTaskRuntimePlugins({
        control,
        diagnose: vi.fn(),
        readSettings: () => settings,
        readRoute: async () => null,
        managedAcpRequestSupported: async () => true,
        routeAvailable: vi.fn(),
        applyRoute: vi.fn(),
        changed: vi.fn(),
        skipped,
      });
      await expect(managedService.prepare(`managed-acp-${onFailure}`, 'hello')).resolves.toEqual({});
      expect(skipped).not.toHaveBeenCalled();

      const failingProbeService = createTaskRuntimePlugins({
        control,
        diagnose: vi.fn(),
        readSettings: () => settings,
        readRoute: async () => null,
        managedAcpRequestSupported: async () => { throw new Error('snapshot read failed'); },
        routeAvailable: vi.fn(),
        applyRoute: vi.fn(),
        changed: vi.fn(),
        skipped,
      });
      if (onFailure === 'block') {
        await expect(failingProbeService.prepare(`failing-probe-acp-${onFailure}`, 'hello')).rejects.toMatchObject({
          action: 'block',
          pluginId: 'guard',
          failure: true,
          reason: 'unsupported-engine',
        });
        expect(skipped).not.toHaveBeenCalled();
      } else {
        await expect(failingProbeService.prepare(`failing-probe-acp-${onFailure}`, 'hello')).resolves.toEqual({});
        expect(skipped).toHaveBeenCalledExactlyOnceWith(`failing-probe-acp-${onFailure}`, 'guard', 'unsupported-engine');
      }
    },
  );

  it.each(['sync', 'async'])('propagates a sanitized host failure for an unexpected %s turn preparation error', async (phase) => {
    const sessionId = 'unexpected-host-error';
    useRuntimePluginPrefsFile({
      [sessionId]: { 'will-start-turn': [{ pluginId: 'router', onFailure: 'block' }] },
    });
    const baseControl = createRuntimePluginControl({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      captureOwner: () => () => true,
      screen: vi.fn(),
    });
    const hostError = new Error('database busy', { cause: new Error('private request text') });
    const runtimePluginControl = {
      ...baseControl,
      run: () => Promise.reject(hostError),
    };
    const log = { info: vi.fn(), warn: vi.fn() };
    const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: { getSession: vi.fn(() => undefined) } as never,
      runtimePluginControl,
      readSessionRuntimeProfiles: vi.fn(async () => ({
        baseline: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
        effective: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
        control: { generation: 0, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
        pendingMutation: null,
      })),
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      log,
    });

    const prepare = async () => prepareRuntimeTurn(sessionId, 'hello', undefined, () => {
      if (phase === 'sync') throw hostError;
    });
    const result = prepare();
    await expect(result).rejects.toThrow(/^Runtime turn preparation failed\.$/);
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('runtime plugin send preparation failed unexpectedly', {
      sessionId,
      stage: 'turn',
      errorType: 'Error',
      reason: 'unexpected-host-error',
    });
  });

  it('does not log or forge PLUGIN_TURN_BLOCKED when prepareRuntimeTurn is aborted via signal', async () => {
    const sessionId = 'aborted-turn-prepare';
    useRuntimePluginPrefsFile({
      [sessionId]: { 'will-start-turn': [{ pluginId: 'router', onFailure: 'block' }] },
    });
    const controller = new AbortController();
    const runtimePluginControl = createRuntimePluginControl({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      captureOwner: () => () => true,
      screen: vi.fn(async () => ({ action: 'allow' as const })),
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: { getSession: vi.fn(() => undefined) } as never,
      runtimePluginControl,
      readSessionRuntimeProfiles: vi.fn(async () => {
        controller.abort();
        throw new RuntimePluginControlError('block', '', true, 'selection-changed');
      }),
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      log,
    });
    const { deps } = createTransactionDeps({
      log,
      prepareRuntimeTurn,
    }, createMockSession({ id: sessionId, agentKind: 'acp' }));

    const result = await createMakerSendTransaction(deps).sendToAgentAccepted(
      sessionId,
      'hello',
      undefined,
      { signal: controller.signal },
    );

    expect(result).toMatchObject({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('completes a mid-session CC -> ACP switch on send #1 and continues cleanly on send #2 after ACP idle recycle', async () => {
    const sessionId = 'mid-session-cc-to-acp';
    useRuntimePluginPrefsFile({
      [sessionId]: {
        'will-start-turn': [{ pluginId: 'router', onFailure: 'allow' }],
        'will-model-request': [{ pluginId: 'optimizer', onFailure: 'skip-optimization' }],
        'will-compose-context': [{ pluginId: 'kev', onFailure: 'allow' }],
        'system-prompt': [{ pluginId: 'prompt-pack', onFailure: 'block' }],
      },
    });
    let currentEngine: 'claude-code' | 'acp' = 'claude-code';
    let liveSession: MakerSendTransactionSession | undefined = createMockSession({
      id: sessionId,
      agentKind: 'claude-code',
      workDir: '/repo',
    });
    const screen = vi.fn(async () => ({ action: 'allow' as const }));
    const runtimePluginControl = createRuntimePluginControl({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      readTaskSettings: runtimePreferences.readTaskRuntimePluginSettings,
      captureOwner: () => () => true,
      screen,
    });
    const contextProviders = createRuntimeContextProviders(runtimePluginControl);
    const ghostTaskSystemPrompt = createStaticPromptProvider({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      find: () => undefined,
    });
    const readSessionRuntimeProfiles = vi.fn(async () => (
      currentEngine === 'claude-code'
        ? {
            baseline: { agentKind: 'claude-code' as const, model: 'minimax-m3.1-flash', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
            effective: { agentKind: 'claude-code' as const, model: 'minimax-m3.1-flash', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
            control: { generation: 0, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
            pendingMutation: null,
          }
        : null
    ));
    const maker = {
      createSession: vi.fn(),
      getSession: vi.fn((id: string) => (id === sessionId ? liveSession : undefined)),
      closeSession: vi.fn(async () => { liveSession = undefined; }),
      getSessionMeta: vi.fn(async () => ({
        id: sessionId,
        agentKind: currentEngine,
        model: currentEngine === 'acp' ? 'gemini-4-neon' : 'minimax-m3.1-flash',
      })),
    };
    const { prepareTaskPromptForSend } = createRuntimePluginTaskPrompt({
      maker: maker as never,
      ghostTaskSystemPrompt,
      readSessionRuntimeProfiles,
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: maker as never,
      runtimePluginControl,
      readSessionRuntimeProfiles,
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      managedAcpRequestSupported: vi.fn(async () => false),
      log,
    });
    const reconcileCreateOptsWithDb = createSessionOptionsReconciler({
      log,
      readSession: async () => ({
        agentKind: currentEngine === 'acp' ? 'acp' : 'cc',
        model: currentEngine === 'acp' ? 'gemini-4-neon' : 'minimax-m3.1-flash',
        providerId: currentEngine === 'acp' ? 'acp-plugin:_root__cindy-antigravity-acp:agy' : 'xd',
        sdkSessionId: currentEngine === 'acp' ? 'acp-native-2' : 'cc-native-1',
        effort: undefined,
        fastMode: false,
        permissionMode: 'ask',
        planModeEnabled: false,
        agentDeviceId: null,
        remoteHostId: null,
      }),
    });
    const createdSessions: MakerSendTransactionSession[] = [];
    const { deps } = createTransactionDeps({
      log,
      getSession: vi.fn((id: string) => (id === sessionId ? liveSession : undefined)),
      closeSession: vi.fn(async () => { liveSession = undefined; }),
      closeSessionIfCurrent: vi.fn(async () => { liveSession = undefined; }),
      bootstrapSession: vi.fn(async (opts: MakerSessionCreateOpts) => {
        const next = createMockSession({
          id: opts.id ?? sessionId,
          agentKind: opts.agentKind,
          workDir: opts.workingDir,
          remoteHostId: opts.remoteHostId ?? null,
        });
        liveSession = next;
        createdSessions.push(next);
        return {
          session: next,
          didInjectOrcaInstructions: false,
          didInjectProjectContext: false,
        };
      }),
      applyPendingAgentSwitch: vi.fn(async () => {
        if (currentEngine === 'claude-code') {
          currentEngine = 'acp';
          liveSession = undefined;
        }
      }),
      prepareRuntimeTurn,
      prepareRuntimePrompt: prepareTaskPromptForSend,
      composeRuntimeContext: (id, readText, signal) => contextProviders.compose(id, readText, signal),
      reconcileCreateOptsWithDb,
    });
    const tx = createMakerSendTransaction(deps);
    const mixedCreateOpts: MakerSessionCreateOpts = {
      id: sessionId,
      agentKind: 'claude-code',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
      workingDir: '/repo',
    };

    const first = await tx.sendToAgentAccepted(sessionId, 'first message on antigravity', { ...mixedCreateOpts });
    expect(first.accepted).toBe(true);
    expect(createdSessions).toHaveLength(1);
    expect(createdSessions[0]!.agentKind).toBe('acp');
    expect(createdSessions[0]!.send).toHaveBeenCalledOnce();

    liveSession = undefined;

    const second = await tx.sendToAgentAccepted(sessionId, 'second message after idle recycle', { ...mixedCreateOpts });
    expect(second.accepted).toBe(true);
    expect(createdSessions).toHaveLength(2);
    expect(createdSessions[1]!.agentKind).toBe('acp');
    expect(createdSessions[1]!.send).toHaveBeenCalledOnce();
    expect(log.warn).not.toHaveBeenCalledWith('runtime plugin stopped send preparation', expect.anything());
  });

  it('never writes raw plugin verdict reasons, tokens, paths, or unexpected error messages to logs or user failure text', async () => {
    const verdictSessionId = 'secret-verdict-session';
    const tokenFailureSessionId = 'token-failure-session';
    const unexpectedSessionId = 'secret-unexpected-session';
    useRuntimePluginPrefsFile({
      [verdictSessionId]: { 'will-start-turn': [{ pluginId: 'guard-plugin', onFailure: 'block' }] },
      [tokenFailureSessionId]: { 'will-start-turn': [{ pluginId: 'guard-plugin', onFailure: 'block' }] },
      [unexpectedSessionId]: { 'will-start-turn': [{ pluginId: 'guard-plugin', onFailure: 'block' }] },
    });
    const secretVerdictReason = 'Denied prompt containing Bearer sk-ant-api03-SECRET999 at /Users/alice/.ssh/id_rsa';
    const tokenLikeReason = 'ghp_1234567890SECRETTOKEN';
    const secretHostErrorCode = 'private host error code';
    const secretHostError = Object.assign(
      new Error('SQLITE_BUSY on /Users/alice/private.db with token sk-live-SECRET888'),
      { name: 'CustomError sk-leak-name', code: secretHostErrorCode },
    );
    const screen = vi.fn(async (_point: string, data: GhostControlPointData) => {
      const id = 'sessionId' in data ? data.sessionId : '';
      if (id === verdictSessionId) {
        return {
          action: 'block' as const,
          ghostId: 'guard-plugin',
          ghostName: 'Guard',
          failure: false,
          reason: secretVerdictReason,
        };
      }
      return {
        action: 'block' as const,
        ghostId: 'guard-plugin',
        ghostName: 'Guard',
        failure: true,
        reason: tokenLikeReason,
      };
    });
    const baseControl = createRuntimePluginControl({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      captureOwner: () => () => true,
      screen,
    });
    const ccProfiles = async () => ({
      baseline: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
      effective: { agentKind: 'claude-code' as const, model: 'claude-sonnet', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null },
      control: { generation: 0, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
      pendingMutation: null,
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: { getSession: vi.fn(() => undefined) } as never,
      runtimePluginControl: baseControl,
      readSessionRuntimeProfiles: vi.fn(ccProfiles),
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      log,
    });

    const verdictResult = await prepareRuntimeTurn(verdictSessionId, 'hello');
    expect(verdictResult).toMatchObject({
      failure: {
        accepted: false,
        reason: 'PLUGIN_TURN_BLOCKED',
        outcome: {
          code: 'PLUGIN_TURN_BLOCKED',
          message: 'The selected runtime plugin stopped this reply.',
        },
      },
    });
    expect(log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
      sessionId: verdictSessionId,
      stage: 'turn',
      action: 'block',
      pluginId: 'guard-plugin',
      failure: false,
      reason: 'plugin-verdict',
    });

    const tokenFailureResult = await prepareRuntimeTurn(tokenFailureSessionId, 'hello');
    expect(tokenFailureResult).toMatchObject({
      failure: {
        accepted: false,
        reason: 'PLUGIN_TURN_BLOCKED',
        outcome: {
          code: 'PLUGIN_TURN_BLOCKED',
          message: 'The selected runtime plugin stopped this reply.',
        },
      },
    });
    expect(log.warn).toHaveBeenCalledWith('runtime plugin stopped send preparation', {
      sessionId: tokenFailureSessionId,
      stage: 'turn',
      action: 'block',
      pluginId: 'guard-plugin',
      failure: true,
      reason: 'control-failure',
    });

    const failingTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: { getSession: vi.fn(() => undefined) } as never,
      runtimePluginControl: {
        ...baseControl,
        run: () => Promise.reject(secretHostError),
      },
      readSessionRuntimeProfiles: vi.fn(ccProfiles),
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      log,
    });
    const rejected = failingTurn(unexpectedSessionId, 'hello');
    await expect(rejected).rejects.toMatchObject({ name: 'Error', message: 'Runtime turn preparation failed.' });
    await expect(rejected).rejects.not.toHaveProperty('code');
    await expect(rejected).rejects.not.toHaveProperty('cause');
    expect(log.warn).toHaveBeenCalledWith('runtime plugin send preparation failed unexpectedly', {
      sessionId: unexpectedSessionId,
      stage: 'turn',
      errorType: 'Error',
      reason: 'unexpected-host-error',
    });

    const serializedLogs = JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls]);
    for (const forbidden of [
      'sk-ant-api03-SECRET999',
      '/Users/alice/.ssh/id_rsa',
      'ghp_1234567890SECRETTOKEN',
      'sk-live-SECRET888',
      'sk-leak-name',
      secretHostErrorCode,
      '/Users/alice/private.db',
    ]) {
      expect(serializedLogs).not.toContain(forbidden);
    }
  });

  it.each([
    { label: 'replaces router A with B while built-in route resolves', route: { agentKind: 'cc' as const, model: 'claude-sonnet', providerId: 'xd' }, mutation: 'replace' as const },
    { label: 'removes router A while built-in route resolves', route: { agentKind: 'cc' as const, model: 'claude-sonnet', providerId: 'xd' }, mutation: 'remove' as const },
    { label: 'changes owner while built-in route resolves', route: { agentKind: 'cc' as const, model: 'claude-sonnet', providerId: 'xd' }, mutation: 'owner' as const },
    { label: 'replaces router A with B while ACP null route resolves', route: null, mutation: 'replace' as const },
    { label: 'removes router A while ACP null route resolves', route: null, mutation: 'remove' as const },
    { label: 'changes owner while ACP null route resolves', route: null, mutation: 'owner' as const },
    { label: 'changes owner while route lookup throws', route: 'throw' as const, mutation: 'owner' as const },
  ])('rejects will-start-turn with selection-changed when $label', async ({ route, mutation }) => {
    let settings: RuntimePluginSettings = {
      'will-start-turn': [{ pluginId: 'router-a', onFailure: 'allow' }],
    };
    let ownerGeneration = 0;
    const screen = vi.fn(async () => ({
      action: 'route' as const,
      ghostId: 'router-b',
      ghostName: 'Router B',
      route: { agentKind: 'pi' as const, model: 'gpt-5', providerId: 'openai' },
      reason: '',
    }));
    const applyRoute = vi.fn(async () => {});
    const skippedTurn = vi.fn();
    const control = createRuntimePluginControl({
      readSettings: () => settings,
      captureOwner: () => {
        const captured = ownerGeneration;
        return () => ownerGeneration === captured;
      },
      screen,
    });
    let resolveLookup!: () => void;
    const lookupGate = new Promise<void>(resolve => { resolveLookup = resolve; });
    const service = createTaskRuntimePlugins({
      control,
      diagnose: vi.fn(),
      readSettings: () => settings,
      readRoute: async () => {
        await lookupGate;
        if (route === 'throw') throw new Error('Account changed');
        return route;
      },
      routeAvailable: vi.fn(async () => true),
      applyRoute,
      changed: vi.fn(),
      skippedTurn,
    });

    const pending = service.prepare('turn-race-session', 'sensitive turn text');
    if (mutation === 'replace') {
      settings = { 'will-start-turn': [{ pluginId: 'router-b', onFailure: 'allow' }] };
    } else if (mutation === 'remove') {
      settings = {};
    } else {
      ownerGeneration += 1;
    }
    resolveLookup();

    await expect(pending).rejects.toMatchObject({
      action: 'block',
      pluginId: '',
      failure: true,
      reason: 'selection-changed',
    });
    expect(screen).not.toHaveBeenCalled();
    expect(applyRoute).not.toHaveBeenCalled();
    expect(skippedTurn).not.toHaveBeenCalled();
  });

  it.each([
    { initial: 'allow' as const, updated: 'block' as const },
    { initial: 'skip-optimization' as const, updated: 'block' as const },
    { initial: 'allow' as const, updated: 'skip' as const },
    { initial: 'skip-optimization' as const, updated: 'skip' as const },
  ])(
    're-evaluates will-model-request policy after managedAcpRequestSupported resolves false when policy escalates from $initial to $updated',
    async ({ initial, updated }) => {
      let settings: RuntimePluginSettings = {
        'will-model-request': [{ pluginId: 'guard', onFailure: initial }],
      };
      const skipped = vi.fn();
      const control = createRuntimePluginControl({
        readSettings: () => settings,
        captureOwner: () => () => true,
        screen: vi.fn(async () => ({ action: 'allow' as const })),
      });
      let resolveProbe!: (supported: boolean) => void;
      let markProbeStarted!: () => void;
      const probeStarted = new Promise<void>(resolve => { markProbeStarted = resolve; });
      const service = createTaskRuntimePlugins({
        control,
        diagnose: vi.fn(),
        readSettings: () => settings,
        readRoute: async () => null,
        managedAcpRequestSupported: () => {
          markProbeStarted();
          return new Promise<boolean>(resolve => { resolveProbe = resolve; });
        },
        routeAvailable: vi.fn(),
        applyRoute: vi.fn(),
        changed: vi.fn(),
        skipped,
      });

      const pending = service.prepare(`acp-probe-race-${initial}-${updated}`, 'hello');
      await probeStarted;
      settings = { 'will-model-request': [{ pluginId: 'guard', onFailure: updated }] };
      resolveProbe(false);

      await expect(pending).rejects.toMatchObject({
        action: updated,
        pluginId: 'guard',
        failure: true,
        reason: 'unsupported-engine',
      });
      expect(skipped).not.toHaveBeenCalled();
    },
  );

  it('re-evaluates will-model-request settings after managedAcpRequestSupported for removal, downgrade, managed true, and blocks sendToAgentAccepted end-to-end', async () => {
    let settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'optimizer', onFailure: 'allow' }],
    };
    const skipped = vi.fn();
    const control = createRuntimePluginControl({
      readSettings: () => settings,
      captureOwner: () => () => true,
      screen: vi.fn(async () => ({ action: 'allow' as const })),
    });

    let resolveRemovedProbe!: (supported: boolean) => void;
    let markRemovedStarted!: () => void;
    const removedStarted = new Promise<void>(resolve => { markRemovedStarted = resolve; });
    const removedService = createTaskRuntimePlugins({
      control,
      diagnose: vi.fn(),
      readSettings: () => settings,
      readRoute: async () => null,
      managedAcpRequestSupported: () => {
        markRemovedStarted();
        return new Promise<boolean>(resolve => { resolveRemovedProbe = resolve; });
      },
      routeAvailable: vi.fn(),
      applyRoute: vi.fn(),
      changed: vi.fn(),
      skipped,
    });
    const removedPending = removedService.prepare('acp-probe-removed', 'hello');
    await removedStarted;
    settings = {};
    resolveRemovedProbe(false);
    await expect(removedPending).resolves.toEqual({});
    expect(skipped).not.toHaveBeenCalled();

    settings = { 'will-model-request': [{ pluginId: 'guard', onFailure: 'allow' }] };
    let resolveManagedProbe!: (supported: boolean) => void;
    let markManagedStarted!: () => void;
    const managedStarted = new Promise<void>(resolve => { markManagedStarted = resolve; });
    const managedService = createTaskRuntimePlugins({
      control,
      diagnose: vi.fn(),
      readSettings: () => settings,
      readRoute: async () => null,
      managedAcpRequestSupported: () => {
        markManagedStarted();
        return new Promise<boolean>(resolve => { resolveManagedProbe = resolve; });
      },
      routeAvailable: vi.fn(),
      applyRoute: vi.fn(),
      changed: vi.fn(),
      skipped,
    });
    const managedPending = managedService.prepare('acp-probe-managed', 'hello');
    await managedStarted;
    settings = { 'will-model-request': [{ pluginId: 'guard', onFailure: 'block' }] };
    resolveManagedProbe(true);
    await expect(managedPending).resolves.toEqual({});
    expect(skipped).not.toHaveBeenCalled();

    settings = { 'will-model-request': [{ pluginId: 'guard', onFailure: 'block' }] };
    let resolveRouteErrProbe!: (supported: boolean) => void;
    let markRouteErrStarted!: () => void;
    const routeErrStarted = new Promise<void>(resolve => { markRouteErrStarted = resolve; });
    const routeErrService = createTaskRuntimePlugins({
      control,
      diagnose: vi.fn(),
      readSettings: () => settings,
      readRoute: async () => { throw new Error('route lookup failed'); },
      managedAcpRequestSupported: () => {
        markRouteErrStarted();
        return new Promise<boolean>(resolve => { resolveRouteErrProbe = resolve; });
      },
      routeAvailable: vi.fn(),
      applyRoute: vi.fn(),
      changed: vi.fn(),
      skipped,
    });
    const routeErrPending = routeErrService.prepare('acp-route-err-policy-change', 'hello');
    await routeErrStarted;
    settings = { 'will-model-request': [{ pluginId: 'guard', onFailure: 'skip' }] };
    resolveRouteErrProbe(false);
    await expect(routeErrPending).rejects.toMatchObject({
      action: 'skip',
      pluginId: 'guard',
      failure: true,
      reason: 'unsupported-engine',
    });

    const sessionId = 'acp-e2e-probe-escalation';
    useRuntimePluginPrefsFile({
      [sessionId]: { 'will-model-request': [{ pluginId: 'guard', onFailure: 'allow' }] },
    });
    const liveSession = createMockSession({ id: sessionId, agentKind: 'acp' });
    const log = { info: vi.fn(), warn: vi.fn() };
    const runtimePluginControl = createRuntimePluginControl({
      readSettings: runtimePreferences.readRuntimePluginSettings,
      captureOwner: () => () => true,
      screen: vi.fn(async () => ({ action: 'allow' as const })),
    });
    let resolveE2eProbe!: (supported: boolean) => void;
    let markE2eStarted!: () => void;
    const e2eStarted = new Promise<void>(resolve => { markE2eStarted = resolve; });
    const prepareRuntimeTurn = createPrepareTaskRuntimePluginTurn({
      readPendingSelection: () => undefined,
      maker: { getSession: vi.fn(() => liveSession) } as never,
      runtimePluginControl,
      readSessionRuntimeProfiles: vi.fn(async () => null),
      isPluginModelRouteAvailableNow: vi.fn(async () => true),
      applyRoute: vi.fn(async () => {}),
      managedAcpRequestSupported: () => {
        markE2eStarted();
        return new Promise<boolean>(resolve => { resolveE2eProbe = resolve; });
      },
      log,
    });
    const { deps } = createTransactionDeps({ log, prepareRuntimeTurn }, liveSession);
    const sendPending = createMakerSendTransaction(deps).sendToAgentAccepted(sessionId, 'hello');
    await e2eStarted;
    await runtimePreferences.writeRuntimePluginSettings(sessionId, {
      'will-model-request': [{ pluginId: 'guard', onFailure: 'block' }],
    });
    resolveE2eProbe(false);

    const outcome = await sendPending;
    expect(outcome).toMatchObject({
      accepted: false,
      reason: 'PLUGIN_TURN_BLOCKED',
      outcome: {
        kind: 'host-send',
        code: 'PLUGIN_TURN_BLOCKED',
        message: 'The selected runtime plugin stopped this reply. (unsupported-engine)',
      },
    });
    expect(liveSession.send).not.toHaveBeenCalled();
  });
});
