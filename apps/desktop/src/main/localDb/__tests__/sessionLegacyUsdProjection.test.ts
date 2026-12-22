import { afterEach, describe, expect, it, vi } from 'vitest';

import { sessionToCamel, setSessionRuntimeProjector, type SessionRowWithCount } from '../mapper';
import { setHostAutoContinuePendingRegistry, setSessionInterruptionBootAtForTests } from '../sessionInterruptionBoot';
import { projectSessionActivity } from '@cindy/maker-shared/session-activity';
import { createSessionRuntimeProjector, createSessionRuntimeProjection } from '../../maker-ipc/sessionRuntimeProjection';

afterEach(() => {
  setSessionRuntimeProjector(null);
  setHostAutoContinuePendingRegistry(null);
  setSessionInterruptionBootAtForTests(Date.now());
});

describe('host interruption evidence on serialized session rows', () => {
  it('restores a pre-boot alert without activity history and clears with existing ended patches', () => {
    setSessionInterruptionBootAtForTests(2000);
    const session = sessionToCamel(
      sessionRow({ source: 'desktop', activeTurnStartedAt: 1000, lastTurnEndedAt: 900 }),
    );
    expect(session.interruptedTurnStartedAt).toBe(1000);
    const project = (interruption: typeof session) =>
      projectSessionActivity({ sessionId: session.id, interruption, attention: false });
    expect(project(session)).toMatchObject({ phase: 'error', attention: true });
    expect(project({ ...session })).toMatchObject({ phase: 'error', attention: true });
    expect(project({ ...session, lastTurnEndedAt: 1000 })).toMatchObject({
      phase: 'idle',
      attention: false,
    });
    expect(project({ ...session, clearedAt: new Date(1000).toISOString() })).toMatchObject({
      phase: 'idle',
      attention: false,
    });
    expect(project({ ...session, activeTurnStartedAt: 2500 })).toMatchObject({
      phase: 'idle',
      attention: false,
    });
  });

  it('serves an interruption that is being continued automatically as waiting, and as red once released', () => {
    setSessionInterruptionBootAtForTests(2000);
    const pending = new Set(['s-1']);
    setHostAutoContinuePendingRegistry({ isPending: (id) => pending.has(id), noteTurnEnded: () => false, noteVisibilityLost: () => false });
    const row = sessionRow({ source: 'desktop', activeTurnStartedAt: 1000, lastTurnEndedAt: 900 });

    const waiting = sessionToCamel(row);
    expect(waiting).toMatchObject({ interruptedTurnStartedAt: null, autoContinuePending: true });
    expect(projectSessionActivity({ sessionId: 's-1', interruption: waiting, attention: false }))
      .toMatchObject({ phase: 'idle', attention: false });
    expect(sessionToCamel(sessionRow({ source: 'desktop', activeTurnStartedAt: 1000, lastTurnEndedAt: 1000 })).autoContinuePending)
      .toBeUndefined();

    pending.clear();
    const released = sessionToCamel(row);
    expect(released.interruptedTurnStartedAt).toBe(1000);
    expect(released.autoContinuePending).toBeUndefined();
  });

  it.each([
    { source: 'side-chat', sideChatPromoted: true },
    { source: 'review' },
    { source: 'desktop', hiddenAt: 950 },
  ] as const)('preserves interruption evidence for sessions outside the auto-continue list: %j', (patch) => {
    setSessionInterruptionBootAtForTests(2000);
    setHostAutoContinuePendingRegistry({ isPending: () => true, noteTurnEnded: () => false, noteVisibilityLost: () => false });
    const session = sessionToCamel(sessionRow({ activeTurnStartedAt: 1000, lastTurnEndedAt: 900, ...patch }));
    expect(session.interruptedTurnStartedAt).toBe(1000);
    expect(session.autoContinuePending).toBeUndefined();
  });

  it.each([
    { activeTurnStartedAt: 2000 },
    { activeTurnStartedAt: 2500 },
    { lastTurnEndedAt: 1000 },
    { clearedAt: 1000 },
    { status: 'archived' },
    { status: 'deleted' },
    { source: 'unknown' },
  ])('does not mark a live, handled or hidden task: %j', (patch) => {
    setSessionInterruptionBootAtForTests(2000);
    const session = sessionToCamel(
      sessionRow({
        source: 'desktop',
        activeTurnStartedAt: 1000,
        ...patch,
      } as Partial<SessionRowWithCount>),
    );
    expect(session.interruptedTurnStartedAt).toBeNull();
  });
});

function sessionRow(overrides: Partial<SessionRowWithCount>): SessionRowWithCount {
  const base = {
    id: 's-1',
    title: 'New Maker',
    workingDir: null,
    workspaceKind: 'project',
    model: 'claude-sonnet-5',
    effort: 'high',
    permissionMode: 'ask',
    providerId: null,
    status: 'active',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    totalCostAmount: 0,
    totalCostCurrency: null,
    totalCostIsApproximate: false,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    planModeEnabled: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    agentKind: 'claude-code',
    source: null,
    orcaRole: null,
    parentSessionId: null,
    forkedAtMessageId: null,
    worktreePath: null,
    usedProjectContext: false,
    extraDirs: null,
    remoteHostId: null,
    activeTurnStartedAt: null,
    lastTurnEndedAt: null,
    summary: null,
    createdAt: 1_753_300_000_000,
    updatedAt: 1_753_300_000_000,
    messageCount: 0,
    latestMessageContent: null,
    latestMessageRole: null,
  };
  return { ...base, ...overrides } as SessionRowWithCount;
}

describe('sessionToCamel legacy totalCostUsd projection', () => {
  it('merges USD structured spend into the legacy scalar', () => {
    const session = sessionToCamel(
      sessionRow({
        totalCostUsd: 1.5,
        totalCostAmount: 0.5,
        totalCostCurrency: 'USD',
      }),
    );
    expect(session.totalCostUsd).toBeCloseTo(2.0, 10);
  });

  it('keeps the frozen legacy value when structured spend is CNY', () => {
    const session = sessionToCamel(
      sessionRow({
        totalCostUsd: 1.5,
        totalCostAmount: 3.35,
        totalCostCurrency: 'CNY',
      }),
    );
    expect(session.totalCostUsd).toBe(1.5);
  });

  it('passes the legacy value through when no structured spend exists', () => {
    const session = sessionToCamel(sessionRow({ totalCostUsd: 1.5 }));
    expect(session.totalCostUsd).toBe(1.5);
  });
});

describe('sessionToCamel runtime projection', () => {
  it('adds the effective runtime route to shared desktop and device-link snapshots', () => {
    setSessionRuntimeProjector((session) => ({
      model: 'gpt-runtime',
      providerId: 'openai',
      effort: 'xhigh',
      fastMode: true,
      runtimeGeneration: 4,
      runtimeBaseline: {
        agentKind: 'codex',
        model: session.model,
        providerId: session.providerId ?? null,
        effort: session.effort,
        fastMode: session.fastMode,
      },
      runtimeEffective: {
        agentKind: 'codex',
        model: 'gpt-runtime',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: true,
      },
      runtimePending: null,
    }));

    const session = sessionToCamel(
      sessionRow({
        agentKind: 'codex',
        model: 'gpt-baseline',
        providerId: 'xd',
        effort: 'high',
        fastMode: false,
      }),
    );

    expect(session).toMatchObject({
      model: 'gpt-runtime',
      providerId: 'openai',
      effort: 'xhigh',
      fastMode: true,
      runtimeGeneration: 4,
      runtimeBaseline: {
        model: 'gpt-baseline',
        providerId: 'xd',
        effort: 'high',
        fastMode: false,
      },
      runtimeEffective: {
        model: 'gpt-runtime',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: true,
      },
      runtimePending: null,
    });
  });

  it('clears the baseline effort when the effective runtime model has fixed strength', () => {
    setSessionRuntimeProjector((session) => ({
      model: 'fixed-strength-model',
      providerId: 'openai',
      effort: '',
      fastMode: false,
      runtimeGeneration: 5,
      runtimeBaseline: {
        agentKind: 'codex',
        model: session.model,
        providerId: session.providerId ?? null,
        effort: session.effort,
        fastMode: session.fastMode,
      },
      runtimeEffective: {
        agentKind: 'codex',
        model: 'fixed-strength-model',
        providerId: 'openai',
        effort: null,
        fastMode: false,
      },
      runtimePending: null,
    }));

    const session = sessionToCamel(
      sessionRow({ model: 'gpt-baseline', effort: 'high', providerId: 'xd' }),
    );

    expect(session.model).toBe('fixed-strength-model');
    expect(session.effort).toBe('');
    expect(session.runtimeEffective?.effort).toBeNull();
  });

  it('keeps a plugin-engine task as stored while built-in tasks still get the runtime route', () => {
    const { projectScheduledPreferences } = createSessionRuntimeProjection({ broadcastSessionPatched: vi.fn() });
    setSessionRuntimeProjector(createSessionRuntimeProjector({
      projectScheduledPreferences,
      runtimePluginsSelected: () => false,
    }));
    const engineTask = sessionToCamel(sessionRow({
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      model: '["deepseek-official","deepseek-v4-pro"]',
    } as Partial<SessionRowWithCount>));
    expect(engineTask).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      model: '["deepseek-official","deepseek-v4-pro"]',
      runtimePluginsSelected: false,
    });
    expect(engineTask.runtimeEffective).toBeUndefined();

    const builtinTask = sessionToCamel(sessionRow({ agentKind: 'cc', model: 'claude-sonnet-5', providerId: 'xd' }));
    expect(builtinTask).toMatchObject({
      agentKind: 'cc',
      model: 'claude-sonnet-5',
      runtimeEffective: { agentKind: 'claude-code', model: 'claude-sonnet-5', providerId: 'xd' },
    });
  });

  it.each([
    { name: 'legacy-missing-map', agentKind: 'acp' as const, sdkSessionId: 'legacy-native', nativeMap: new Map<string, string>(), taskPin: 'manual-b', autoSwitch: true, expected: 'default' },
    { name: 'explicit-native-map', agentKind: 'acp' as const, sdkSessionId: 'mapped-native', nativeMap: new Map([['mapped-native', 'acct-a']]), taskPin: 'manual-b', autoSwitch: true, expected: 'acct-a' },
    { name: 'unstarted', agentKind: 'acp' as const, sdkSessionId: null, nativeMap: new Map<string, string>(), taskPin: 'manual-b', autoSwitch: true, expected: 'manual-b' },
    { name: 'paused-source', agentKind: 'acp' as const, sdkSessionId: 'legacy-native', nativeMap: new Map<string, string>(), taskPin: 'manual-b', autoSwitch: false, expected: 'default' },
    { name: 'non-acp-native-differs', agentKind: 'cc' as const, sdkSessionId: 'cc-native', nativeMap: new Map([['cc-native', 'acct-a']]), taskPin: 'manual-b', autoSwitch: true, expected: 'acct-a' },
  ])('forwards sdkSessionId to modelGroupBinding projection for $name', ({ agentKind, sdkSessionId, nativeMap, taskPin, autoSwitch, expected }) => {
    const { projectScheduledPreferences } = createSessionRuntimeProjection({ broadcastSessionPatched: vi.fn() });
    const resolveAccount = (nativeId: string | null | undefined) => {
      if (nativeId) {
        const mapped = nativeMap.get(nativeId);
        if (mapped) return mapped;
        if (agentKind === 'acp') return 'default';
      }
      return taskPin;
    };
    setSessionRuntimeProjector(createSessionRuntimeProjector({
      projectScheduledPreferences,
      runtimePluginsSelected: () => false,
      projectModelGroupBinding: (_id, target) => ({
        modelGroupBinding: {
          selection: { type: 'route', id: 'synthetic-source' },
          routeName: 'Synthetic source',
          autoSwitch,
          currentAccountId: resolveAccount('sdkSessionId' in target ? target.sdkSessionId : undefined),
        },
        modelGroupCurrentBinding: null,
      }),
    }));
    const session = sessionToCamel(sessionRow({
      sdkSessionId,
      agentKind,
      providerId: agentKind === 'acp' ? 'acp-plugin:test:engine' : 'openai',
    }));
    expect(session.modelGroupBinding?.currentAccountId).toBe(expected);
    if (agentKind === 'acp' && sdkSessionId === 'mapped-native') {
      nativeMap.set('mapped-native', 'acct-b');
      const switched = sessionToCamel(sessionRow({
        sdkSessionId,
        agentKind,
        providerId: 'acp-plugin:test:engine',
      }));
      expect(switched.modelGroupBinding?.currentAccountId).toBe('acct-b');
    }
  });

  it('removes the injected runtime projection when the composition root is reset', () => {
    setSessionRuntimeProjector(() => ({ model: 'temporary-model' }));
    setSessionRuntimeProjector(null);

    expect(sessionToCamel(sessionRow({ model: 'persisted-model' })).model).toBe('persisted-model');
  });
});
