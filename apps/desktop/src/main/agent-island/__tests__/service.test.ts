import { createNotificationDismissalLedger } from '../../device-link/notificationDismissal';
import { retireReadMobileNotifications, retireAnsweredMobileNotifications } from '../../device-link/notificationDismissalHost';
vi.mock('../../device-link/notificationDismissalHost', () => ({ retireReadMobileNotifications: vi.fn(), retireAnsweredMobileNotifications: vi.fn() }));
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { ScriptTarget, transpileModule } from 'typescript';
import type { AgentIslandLiveActivity } from '../liveActivity.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRestoredQuestionAlreadyAnswered } from '@cindy/maker-shared/interaction';
import type { BrowserWindow } from 'electron';
import { SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';
import type { AgentEvent, InteractionRequest } from '@cindy/maker-core';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { computeAgentIslandWindowBounds, type AgentIslandLayoutPreference } from '../geometry.js';
import {
  AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL,
  AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL,
  AGENT_ISLAND_PREVIEW_SOUND_CHANNEL,
  AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL,
  AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL,
  AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL,
  AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL,
  AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL,
  AGENT_ISLAND_SET_COMPANION_CHATS_CHANNEL,
  AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL,
  AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL,
  AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL,
  DEFAULT_AGENT_ISLAND_SOUND_SETTINGS,
  computeAgentIslandContentHeight,
  type AgentIslandDisplayState,
  type AgentIslandSessionActivity,
  type AgentIslandSessionPhase,
  type AgentIslandSoundChoice,
  type AgentIslandSoundSettings,
} from '../../../shared/agentIsland.js';
import { AGENT_ISLAND_DISPLAY_CONFIG } from '../displayConfig.js';
import { syncAgentIslandGroupChat, type AgentIslandState } from '../state.js';
import { handOffCompletedUnread, registerAwaitingQuestionSource, writeCompletedUnreadHandoff } from '../completedUnreadHandoff.js';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { clearOrcaManualInterruptTestingState, forgetKnownOrcaWorkerSession, markKnownOrcaWorkerSession } from '../../maker-ipc/orcaManualInterrupt.js';
import { createSessionActivityReader } from '../../maker-ipc/sessionActivityProjection.js';
import type { AgentIslandNativeFrame } from '../MacAgentIslandNativeHost.js';
import { markAppContentWindow } from '../../windowFocusClassifier.js';
import type { AgentIslandService } from '../service.js';
import type { AgentIslandSessionSidebarFacts } from '../sidebarFacts.js';
import type { AgentIslandCompanionIdentity } from '../companionIdentity.js';
import { setDeepLinkMainWindow, takePendingDeepLink } from '../../deepLink.js';
import { registerSecondaryAppWindow, unregisterSecondaryAppWindow } from '../../secondaryWindowRegistry.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { setTaskChangeListener, type TaskChangeEvent } from '../../localDb/taskEvents.js';
import { getSafeDataOwnerPushStamp } from '../../device-link/broadcast-tap.js';

const serviceInstances = vi.hoisted(() => new Set<AgentIslandService>());
vi.mock('../service.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../service.js')>();
  return {
    ...actual,
    AgentIslandService: class extends actual.AgentIslandService {
      constructor(...args: ConstructorParameters<typeof actual.AgentIslandService>) {
        super(...args);
        serviceInstances.add(this);
      }
    },
  };
});

afterEach(() => {
  for (const service of serviceInstances) service.resetRuntimeState();
  serviceInstances.clear();
});

const REMOTE_DAEMON_CLOSED_REASON = 'remote_daemon_closed';

async function settleAsyncReads(): Promise<void> {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => 'test-owner',
  isAppSessionBoundaryPending: () => false,
  getActiveAppSession: () => ({ dataOwnerId: 'test-owner', generation: 1, mode: 'local' }),
}));

const protectedFolderFile = (kind: 'Desktop' | 'Documents', file: string): string =>
  path.join(homedir(), kind, file);

function handleInteractionRequestForTest(
  service: AgentIslandService,
  meta: Parameters<AgentIslandService['handleInteractionRequest']>[0],
  request: InteractionRequest,
): void {
  service.handleInteractionRequest(
    meta,
    request,
    service.captureInteractionEpoch(meta.sessionId),
  );
}

const mocks = vi.hoisted(() => ({
  services: new Set<AgentIslandService>(),
  attached: vi.fn(),
  confirmIslandArchive: vi.fn(),
  patchSessionMetaInDb: vi.fn(),
  remoteInvoke: vi.fn(),
  getSessionRowSnapshot: vi.fn<() => Promise<{
    status: string;
    title: string | null;
    userSendAt: number | null;
    workingDir: string | null;
    projectDir?: string | null;
    workspaceKind: string | null;
    source?: string | null;
  } | null>>(() => Promise.resolve(null)),
  readSessionInboxFacts: vi.fn<(sessionId: string) => Promise<import('../../localDb/sessionInboxFacts.js').SessionInboxFacts | null>>(() => Promise.resolve(null)),
  verifyRestoredAsyncQuestions: vi.fn<(sessionId: string, cards: { clientId: string; requestId: string; until: number }[]) => Promise<{ clientId: string; requestId: string; until: number }[]>>(),
  isSessionNotificationsMutedSync: vi.fn((_sessionId: string) => false),
  isSessionHiddenSync: vi.fn((_sessionId: string) => false),
  readAgentIslandCompanion: vi.fn<(sessionId: string) => Promise<AgentIslandCompanionIdentity | null>>(() => Promise.resolve(null)),
  companionAvatarThumbnail: vi.fn<(avatar: string, deviceId?: string | null) => Promise<string | undefined>>(() => Promise.resolve(undefined)),
  primaryDisplay: {
    id: 1,
    label: 'Built-in Retina Display',
    bounds: { x: 0, y: 0, width: 1728, height: 1117 },
    internal: false,
  },
  displays: [] as Array<{
    id: number;
    label?: string;
    bounds: { x: number; y: number; width: number; height: number };
    internal: boolean;
  }>,
  getPrimaryDisplay: vi.fn(),
  getDisplayMatching: vi.fn(),
  getAllDisplays: vi.fn(),
  onDisplayEvent: vi.fn<(event: string, listener: () => void) => void>(),
  getPreferredSystemLanguages: vi.fn(),
  getLocale: vi.fn(),
  ipcHandle: vi.fn(),
  browserWindowFromWebContents: vi.fn(),
  browserWindowGetAllWindows: vi.fn<() => BrowserWindow[]>(() => []),
  readLayoutPreferences: vi.fn<() => Map<number, AgentIslandLayoutPreference>>(() => new Map()),
  readDetachedLayoutPreferences: vi.fn<() => AgentIslandLayoutPreference[]>(() => []),
  writeLayoutPreference: vi.fn(),
  writeLayoutPreferences: vi.fn(),
  tapWindowBroadcast: vi.fn(),
  showMessageBox: vi.fn(),
  openExternal: vi.fn(),
  opendir: vi.fn<(...args: unknown[]) => Promise<{ read(): Promise<null>; close(): Promise<void> }>>(),
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../../security/trustedAppRenderer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../security/trustedAppRenderer.js')>()),
  assertTrustedAppRendererEvent: mocks.assertTrustedAppRendererEvent,
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  opendir: mocks.opendir,
}));

function tccDeniedError(): NodeJS.ErrnoException {
  const error = new Error('EPERM: operation not permitted, scandir') as NodeJS.ErrnoException;
  error.code = 'EPERM';
  return error;
}

vi.mock('electron', () => {
  return {
    app: {
      focus: vi.fn(),
      getPreferredSystemLanguages: mocks.getPreferredSystemLanguages,
      getLocale: mocks.getLocale,
    },
    BrowserWindow: {
      fromWebContents: mocks.browserWindowFromWebContents,
      getAllWindows: mocks.browserWindowGetAllWindows,
    },
    dialog: { showMessageBox: mocks.showMessageBox },
    ipcMain: { handle: mocks.ipcHandle },
    shell: { openExternal: mocks.openExternal },
    screen: {
      on: mocks.onDisplayEvent,
      getPrimaryDisplay: mocks.getPrimaryDisplay,
      getDisplayMatching: mocks.getDisplayMatching,
      getAllDisplays: mocks.getAllDisplays,
    },
  };
});

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
  patchSessionMetaInDb: mocks.patchSessionMetaInDb,
}));

vi.mock('../../localDb/restoredAsyncQuestions.js', () => ({
  verifyRestoredAsyncQuestions: mocks.verifyRestoredAsyncQuestions,
}));

vi.mock('../../localDb/sessionInboxFacts.js', () => ({
  readSessionInboxFacts: mocks.readSessionInboxFacts,
  readSessionInboxFactsBatch: async (ids: readonly string[]) => new Map(
    (await Promise.all(ids.map(async (id) => [id, await mocks.readSessionInboxFacts(id)] as const)))
      .flatMap(([id, facts]) => (facts ? [[id, facts] as const] : [])),
  ),
}));

vi.mock('../../localDb/sessionFlagRegistry', () => ({
  isSessionNotificationsMutedSync: mocks.isSessionNotificationsMutedSync,
  isSessionHiddenSync: mocks.isSessionHiddenSync,
  isPersistedOrcaWorkerSessionSync: () => false,
}));

vi.mock('../../device-link/index.js', () => ({ remoteInvoke: mocks.remoteInvoke }));
vi.mock('../archiveConfirmation.js', () => ({ confirmIslandArchive: mocks.confirmIslandArchive }));
vi.mock('../../im/binding.js', () => ({ bindingStore: { findByTarget: mocks.attached } }));

vi.mock('../companionIdentity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../companionIdentity.js')>()),
  readAgentIslandCompanion: mocks.readAgentIslandCompanion,
  companionAvatarThumbnail: mocks.companionAvatarThumbnail,
}));

vi.mock('../layoutPreferenceStore.js', () => ({
  readAgentIslandDetachedLayoutPreferences: mocks.readDetachedLayoutPreferences,
  readAgentIslandLayoutPreferences: mocks.readLayoutPreferences,
  writeAgentIslandLayoutPreference: mocks.writeLayoutPreference,
  writeAgentIslandLayoutPreferences: mocks.writeLayoutPreferences,
}));

vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerStamp: { dataOwnerId: 'test-owner', ownerGeneration: 1 } }),
  isDataOwnerBroadcastScopeCurrent: () => true,
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: mocks.tapWindowBroadcast,
}));

import { resetEpermGuidanceForTest } from '../../file-access/permissions.js';

vi.mock('../service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../service.js')>();
  return {
    ...actual,
    AgentIslandService: class extends actual.AgentIslandService {
      constructor(deps: ConstructorParameters<typeof actual.AgentIslandService>[0]) {
        super(deps);
        mocks.services.add(this);
      }
    },
  };
});

afterEach(async () => {
  await Promise.resolve();
  for (const service of mocks.services) service.resetRuntimeState();
  mocks.services.clear();
});

beforeEach(async () => {
  clearOrcaManualInterruptTestingState();
  mocks.attached.mockReset().mockReturnValue(null);
  mocks.confirmIslandArchive.mockReset().mockResolvedValue(true);
  mocks.patchSessionMetaInDb.mockReset();
  mocks.remoteInvoke.mockReset();
  setDeepLinkMainWindow(null);
  takePendingDeepLink();
  mocks.getSessionRowSnapshot.mockReset();
  mocks.getSessionRowSnapshot.mockResolvedValue(null);
  mocks.readSessionInboxFacts.mockReset();
  mocks.readSessionInboxFacts.mockResolvedValue(null);
  mocks.verifyRestoredAsyncQuestions.mockReset();
  mocks.verifyRestoredAsyncQuestions.mockImplementation(async (sessionId, cards) =>
    (await mocks.readSessionInboxFacts(sessionId))?.status === 'active' ? cards : []);
  mocks.readAgentIslandCompanion.mockReset();
  mocks.readAgentIslandCompanion.mockResolvedValue(null);
  mocks.companionAvatarThumbnail.mockReset();
  mocks.companionAvatarThumbnail.mockResolvedValue(undefined);
  mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay);
  mocks.getPrimaryDisplay.mockReset();
  mocks.getDisplayMatching.mockReset();
  mocks.getAllDisplays.mockReset();
  mocks.onDisplayEvent.mockClear();
  mocks.getPreferredSystemLanguages.mockReset();
  mocks.getLocale.mockReset();
  mocks.ipcHandle.mockReset();
  mocks.assertTrustedAppRendererEvent.mockReset();
  mocks.browserWindowFromWebContents.mockReset();
  mocks.browserWindowFromWebContents.mockReturnValue(null);
  mocks.browserWindowGetAllWindows.mockReset();
  mocks.browserWindowGetAllWindows.mockReturnValue([]);
  mocks.getPrimaryDisplay.mockImplementation(() => mocks.primaryDisplay);
  mocks.getDisplayMatching.mockImplementation(() => mocks.primaryDisplay);
  mocks.getAllDisplays.mockImplementation(() => mocks.displays);
  mocks.getPreferredSystemLanguages.mockReturnValue(['en']);
  mocks.getLocale.mockReturnValue('en');
  AGENT_ISLAND_DISPLAY_CONFIG.renderMode = 'all-displays';
  AGENT_ISLAND_DISPLAY_CONFIG.selectionMode = 'native-preferred-then-xdmaker-window';
  AGENT_ISLAND_DISPLAY_CONFIG.preferHardwareNotchFallback = true;
  AGENT_ISLAND_DISPLAY_CONFIG.preferInternalDisplayFallback = true;
  AGENT_ISLAND_DISPLAY_CONFIG.notifyOrcaWorkerSessions = false;
  mocks.readLayoutPreferences.mockReset();
  mocks.readLayoutPreferences.mockReturnValue(new Map());
  mocks.readDetachedLayoutPreferences.mockReset();
  mocks.readDetachedLayoutPreferences.mockReturnValue([]);
  mocks.writeLayoutPreference.mockReset();
  mocks.writeLayoutPreferences.mockReset();
  mocks.tapWindowBroadcast.mockReset();
  mocks.showMessageBox.mockReset();
  mocks.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false });
  mocks.openExternal.mockReset();
  mocks.openExternal.mockResolvedValue(undefined);
  mocks.opendir.mockReset();
  mocks.opendir.mockRejectedValue(tccDeniedError());
  resetEpermGuidanceForTest();
  const { initAppBadgeService, clearAllSessionAttention } = await import('../../appBadgeService.js');
  initAppBadgeService({ getWindow: () => null });
  clearAllSessionAttention();
  mocks.ipcHandle.mockClear();
});

type NativePublishCall = [
  AgentIslandDisplayState,
  AgentIslandNativeFrame | AgentIslandNativeFrame[],
  ...unknown[],
];

function latestNativeFrames(publish: {
  mock: { calls: NativePublishCall[] };
}): AgentIslandNativeFrame[] {
  const frameOrFrames = publish.mock.calls.at(-1)?.[1];
  if (!frameOrFrames) return [];
  return Array.isArray(frameOrFrames) ? frameOrFrames : [frameOrFrames];
}

function latestNativeFrame(publish: {
  mock: { calls: NativePublishCall[] };
}): AgentIslandNativeFrame | undefined {
  return latestNativeFrames(publish)[0];
}

function latestNativeStatesByDisplayId(publish: {
  mock: { calls: NativePublishCall[] };
}): Record<string, AgentIslandDisplayState> | undefined {
  const raw = publish.mock.calls.at(-1)?.[2];
  return raw && typeof raw === 'object'
    ? raw as Record<string, AgentIslandDisplayState>
    : undefined;
}

function terminalErrorEvent(message: string, reason?: string): AgentEvent {
  return {
    type: 'error',
    source: 'claude-code',
    data: { message, isTerminal: true, ...(reason ? { reason } : {}) },
  };
}

function recoverableErrorEvent(message: string): AgentEvent {
  return {
    type: 'error',
    source: 'codex',
    data: { message, isTerminal: false, willRetry: true },
  };
}

function authenticationErrorEvent(message = 'authentication failed'): AgentEvent {
  return {
    type: 'error',
    source: 'claude-code',
    data: { message, sdkError: 'authentication_failed', isTerminal: true },
  };
}

function doneEvent(): AgentEvent {
  return {
    type: 'done',
    source: 'codex',
    data: { result: 'done' },
  };
}

function cancelledDoneEvent(turnId?: string): AgentEvent {
  return {
    type: 'done',
    source: 'codex',
    data: {
      type: 'codex/event/task_complete',
      cancelled: true,
      ...(turnId ? { raw: { id: turnId } } : {}),
    },
  };
}

function textEvent(text: string, isFinal = false): AgentEvent {
  return {
    type: 'text',
    source: 'codex',
    data: { text, isFinal },
  };
}

function customSound(name: string): AgentIslandSoundChoice {
  return { type: 'custom', path: `/tmp/${name}`, name };
}

function registeredIpcHandler(channel: string): (...args: unknown[]) => unknown {
  const call = mocks.ipcHandle.mock.calls.find(([registeredChannel]) => registeredChannel === channel);
  expect(call).toBeDefined();
  return call?.[1] as (...args: unknown[]) => unknown;
}

function syncEnabledForTest(service: { setEnabled(enabled: boolean): void }, publish: { mockClear(): void }): void {
  service.setEnabled(true);
  publish.mockClear();
}

describe('Agent Island window geometry', () => {
  it('simulates a notch at the display top center', () => {
    const display = {
      bounds: { x: 100, y: -900, width: 1728, height: 1117 },
    };

    expect(computeAgentIslandWindowBounds(display)).toEqual({
      x: 724,
      y: -900,
      width: 480,
      height: 580,
    });
  });

  it('keeps the Vibe Island horizontal inset rule on narrow displays', () => {
    const display = {
      bounds: { x: 0, y: 0, width: 500, height: 900 },
    };

    expect(computeAgentIslandWindowBounds(display)).toEqual({
      x: 36,
      y: 0,
      width: 428,
      height: 580,
    });
  });

  it('uses Vibe Island expanded carrier insets for the open panel', () => {
    const display = {
      bounds: { x: 100, y: -900, width: 1728, height: 1117 },
    };

    expect(computeAgentIslandWindowBounds(display, true)).toEqual({
      x: 664,
      y: -900,
      width: 600,
      height: 640,
    });
  });

  it('uses measured content height for the carrier frame when available', () => {
    const display = {
      bounds: { x: 100, y: -900, width: 1728, height: 1117 },
    };

    expect(computeAgentIslandWindowBounds(display, { expanded: true, contentHeight: 240 })).toEqual({
      x: 664,
      y: -900,
      width: 600,
      height: 320,
    });
  });

  it('clamps dragged horizontal position so the expanded island still fits', () => {
    const display = {
      bounds: { x: 100, y: -900, width: 1728, height: 1117 },
    };

    expect(computeAgentIslandWindowBounds(display, { expanded: false, centerXRatio: 1 })).toEqual({
      x: 1288,
      y: -900,
      width: 480,
      height: 580,
    });

    expect(computeAgentIslandWindowBounds(display, { expanded: true, centerXRatio: 1 })).toEqual({
      x: 1228,
      y: -900,
      width: 600,
      height: 640,
    });
  });

  it('uses the resized content width for compact and expanded carrier frames', () => {
    const display = {
      bounds: { x: 0, y: 0, width: 1200, height: 900 },
    };

    expect(computeAgentIslandWindowBounds(display, {
      expanded: false,
      centerXRatio: 0.25,
      contentWidth: 420,
    })).toEqual({
      x: 70,
      y: 0,
      width: 460,
      height: 580,
    });

    expect(computeAgentIslandWindowBounds(display, {
      expanded: true,
      centerXRatio: 0.25,
      contentWidth: 420,
      contentHeight: 240,
    })).toEqual({
      x: 10,
      y: 0,
      width: 580,
      height: 320,
    });
  });

  it('allows dragged content wider than the default expanded width', () => {
    const display = {
      bounds: { x: 0, y: 0, width: 1200, height: 900 },
    };

    expect(computeAgentIslandWindowBounds(display, {
      expanded: false,
      centerXRatio: 0.5,
      contentWidth: 900,
    })).toEqual({
      x: 130,
      y: 0,
      width: 940,
      height: 580,
    });

    expect(computeAgentIslandWindowBounds(display, {
      expanded: true,
      centerXRatio: 0.5,
      contentWidth: 1200,
      contentHeight: 240,
    })).toEqual({
      x: 60,
      y: 0,
      width: 1080,
      height: 320,
    });
  });

  it('allows compact resize narrower than the expanded panel minimum', () => {
    const display = {
      bounds: { x: 0, y: 0, width: 1200, height: 900 },
    };

    expect(computeAgentIslandWindowBounds(display, {
      expanded: false,
      centerXRatio: 0.5,
      contentWidth: 250,
    })).toEqual({
      x: 455,
      y: 0,
      width: 290,
      height: 580,
    });

    expect(computeAgentIslandWindowBounds(display, {
      expanded: true,
      centerXRatio: 0.5,
      contentWidth: 250,
      contentHeight: 240,
    })).toEqual({
      x: 340,
      y: 0,
      width: 520,
      height: 320,
    });
  });
});

describe('Agent Island expanded content height', () => {
  it('reserves a row slot for the idle expanded new conversation action', () => {
    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'collapsed',
      hasSession: false,
      totalCount: 0,
      measuredContentHeight: 0,
    })).toBe(154);
  });

  it('keeps the single-session expanded height but grows for independent task rows', () => {
    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'completionCard',
      hasSession: true,
      totalCount: 1,
      measuredContentHeight: 0,
    })).toBe(190);

    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'sessionList',
      hasSession: true,
      totalCount: 3,
      measuredContentHeight: 0,
    })).toBe(330);

    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'sessionList',
      hasSession: true,
      totalCount: 6,
      measuredContentHeight: 0,
    })).toBe(510);
  });

  it('keeps automatic cards single-height even when multiple sessions exist', () => {
    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'completionCard',
      hasSession: true,
      totalCount: 3,
      measuredContentHeight: 0,
    })).toBe(190);

    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'interactionCard',
      hasSession: true,
      totalCount: 3,
      measuredContentHeight: 0,
    })).toBe(190);
  });

  it('uses measured expanded content height for all expanded surfaces', () => {
    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'completionCard',
      hasSession: true,
      totalCount: 1,
      measuredContentHeight: 126,
    })).toBe(134);

    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'sessionList',
      hasSession: true,
      totalCount: 3,
      measuredContentHeight: 198,
    })).toBe(206);

    expect(computeAgentIslandContentHeight({
      mode: 'expanded',
      displaySurface: 'interactionCard',
      hasSession: true,
      totalCount: 1,
      measuredContentHeight: 80,
    })).toBe(118);
  });
});

describe('AgentIslandService native publishing', () => {
  it.each(['continue', 'auto-resume'] as const)('keeps a recovered Worker observable and quiet after %s', async (source) => {
    const { AgentIslandService } = await import('../service.js');
    const meta = { sessionId: 'worker', agentKind: 'codex' };
    markKnownOrcaWorkerSession(meta.sessionId);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    const persistedRead = vi.fn(async () => ({
      status: 'active', title: 'worker', startedAt: 10, endedAt: 20, clearedAt: null,
    }));
    const readActivity = createSessionActivityReader({
      getLiveSnapshot: id => service.getSessionActivitySnapshot(id),
      getPersistedFacts: persistedRead,
      getLatestTerminal: async () => ({ status: 'error', createdAt: 20 }),
    });
    service.handleAgentEvent(meta, terminalErrorEvent('interrupted'));
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.phase).toBe('error');

    if (source === 'continue') {
      service.handleUserPrompt(meta, 'continue', { clientId: 'continue' });
      service.handleUserPromptDispatching(meta.sessionId);
      service.commitUserPrompt(meta.sessionId, 'continue');
      service.handleAgentEvent(meta, { type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' } });
    } else {
      service.handleAgentEvent(meta, { type: 'tool_use', source: 'codex', data: { toolUseId: 'new-tool', toolName: 'exec', input: {} } });
      service.handleAgentEvent(meta, { type: 'tool_result', source: 'codex', data: { toolUseIds: ['new-tool'], summary: 'done' } });
    }
    service.handleAgentEvent(meta, textEvent(`output after ${source}`, true));
    expect(await readActivity(meta.sessionId)).toMatchObject({ phase: 'running', currentTurnActive: true });
    expect(service.getTaskOverview()).toEqual([]);
    service.handleAgentEvent(meta, doneEvent());
    expect(await readActivity(meta.sessionId)).toMatchObject({ phase: 'completed', currentTurnActive: false, attention: false });
    expect(persistedRead).not.toHaveBeenCalled();
    expect(service.getTaskOverview()).toEqual([]);
    const terminal = { sessionId: meta.sessionId, phase: 'completed', compactDetail: '', attention: false };
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(SESSION_ACTIVITY_CHANNEL, terminal);
    const replay = vi.fn();
    service.replaySessionActivity(replay);
    expect(replay).toHaveBeenCalledExactlyOnceWith(terminal);
  });

  it.each([false, true])('clears remote Worker activity on archive with leaked attention = %s', async leaked => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    const sessionId = 'archived-worker';
    if (leaked) {
      const meta = { sessionId };
      service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true } });
      service.handleAgentEvent(meta, doneEvent());
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(SESSION_ACTIVITY_CHANNEL, expect.objectContaining({
        sessionId, phase: 'completed', attention: true,
      }));
    }
    markKnownOrcaWorkerSession(sessionId);
    service.handleSessionStatusChanged(sessionId, 'archived');
    expect(mocks.tapWindowBroadcast).toHaveBeenLastCalledWith(SESSION_ACTIVITY_CHANNEL, {
      sessionId, phase: 'completed', compactDetail: '', attention: false,
    });
  });

  it('does not report a rejected Worker preview as a running turn', async () => {
    const { AgentIslandService } = await import('../service.js');
    const meta = { sessionId: 'worker', agentKind: 'codex' };
    markKnownOrcaWorkerSession(meta.sessionId);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    service.handleAgentEvent(meta, terminalErrorEvent('not accepted'));
    service.handleUserPrompt(meta, 'try again', { clientId: 'rejected' });
    service.rollbackUserPrompt(meta.sessionId, 'rejected');
    expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({ phase: 'error', currentTurnActive: false });
    expect(service.getTaskOverview()).toEqual([]);
  });

  it('hides an existing entry when marked as a Worker without discarding its activity', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    service.handleAgentEvent({ sessionId: 'worker' }, { type: 'status', data: { isRunning: true, status: 'Running' } });
    expect(service.getTaskOverview()).toHaveLength(1);
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 1 });
    markKnownOrcaWorkerSession('worker');
    service.handleNotificationMuteChanged();
    expect(service.getTaskOverview()).toEqual([]);
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 0, selected: null });
    expect(service.getSessionActivitySnapshot('worker')?.phase).toBe('running');
    service.handleSessionStopped('worker');
    service.handleAgentEvent({ sessionId: 'worker' }, doneEvent());
    expect(service.getSessionActivitySnapshot('worker')?.phase).not.toBe('completed');
    service.resetRuntimeState();
    expect(service.getSessionActivitySnapshots()).toEqual([]);
  });

  it.each([false, true])('suspends once per hide when the Mac host clears pointer zones synchronously (expanded: %s)', async expanded => {
    const { AgentIslandService } = await import('../service.js');
    const { setAwayCoverActive } = await import('../../remote-desktop/privacyScreenPresence.js');
    const { startAgentIslandQuota } = await import('../quota.js');
    const { AGENT_ISLAND_EXPANDED_MIN_DWELL_MS, AGENT_ISLAND_HOVER_EXPAND_DELAY_MS } = await import('../state.js');
    const service = new AgentIslandService({ getMainWindow: () => null });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = service['nativeHost'];
    if (!(host instanceof MacAgentIslandNativeHost)) throw new Error('Expected the Mac host');
    const publish = vi.spyOn(host, 'publish').mockReturnValue(true);
    const suspendHost = host.suspend.bind(host);
    const suspend = vi.spyOn(host, 'suspend');
    suspend.mockImplementation(() => {
      if (suspend.mock.calls.length > 2) return;
      vi.setSystemTime(Date.now() + 1);
      suspendHost();
    });
    const owner = {};
    vi.useFakeTimers();
    try {
      service.setEnabled(true);
      type Overview = Parameters<typeof startAgentIslandQuota>[1];
      const overview: Pick<Overview, 'subscribe' | 'acquire' | 'latest'> = {
        subscribe: () => () => {},
        acquire: () => () => {},
        latest: () => null,
      };
      const disposeQuota = startAgentIslandQuota(service, overview as Overview);
      service.setQuota([{ id: 'a', logoSvg: '<svg/>', text: '50%', level: 'normal', stale: false,
        accessibilityLabel: 'a', lowest: true, width: 35, textWidth: 22 }]);
      if (expanded) {
        service['handleNativePointerZones']({ menuBar: true, panel: false, displayId: 1 });
        vi.advanceTimersByTime(AGENT_ISLAND_HOVER_EXPAND_DELAY_MS + 60);
        expect(publish.mock.calls.at(-1)?.[0].mode).toBe('expanded');
      }
      publish.mockClear();
      setAwayCoverActive(owner, true);
      disposeQuota();
      expect(suspend).toHaveBeenCalledOnce();
      service.refreshCoverVisibility();
      service.handleUserPrompt({ sessionId: 'covered' }, 'run tests');
      vi.advanceTimersByTime(AGENT_ISLAND_EXPANDED_MIN_DWELL_MS + 50);
      expect(suspend).toHaveBeenCalledOnce();
      expect(publish).not.toHaveBeenCalled();
      setAwayCoverActive(owner, false);
      service.refreshCoverVisibility();
      expect(publish).toHaveBeenCalledOnce();
      const [restored] = publish.mock.calls[0];
      expect(restored.quota).toBeUndefined();
      expect(restored.sessions.map(session => session.sessionId)).toContain('covered');
      expect(restored.mode).toBe('compact');
      service.setEnabled(false);
      service.refreshCoverVisibility();
      expect(suspend).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      setAwayCoverActive(owner, false);
      suspend.mockRestore();
      vi.useRealTimers();
      service.resetRuntimeState();
    }
  });

  it('retries a failed hide on the next refresh without losing the original error', async () => {
    const { AgentIslandService } = await import('../service.js');
    const suspend = vi.fn().mockImplementationOnce(() => { throw new Error('suspend failed'); });
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish: () => true, suspend } });
    service.setEnabled(true);
    expect(() => service.setEnabled(false)).toThrow('suspend failed');
    service.refreshCoverVisibility();
    service.refreshCoverVisibility();
    expect(suspend).toHaveBeenCalledTimes(2);
  });

  it.each(['completed', 'error'] as const)('keeps a forgotten %s Worker out of notifications after a late close', async phase => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const playSound = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 'archived-worker', agentKind: 'codex' };
    markKnownOrcaWorkerSession(meta.sessionId);
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true, status: 'Running' } });
    service.handleAgentEvent(meta, phase === 'error' ? terminalErrorEvent('interrupted') : doneEvent());
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.phase).toBe(phase);
    service.handleSessionClosed(meta.sessionId, { reason: 'process-closed' });
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.phase).toBe(phase);
    expect(service.getTaskOverview()).toEqual([]);

    service.handleSessionClosed(meta.sessionId, { reason: 'discarded' });
    forgetKnownOrcaWorkerSession(meta.sessionId);
    service.handleSessionClosed(meta.sessionId, { reason: 'process-closed' });
    service.handleNotificationMuteChanged();
    expect(service.getSessionActivitySnapshot(meta.sessionId)).toBeNull();
    expect(service.getTaskOverview()).toEqual([]);
    expect(playSound).not.toHaveBeenCalled();
    const terminal = { sessionId: meta.sessionId, phase: 'completed', compactDetail: '', attention: false };
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(SESSION_ACTIVITY_CHANNEL, terminal);
    const replay = vi.fn();
    service.replaySessionActivity(replay);
    expect(replay).toHaveBeenCalledExactlyOnceWith(terminal);
    service.resetRuntimeState();
  });
  beforeEach(async () => {
    await import('../service.js');
  }, 60_000);

  it('opens the exact group/thread message without reading it, and falls back when native publishing fails', async () => {
    const { AgentIslandService } = await import('../service.js');
    setDeepLinkMainWindow(null);
    takePendingDeepLink();
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const playSound = vi.fn();
    const nativeHost = { failed: false, available: false, publish, playSound, suspend: () => undefined };
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost });
    syncEnabledForTest(service, publish);
    const input = { groupId: 'group', name: 'Product', messageId: 'message', threadRootId: 'topic',
      mentioned: true, preview: 'Chris: hello', lastMessageAt: 1, members: [] };
    service.setGroupChat(input.groupId, input);
    expect(publish.mock.calls.at(-1)![0].mode).toBe('compact');
    expect(service.notifyGroupChat(input.groupId)).toBe(false);
    expect(publish.mock.calls.at(-1)![0].mode).toBe('compact');
    nativeHost.available = true;
    expect(service.notifyGroupChat(input.groupId)).toBe(true);
    expect(publish.mock.calls.at(-1)![0].displayPolicy).toBe('transient');
    expect(playSound).not.toHaveBeenCalled();
    expect(service.getSessionActivitySnapshot('chat-group:group')).toBeNull();
    (service as unknown as { focusSession(id: string): void }).focusSession('chat-group:group');
    expect(takePendingDeepLink()).toEqual({ type: 'chat-message', groupId: 'group', messageId: 'message', threadRootId: 'topic' });
    expect(publish.mock.calls.at(-1)![0].pillSnapshot.attentionCount).toBe(1);
    expect(await service.handleCompletionAction('chat-group:group', 'mark-read', 'forged')).toBe(false);
    nativeHost.failed = true;
    expect(service.notifyGroupChat(input.groupId)).toBe(false);
    nativeHost.failed = false;
    publish.mockReturnValue(false);
    expect(service.notifyGroupChat(input.groupId)).toBe(false);
    service.setGroupChat(input.groupId, null);
    expect(publish.mock.calls.at(-1)![0].pillSnapshot.attentionCount).toBe(0);
    service.resetRuntimeState();
  });

  it('defers to native notifications when disabled or headless and keeps late avatar reads out of cleared cards', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    let avatar!: (value: string) => void;
    mocks.companionAvatarThumbnail.mockReturnValueOnce(new Promise(resolve => { avatar = resolve; }));
    const input = { groupId: 'group', name: 'Product', messageId: 'message', mentioned: false,
      preview: 'hello', lastMessageAt: 1, members: [{ name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'blue' }] };
    service.setGroupChat('group', input);
    service.setEnabled(false);
    expect(service.notifyGroupChat('group')).toBe(false);
    service.setGroupChat('group', null);
    avatar('late-avatar');
    await Promise.resolve();
    service.setEnabled(true);
    expect(publish.mock.calls.at(-1)![0].pillSnapshot.attentionCount).toBe(0);
    service.resetRuntimeState();
    const headless = new AgentIslandService({ getMainWindow: () => null, nativeHost: { headless: true, failed: false, publish } });
    headless.setGroupChat('group', { ...input, members: [] });
    headless.setEnabled(true);
    expect(headless.notifyGroupChat('group')).toBe(false);
    headless.resetRuntimeState();
  });

  it('account switch: reset drops the previous account quota and tells enabled subscribers, so the overview is released', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    const item = { id: 'a', logoSvg: '<svg/>', text: '50%', level: 'normal' as const, stale: false,
      accessibilityLabel: 'a', lowest: true, width: 35, textWidth: 22 };
    service.setQuota([item]);
    expect(publish.mock.calls.at(-1)![0].quota).toEqual([item]);
    const enabledChanges: boolean[] = [];
    service.subscribeEnabled(enabled => enabledChanges.push(enabled));
    service.resetRuntimeState();
    expect(enabledChanges).toEqual([false]);
    service.setEnabled(true);
    expect(publish.mock.calls.at(-1)![0].quota).toBeUndefined();
    service.resetRuntimeState();
  });

  it('keeps group avatar requests pending for the in-chat preview after queued approvals', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    const resolver = vi.fn(() => true);
    service.setPermissionResolver(resolver);
    const meta = { sessionId: 'lane' };
    handleInteractionRequestForTest(service, meta, {
      kind: 'permission', requestId: 'first', toolName: 'Bash', input: { command: 'pwd' },
    });
    handleInteractionRequestForTest(service, meta, {
      kind: 'permission', requestId: 'avatar', toolName: 'cindy.group.avatar',
      description: 'Change group picture · Product', input: { preview: 'data:image/jpeg;base64,YQ==' },
    });
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.permissionAction?.requestId).toBe('first');
    service.handleInteractionDismissed('lane', 'first');
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction', interactionKind: 'permission', attention: true,
      detail: 'Change group picture · Product', permissionAction: null,
    });
    service.handlePermissionAction({ requestId: 'avatar', action: 'allow' });
    service.handlePermissionAction({ requestId: 'avatar', action: 'allowForSession' });
    expect(resolver).not.toHaveBeenCalled();
    expect(service.handleInteractionDismissedByRequestId('avatar')).toBe(true);
    service.resetRuntimeState();
  });

  it('keeps group lane approvals but lets chat unread own the successful reply reminder', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const playSound = vi.fn();
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Chris', userSendAt: null,
      workingDir: '/home', workspaceKind: null, source: 'bot' });
    mocks.readAgentIslandCompanion.mockResolvedValue({ botId: 'bot', groupId: 'group',
      companion: { name: 'Chris', groupName: 'Product', hue: 'blue', glyph: 'C', glyphIsInitial: true } });
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish, playSound } });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 'lane' }, 'please help');
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.companion?.groupName).toBe('Product'));
    handleInteractionRequestForTest(service, { sessionId: 'lane' }, { kind: 'ask_user_question', requestId: 'q', questions: [] });
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({ phase: 'needs-interaction', attention: true });
    service.handleInteractionDismissed('lane', 'q');
    expect(retireAnsweredMobileNotifications).toHaveBeenCalledWith('lane', 'q');
    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'lane' }, { type: 'done', source: 'codex', data: { result: 'done' } });
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
    expect(playSound).not.toHaveBeenCalled();
    service.setGroupChat('group', { groupId: 'group', name: 'Product', messageId: 'reply', mentioned: false,
      preview: 'Chris: done', lastMessageAt: Date.now(), members: [] });
    expect(publish.mock.calls.at(-1)?.[0].pillSnapshot.attentionCount).toBe(1);
    service.resetRuntimeState();
  });

  it('silences a fast group reply before companion identity finishes loading', async () => {
    const { AgentIslandService } = await import('../service.js');
    let finishIdentity!: (identity: AgentIslandCompanionIdentity | null) => void;
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Chris', userSendAt: null,
      workingDir: '/home', workspaceKind: null, source: 'bot' });
    mocks.readAgentIslandCompanion.mockReturnValueOnce(new Promise(resolve => { finishIdentity = resolve; }));
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const playSound = vi.fn();
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish, playSound } });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 'fast-lane' }, 'please help');
    await vi.waitFor(() => expect(finishIdentity).toBeTypeOf('function'));
    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'fast-lane' }, { type: 'done', source: 'codex',
      agentMeta: { botGroupLane: true }, data: { result: 'done' } });
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
    expect(service.getSessionActivitySnapshot('fast-lane')).toBeNull();
    expect(playSound).not.toHaveBeenCalled();
    finishIdentity({ botId: 'bot', groupId: 'group', companion: { name: 'Chris', groupName: 'Product', hue: 'blue', glyph: 'C', glyphIsInitial: true } });
    await vi.waitFor(() => expect((service as unknown as {
      metadataCache: Map<string, { companion?: AgentIslandCompanionIdentity | null }>;
    }).metadataCache.get('fast-lane')?.companion?.groupId).toBe('group'));
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
    expect(playSound).not.toHaveBeenCalled();
    service.resetRuntimeState();
  });

  it('restores companion chats from the owner snapshot and reads offline chats locally', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const send = vi.fn();
    const mainWindow = { webContents: { send }, isDestroyed: () => false } as unknown as BrowserWindow;
    const service = new AgentIslandService({ getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish, suspend: () => undefined } });
    syncEnabledForTest(service, publish);
    service.registerDeviceSessionIpc();
    const sync = registeredIpcHandler(AGENT_ISLAND_SET_COMPANION_CHATS_CHANNEL);
    const chat = { sessionId: 'offline-chat', botId: 'remote-bot', deviceId: 'offline-home',
      companion: { name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'blue' }, visible: true, unread: true,
      lastMessageAt: 1, preview: 'Unread reply' };
    const snapshot = { dataOwnerId: 'test-owner', ownerGeneration: 1, chats: [chat] };
    sync({ sender: mainWindow.webContents }, { ...snapshot, ownerGeneration: 0 });
    expect(publish).not.toHaveBeenCalled();
    sync({ sender: {} }, snapshot);
    expect(publish).not.toHaveBeenCalled();
    sync({ sender: mainWindow.webContents }, snapshot);
    const display = publish.mock.calls.at(-1)![0];
    expect(display.pillSnapshot.attentionCount).toBe(1);
    expect(service.getSessionActivitySnapshot(chat.sessionId)).toBeNull();
    const token = display.sessions[0].completionToken!;
    await Promise.resolve();
    mocks.companionAvatarThumbnail.mockResolvedValueOnce('restored-avatar');
    sync({ sender: mainWindow.webContents }, snapshot);
    await Promise.resolve();
    expect(publish.mock.calls.at(-1)![0].sessions[0].companion?.imageJpeg).toBe('restored-avatar');
    expect(publish.mock.calls.at(-1)![0].sessions[0].completionToken).toBe(token);
    expect(await service.handleCompletionAction(chat.sessionId, 'archive', token)).toBe(false);
    expect(await service.handleCompletionAction(chat.sessionId, 'mark-read', token)).toBe(true);
    expect(send).toHaveBeenCalledWith(AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL,
      { ...chat, readThroughAt: chat.lastMessageAt }, { dataOwnerId: 'test-owner', ownerGeneration: 1 });
    expect(mocks.remoteInvoke).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)![0].pillSnapshot.attentionCount).toBe(0);
    sync({ sender: mainWindow.webContents }, { ...snapshot, chats: [{ ...chat, lastMessageAt: 2 }] });
    expect(await service.handleCompletionAction(chat.sessionId, 'mark-read', token)).toBe(false);
    expect(publish.mock.calls.at(-1)![0].pillSnapshot.attentionCount).toBe(1);
    service.resetRuntimeState();
    service.setEnabled(true);
    expect(publish.mock.calls.at(-1)![0].pillSnapshot.attentionCount).toBe(0);
  });

  it.each([false, true])('keeps fresh completion sounds before chat unread=%s and clears explicit reads', async (unread) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const playSound = vi.fn(() => true);
    const mainWindow = { webContents: { send: vi.fn() }, isDestroyed: () => false } as unknown as BrowserWindow;
    const service = new AgentIslandService({ getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish, playSound, suspend: () => undefined } });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({ volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume, enabled: true, sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
      complete: customSound('complete.wav') } });
    const input = { sessionId: 'local-chat', botId: 'local-bot', deviceId: null,
      companion: { name: 'Cindy', avatar: '', avatarColor: 'blue' }, visible: true, unread: false,
      lastMessageAt: 1, preview: '' };
    service.setCompanionChats([input]);
    service.handleUserPrompt({ sessionId: input.sessionId }, 'hello');
    playSound.mockClear();
    service.handleAgentEvent({ sessionId: input.sessionId }, doneEvent());
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    if (!unread) {
      service.setCompanionChats([input]);
      expect(playSound).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls.at(-1)![0].sessions).toEqual([]);
      service.resetRuntimeState();
      return;
    }
    const runtimeToken = (service.getSessionActivitySnapshot(input.sessionId) as AgentIslandSessionActivity).completionToken!;
    service.setCompanionChats([{ ...input, unread: true, lastMessageAt: Date.now(), preview: 'Reply' }]);
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(await service.handleCompletionAction(input.sessionId, 'mark-read', runtimeToken)).toBe(false);
    const token = publish.mock.calls.at(-1)![0].sessions[0].completionToken!;
    expect(await service.handleCompletionAction(input.sessionId, 'mark-read', token)).toBe(true);
    expect(service.getSessionActivitySnapshot(input.sessionId)?.attention ?? false).toBe(false);
    expect(publish.mock.calls.at(-1)![0].pillSnapshot.attentionCount).toBe(0);
    service.resetRuntimeState();
  });

  it.each([true, false])('publishes shared attention counts with island enabled=%s', async (enabled) => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({ getMainWindow: () => null,
      nativeHost: { failed: false, publish: () => true, suspend: () => undefined } });
    service.setEnabled(enabled);
    const counts = vi.fn();
    const unsubscribe = service.subscribeAttentionCount(counts);
    const chat = { sessionId: 'unread-chat', botId: 'bot', deviceId: 'offline-home',
      companion: { name: 'Cindy', avatar: '', avatarColor: 'blue' }, visible: true, unread: true,
      lastMessageAt: 1, preview: 'Unread reply' };
    service.handleUserPrompt({ sessionId: 'running-task' }, 'work');
    expect(service.getAttentionCount()).toBe(0);
    service.setCompanionChats([chat]);
    expect(service.getAttentionCount()).toBe(1);
    expect(counts.mock.calls).toEqual([[1]]);
    service.setCompanionChats([chat]);
    expect(counts).toHaveBeenCalledTimes(1);
    service.setCompanionChats([{ ...chat, unread: false }]);
    expect(counts.mock.calls).toEqual([[1], [0]]);
    service.setCompanionChats([chat]);
    service.resetRuntimeState();
    expect(service.getAttentionCount()).toBe(0);
    expect(counts.mock.calls).toEqual([[1], [0], [1], [0]]);
    unsubscribe();
    service.setEnabled(enabled);
    service.setCompanionChats([chat]);
    expect(counts).toHaveBeenCalledTimes(4);
    service.resetRuntimeState();
  });

  it('reads or archives completed tasks without focusing, and retains failed archives', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    const meta = { sessionId: 'swipe-task', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'run');
    await service.handleCompletionAction(meta.sessionId, 'archive', 'missing');
    expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();
    service.handleAgentEvent(meta, doneEvent());
    const token = (service.getSessionActivitySnapshot(meta.sessionId) as AgentIslandSessionActivity).completionToken!;
    mocks.patchSessionMetaInDb.mockRejectedValueOnce(new Error('offline'));
    await service.handleCompletionAction(meta.sessionId, 'archive', token);
    expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({ attention: true });
    expect(mocks.showMessageBox).toHaveBeenCalled();
    mocks.patchSessionMetaInDb.mockResolvedValueOnce({ status: 'archived' });
    await service.handleCompletionAction(meta.sessionId, 'archive', token);
    expect(mocks.patchSessionMetaInDb).toHaveBeenLastCalledWith(meta.sessionId, { status: 'archived' }, {
      routeLockHeld: true, beforeWrite: expect.any(Function),
    });
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.attention ?? false).toBe(false);
    service.handleUserPrompt(meta, 'again');
    service.handleAgentEvent(meta, doneEvent());
    const nextToken = (service.getSessionActivitySnapshot(meta.sessionId) as AgentIslandSessionActivity).completionToken!;
    await service.handleCompletionAction(meta.sessionId, 'mark-read', nextToken);
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.attention ?? false).toBe(false);
    expect(mocks.patchSessionMetaInDb).toHaveBeenCalledTimes(2);
    service.resetRuntimeState();
  });

  it('routes remote swipe actions to their owner and excludes companion archives', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn<(state: AgentIslandDisplayState) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, suspend: () => undefined },
    });
    syncEnabledForTest(service, publish);
    const input = { sessionId: 'remote-swipe', deviceId: 'owner-device', deviceName: 'Mac',
      completionToken: 'owner-completion',
      title: 'Task', workingDir: null, workspaceKind: null, agentKind: 'codex', detail: '' };
    const complete = () => {
      service.setDeviceSessions([{ ...input, phase: 'running' }]);
      service.setDeviceSessions([{ ...input, phase: 'completed' }]);
    };
    complete();
    mocks.remoteInvoke.mockResolvedValueOnce({ ok: false, error: { message: 'offline' } });
    await service.handleCompletionAction(input.sessionId, 'mark-read', input.completionToken);
    expect(publish.mock.calls.at(-1)?.[0].sessions).toContainEqual(expect.objectContaining({ sessionId: input.sessionId, attention: true }));
    mocks.remoteInvoke.mockResolvedValue({ ok: true, result: true });
    await service.handleCompletionAction(input.sessionId, 'mark-read', input.completionToken);
    expect(mocks.remoteInvoke).toHaveBeenLastCalledWith('owner-device', 'agent-island:completion-action', ['remote-swipe', 'mark-read', input.completionToken]);
    expect(publish.mock.calls.at(-1)?.[0].sessions.some(s => s.sessionId === input.sessionId && s.attention)).toBe(false);
    complete();
    await service.handleCompletionAction(input.sessionId, 'archive', input.completionToken);
    expect(mocks.remoteInvoke).toHaveBeenLastCalledWith('owner-device', 'agent-island:completion-action', ['remote-swipe', 'archive', input.completionToken]);
    const count = mocks.remoteInvoke.mock.calls.length;
    service.setDeviceSessions([{ ...input, phase: 'completed', companion: { name: 'Teammate', avatar: '', avatarColor: 'teal' } }]);
    await service.handleCompletionAction(input.sessionId, 'archive', input.completionToken);
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(count);
    expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();
    service.resetRuntimeState();
  });

  it.each(['mark-read', 'archive'] as const)('rejects an untrusted %s sender before side effects and accepts its tunneled equivalent', async action => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({ getMainWindow: () => null });
    service.setEnabled(false);
    service.registerDeviceSessionIpc();
    const meta = { sessionId: 'sender-guard', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'run');
    service.handleAgentEvent(meta, doneEvent());
    const token = (service.getSessionActivitySnapshot(meta.sessionId) as AgentIslandSessionActivity).completionToken!;
    const handler = registeredIpcHandler('agent-island:completion-action');
    const event = { senderFrame: null };
    mocks.assertTrustedAppRendererEvent.mockImplementation(() => { throw new Error('[FORBIDDEN] Untrusted renderer'); });
    try {
      expect(() => handler(event, meta.sessionId, action, token)).toThrow('[FORBIDDEN]');
      expect(mocks.assertTrustedAppRendererEvent).toHaveBeenCalledWith(event);
      expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();
      expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({ attention: true });
      mocks.assertTrustedAppRendererEvent.mockClear();
      expect(await runDeviceLinkInvokeContext({ controllerDeviceId: 'paired', channel: 'agent-island:completion-action' },
        () => handler(null, meta.sessionId, action, token))).toBe(true);
      expect(mocks.assertTrustedAppRendererEvent).not.toHaveBeenCalled();
      expect(mocks.patchSessionMetaInDb).toHaveBeenCalledTimes(action === 'archive' ? 1 : 0);
      expect(service.getSessionActivitySnapshot(meta.sessionId)?.attention ?? false).toBe(false);
    } finally {
      service.resetRuntimeState();
    }
  });

  it.each(['mark-read', 'archive'] as const)('rejects an old %s on the owning device after its route wait', async action => {
    const { AgentIslandService } = await import('../service.js');
    const { setSessionRouteLockImplementation } = await import('../../localDb/sessionRouteLock.js');
    const service = new AgentIslandService({ getMainWindow: () => null });
    service.setEnabled(false);
    service.registerDeviceSessionIpc();
    const meta = { sessionId: 'owner-race', agentKind: 'codex' as const };
    const complete = () => { service.handleUserPrompt(meta, 'run'); service.handleAgentEvent(meta, doneEvent()); };
    complete();
    const token = (service.getSessionActivitySnapshot(meta.sessionId) as AgentIslandSessionActivity).completionToken!;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    setSessionRouteLockImplementation(async (_id, task) => { await blocked; return task(); });
    try {
      const actionPromise = runDeviceLinkInvokeContext({ controllerDeviceId: 'paired', channel: 'agent-island:completion-action' },
        () => registeredIpcHandler('agent-island:completion-action')(null, meta.sessionId, action, token));
      complete();
      release();
      expect(await actionPromise).toBe(false);
      expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();
      expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({ attention: true });
      expect((service.getSessionActivitySnapshot(meta.sessionId) as AgentIslandSessionActivity).completionToken).not.toBe(token);
    } finally {
      setSessionRouteLockImplementation(null);
      service.resetRuntimeState();
    }
  });

  it('keeps a cancelled archive and rechecks its card after confirmation and worktree waits', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({ getMainWindow: () => null });
    service.setEnabled(false);
    const meta = { sessionId: 'archive-wait', agentKind: 'codex' as const };
    const complete = () => { service.handleUserPrompt(meta, 'run'); service.handleAgentEvent(meta, doneEvent()); };
    complete();
    const token = () => (service.getSessionActivitySnapshot(meta.sessionId) as AgentIslandSessionActivity).completionToken!;
    mocks.confirmIslandArchive.mockResolvedValueOnce(false);
    expect(await service.handleCompletionAction(meta.sessionId, 'archive', token())).toBe(false);
    expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();
    mocks.confirmIslandArchive.mockImplementationOnce(async () => { complete(); return true; });
    expect(await service.handleCompletionAction(meta.sessionId, 'archive', token())).toBe(false);
    expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();
    mocks.attached.mockReturnValueOnce({ channel: 'feishu' });
    expect(await service.handleCompletionAction(meta.sessionId, 'archive', token())).toBe(false);
    expect(mocks.patchSessionMetaInDb).not.toHaveBeenCalled();
    mocks.patchSessionMetaInDb.mockImplementationOnce(async (_id, _patch, options) => {
      complete();
      options.beforeWrite();
      throw new Error('unreachable');
    });
    expect(await service.handleCompletionAction(meta.sessionId, 'archive', token())).toBe(false);
    expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({ attention: true });
    service.resetRuntimeState();
  });

  it('keeps compact activity broadcasting alive in headless mode', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });

    service.setEnabled(false);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({
        sessionId: 's1',
        phase: 'running',
        compactDetail: 'run tests',
      }),
    );

    mocks.tapWindowBroadcast.mockClear();
    service.resetRuntimeState();
    service.handleUserPrompt({ sessionId: 's2', agentKind: 'codex' }, 'check logs');

    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({
        sessionId: 's2',
        phase: 'running',
        compactDetail: 'check logs',
      }),
    );
  }, 20_000);

  it('「消息免打扰」只把任务从岛面拿掉，侧栏活动快照照旧保留', async () => {
    const { AgentIslandService } = await import('../service.js');
    const published: AgentIslandDisplayState[] = [];
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: false,
        publish: (display) => {
          published.push(display);
          return true;
        },
        suspend: () => undefined,
      },
    });

    service.setEnabled(true);
    mocks.isSessionNotificationsMutedSync.mockImplementation((id: string) => id === 'muted-task');
    service.handleUserPrompt({ sessionId: 'muted-task', agentKind: 'codex' }, 'run tests');

    expect(service.getLocalRunningTaskCount()).toBe(1);
    handleInteractionRequestForTest(service, { sessionId: 'muted-task', agentKind: 'codex' }, {
      kind: 'ask_user_question',
      requestId: 'q-running',
      questions: [],
    });
    expect(service.getLocalRunningTaskCount()).toBe(1);
    service.handleAgentEvent({ sessionId: 'muted-task', agentKind: 'codex' }, { type: 'done', source: 'codex', data: { result: 'done' } });
    expect(service.getLocalRunningTaskCount()).toBe(0);
    service.handleUserPrompt({ sessionId: 'muted-task', agentKind: 'codex' }, 'run tests');
    expect(service.getLocalRunningTaskCount()).toBe(1);
    expect(published.at(-1)?.sessions).toEqual([]);
    expect(service.getSessionActivitySnapshots()).toEqual([
      expect.objectContaining({ sessionId: 'muted-task', phase: 'running' }),
    ]);

    mocks.isSessionNotificationsMutedSync.mockReturnValue(false);
    service.handleNotificationMuteChanged();
    expect(published.at(-1)?.sessions.map((session) => session.sessionId)).toEqual(['muted-task']);
  }, 20_000);

  it('取消静音时不为静音期间已经发生的旧状态补播提示音', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: false,
        publish,
        suspend: () => undefined,
        playSound,
      },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });

    mocks.isSessionNotificationsMutedSync.mockImplementation((id: string) => id === 'muted-task');
    playSound.mockClear();
    service.handleUserPrompt({ sessionId: 'muted-task', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 'muted-task', agentKind: 'codex' }, doneEvent());
    expect(playSound).not.toHaveBeenCalled();

    mocks.isSessionNotificationsMutedSync.mockReturnValue(false);
    service.handleNotificationMuteChanged();
    expect(playSound).not.toHaveBeenCalled();
  }, 20_000);

  it('publishes task-state only for lifecycle changes, keeping rapid turn transitions', async () => {
    vi.useFakeTimers();
    const events: TaskChangeEvent[] = [];
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({ getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend() {} } });
    service.setEnabled(false);
    vi.mocked(getSafeDataOwnerPushStamp).mockReturnValue({ dataOwnerId: 'test-owner', ownerGeneration: 1 });
    setTaskChangeListener(event => events.push(event), ['state']);
    try {
      const meta = { sessionId: 'lifecycle-only', agentKind: 'codex' as const };
      vi.setSystemTime(1_000);
      service.handleUserPrompt(meta, 'start');
      vi.setSystemTime(1_001);
      service.handleAgentEvent(meta, { type: 'status', source: 'codex', data: { isRunning: true, status: 'Thinking...' } });
      service.handleAgentEvent(meta, { type: 'text', source: 'codex', data: { text: 'streaming reply' } });
      service.replaySessionActivity();
      expect(events).toHaveLength(1);
      service.handleAgentEvent(meta, doneEvent());
      vi.setSystemTime(1_002);
      service.handleUserPrompt(meta, 'next');
      expect(events.map(event => event.kind === 'state' ? (event.state.activity as { phase: string } | null)?.phase : null))
        .toEqual(['running', 'completed', 'running']);
    } finally {
      setTaskChangeListener(undefined);
      vi.mocked(getSafeDataOwnerPushStamp).mockReturnValue(undefined);
      vi.useRealTimers();
    }
  });

  it('exposes the canonical snapshot and emits per-session transition edges', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });
    const transitions = vi.fn();
    const unsubscribe = service.subscribeSessionActivity(transitions);

    service.setEnabled(false);
    service.handleUserPrompt(
      {
        sessionId: 'canonical',
        agentKind: 'codex',
      },
      'run tests',
    );
    service.handleSessionMetadataPatch('canonical', {
      title: '🚧#2804 会话控制面 · 待bot',
    });

    const canonicalSnapshot = service.getSessionActivitySnapshot('canonical');
    expect(canonicalSnapshot).toMatchObject({
      sessionId: 'canonical',
      phase: 'running',
      recordStatus: 'active',
      currentActionSummary: '正在处理新消息',
      source: 'live',
      workflow: {
        key: 'awaiting-bot',
        label: '待bot',
        waitingOn: 'automation',
      },
    });
    expect(canonicalSnapshot).not.toHaveProperty('compactDetail');
    expect(JSON.stringify(canonicalSnapshot)).not.toContain('run tests');
    expect(transitions).toHaveBeenNthCalledWith(1, expect.objectContaining({
      sessionId: 'canonical',
      previous: null,
      current: expect.objectContaining({ phase: 'running' }),
      changedAtMs: expect.any(Number),
    }));
    expect(transitions).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'canonical',
      previous: expect.objectContaining({ workflow: null }),
      current: expect.objectContaining({
        workflow: expect.objectContaining({ key: 'awaiting-bot' }),
      }),
    }));

    service.resetRuntimeState();
    expect(transitions).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'canonical',
      previous: expect.objectContaining({ phase: 'running' }),
      current: null,
    }));

    unsubscribe();
    transitions.mockClear();
    service.handleUserPrompt({ sessionId: 'after-unsubscribe', agentKind: 'codex' }, 'continue');
    expect(transitions).not.toHaveBeenCalled();
  });

  it('resets the canonical turn start time when a completed session starts again', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: {
          failed: false,
          headless: true,
          publish: () => true,
          suspend: () => undefined,
        },
      });
      const meta = { sessionId: 'reused', agentKind: 'codex' as const };

      vi.setSystemTime(1_000);
      service.handleUserPrompt(meta, 'first');
      expect(service.getSessionActivitySnapshot(meta.sessionId)?.startedAtMs).toBe(1_000);
      service.handleAgentEvent(meta, doneEvent());

      vi.setSystemTime(2_000);
      service.handleUserPrompt(meta, 'second');
      expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({
        phase: 'running',
        startedAtMs: 2_000,
        lastActivityAtMs: 2_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets the canonical turn start time when a new turn is first observed from an agent event', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: {
          failed: false,
          headless: true,
          publish: () => true,
          suspend: () => undefined,
        },
      });
      const meta = { sessionId: 'event-reused', agentKind: 'codex' as const };

      vi.setSystemTime(1_000);
      service.handleUserPrompt(meta, 'first');
      service.handleAgentEvent(meta, doneEvent());

      vi.setSystemTime(2_000);
      service.handleAgentEvent(meta, {
        type: 'status',
        source: 'codex',
        data: { isRunning: true, status: 'Thinking...' },
      });
      expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({
        phase: 'running',
        startedAtMs: 2_000,
        lastActivityAtMs: 2_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not emit a canonical transition for display-only detail changes', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: {
          failed: false,
          headless: true,
          publish: () => true,
          suspend: () => undefined,
        },
      });
      const transitions = vi.fn();
      service.subscribeSessionActivity(transitions);
      service.setEnabled(false);

      service.handleUserPrompt({ sessionId: 'detail-only', agentKind: 'codex' }, 'first body');
      expect(transitions).toHaveBeenCalledTimes(1);
      transitions.mockClear();

      service.handleUserPrompt({ sessionId: 'detail-only', agentKind: 'codex' }, 'second body');
      expect(service.getSessionActivitySnapshot('detail-only')).toMatchObject({
        phase: 'running',
        currentActionSummary: '正在处理新消息',
      });
      expect(transitions).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('replays current compact activity for late sessions subscribers', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });

    service.setEnabled(false);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    mocks.tapWindowBroadcast.mockClear();

    service.replaySessionActivity();

    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({
        sessionId: 's1',
        phase: 'running',
        compactDetail: 'run tests',
      }),
    );
  });

  it('replays unread terminal activity for late sessions subscribers', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });

    service.setEnabled(false);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    mocks.tapWindowBroadcast.mockClear();

    service.replaySessionActivity();

    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({
        sessionId: 's1',
        phase: 'completed',
        attention: true,
      }),
    );
  });

  it('broadcasts a terminal clear for read receipts even when the session is unknown to state', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });

    service.setEnabled(false);
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({
      status: 'active',
      title: 'stale',
      userSendAt: null,
      workingDir: '/tmp/x',
      workspaceKind: null,
    });
    service.handleSessionAttentionCleared('stale-session', 'explicit');

    await vi.waitFor(() => {
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        {
          sessionId: 'stale-session',
          phase: 'completed',
          compactDetail: '',
          attention: false,
        },
      );
    });

    mocks.tapWindowBroadcast.mockClear();
    service.handleSessionAttentionCleared('remote-owned-session', 'explicit');
    await vi.waitFor(() => {
      expect(mocks.getSessionRowSnapshot).toHaveBeenCalledWith('remote-owned-session');
    });
    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalled();

    mocks.tapWindowBroadcast.mockClear();
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({
      status: 'active',
      title: 'stale-2',
      userSendAt: null,
      workingDir: '/tmp/x',
      workspaceKind: null,
    });
    service.handleSessionAttentionCleared('stale-session-2', 'passive');
    await vi.waitFor(() => {
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 'stale-session-2', attention: false }),
      );
    });
  });

  it('keeps live activity intact when a read receipt arrives for a running or awaiting session', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });

    service.setEnabled(false);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    handleInteractionRequestForTest(service,
      { sessionId: 's1' },
      {
        kind: 'permission',
        requestId: 'req-live',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
      },
    );
    mocks.tapWindowBroadcast.mockClear();

    service.handleSessionAttentionCleared('s1', 'passive');

    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({ sessionId: 's1', phase: 'completed' }),
    );
  });

  it('drops a snoozed result from the phone share and restores it when the snooze ends', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const { AgentIslandService } = await import('../service.js');
      mocks.readSessionInboxFacts.mockResolvedValue({
        status: 'active', snoozedUntil: '2026-01-01T01:00:00.000Z', snoozedAt: '2026-01-01T00:00:00.000Z',
        userSendAt: null, kind: 'task',
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
      });
      service.setEnabled(false);
      const changed = vi.fn();
      service.subscribeTaskOverview(changed);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Tests pass.', true));
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
      changed.mockClear();
      await vi.advanceTimersByTimeAsync(0);
      expect(changed).toHaveBeenCalled();
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });
      expect(service.getTaskOverview()).toHaveLength(1);

      changed.mockClear();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(changed).toHaveBeenCalled();
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1, selected: { sessionId: 's1' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['stale-resolves-first', 'fresh-resolves-first', 'stale-rejects-first'] as const)(
    're-reads inbox facts after a snooze patch when an older read is already in flight for the same stamp (%s)',
    async (order) => {
      vi.useFakeTimers();
      const start = Date.parse('2026-01-01T00:00:00.000Z');
      vi.setSystemTime(start);
      try {
        const { AgentIslandService } = await import('../service.js');
        const activeFacts = {
          status: 'active', kind: 'task' as const,
          userSendAt: new Date(start).toISOString(), lastActivityAt: new Date(start).toISOString(),
        };
        const snoozedFacts = {
          ...activeFacts,
          snoozedUntil: new Date(start + 3_600_000).toISOString(), snoozedAt: new Date(start + 1000).toISOString(),
        };
        const staleRead = Promise.withResolvers<typeof activeFacts>();
        const freshRead = Promise.withResolvers<typeof activeFacts>();
        mocks.readSessionInboxFacts
          .mockResolvedValueOnce(activeFacts)
          .mockReturnValueOnce(staleRead.promise)
          .mockReturnValueOnce(freshRead.promise);
        const service = new AgentIslandService({
          getMainWindow: () => null,
          nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
        });
        service.setEnabled(false);
        const meta = { sessionId: 'stale-read', agentKind: 'codex' as const };
        service.handleUserPrompt(meta, 'run tests');
        service.handleAgentEvent(meta, textEvent('Tests pass.', true));
        service.handleAgentEvent(meta, doneEvent());
        expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.readSessionInboxFacts).toHaveBeenCalledTimes(1);

        vi.setSystemTime(start + 1000);
        service.handleAgentEvent(meta, textEvent('More output.', true));
        expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
        expect(mocks.readSessionInboxFacts).toHaveBeenCalledTimes(2);

        const overview = vi.fn(() => { service.getForegroundTaskActivity(); });
        service.subscribeTaskOverview(overview);
        service.handleSessionInboxFactsChanged(meta.sessionId);
        expect(overview).toHaveBeenCalled();
        expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
        expect(mocks.readSessionInboxFacts).toHaveBeenCalledTimes(3);
        if (order === 'fresh-resolves-first') {
          freshRead.resolve(snoozedFacts);
          await vi.advanceTimersByTimeAsync(0);
          staleRead.resolve(activeFacts);
          await vi.advanceTimersByTimeAsync(0);
        } else {
          if (order === 'stale-rejects-first') staleRead.reject(new Error('locked'));
          else staleRead.resolve(activeFacts);
          await vi.advanceTimersByTimeAsync(0);
          freshRead.resolve(snoozedFacts);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('re-reads cached phone-share facts when a completed task gains its first automatic run', async () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(start);
    try {
      const { AgentIslandService } = await import('../service.js');
      mocks.readSessionInboxFacts.mockResolvedValue({
        status: 'active', kind: 'task' as const, lastActivityAt: new Date(start).toISOString(),
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
      });
      service.setEnabled(false);
      service.subscribeTaskOverview(() => { service.getLocalTaskOverview(); });
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'check the build');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Still building.', true));
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      service.getForegroundTaskActivity();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });

      mocks.readSessionInboxFacts.mockResolvedValue({
        status: 'active', kind: 'task' as const, lastActivityAt: new Date(start).toISOString(),
        autoRuns: [{ nextFireAt: start + 5 * 60_000 }],
      });
      service.handleScheduleEvent({ type: 'changed', scheduleId: 'watch' });
      await vi.advanceTimersByTimeAsync(0);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a result out of the phone share until its next automatic run is overdue', async () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(start);
    try {
      const { AgentIslandService } = await import('../service.js');
      const facts = (nextFireAt: number | null) => ({
        status: 'active', kind: 'task' as const, lastActivityAt: new Date(start).toISOString(), autoRuns: [{ nextFireAt }],
      });
      mocks.readSessionInboxFacts.mockResolvedValue(facts(null));
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
      });
      service.setEnabled(false);
      service.subscribeTaskOverview(() => { service.getLocalTaskOverview(); });
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'check the build');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Still building.', true));
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      service.getForegroundTaskActivity();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0 });

      mocks.readSessionInboxFacts.mockResolvedValue(facts(start + 5 * 60_000));
      service.handleScheduleEvent({ type: 'changed', scheduleId: 'watch' });
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0 });
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1, selected: { sessionId: 's1' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides unread completion from the island at TTL while remote attention stays until ack even when island UI is off', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const { AgentIslandService } = await import('../service.js');
      const { AGENT_ISLAND_COMPLETED_RETENTION_MS } = await import('../state.js');
      const publish = vi.fn((state: AgentIslandDisplayState) => {
        void state;
        return true;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish, suspend: () => undefined },
      });

      service.setEnabled(false);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Tests pass.', true));
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      const sessions = (
        service as unknown as { state: { sessions: Map<string, unknown>; remoteUnreadTerminals: Map<string, unknown> } }
      ).state;
      expect(sessions.sessions.has('s1')).toBe(true);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
      mocks.tapWindowBroadcast.mockClear();

      await vi.advanceTimersByTimeAsync(AGENT_ISLAND_COMPLETED_RETENTION_MS + 50);
      expect(sessions.sessions.has('s1')).toBe(false);
      expect(sessions.remoteUnreadTerminals.has('s1')).toBe(true);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's1', phase: 'completed', attention: true }),
      );

      mocks.tapWindowBroadcast.mockClear();
      mocks.getSessionRowSnapshot.mockClear();
      service.handleSessionAttentionCleared('s1', 'passive');
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's1', attention: false }),
      );
      expect(mocks.getSessionRowSnapshot).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides unread completion from the island at TTL while remote attention stays until ack', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const { AgentIslandService } = await import('../service.js');
      const { AGENT_ISLAND_COMPLETED_RETENTION_MS } = await import('../state.js');
      const publish = vi.fn((state: AgentIslandDisplayState) => {
        void state;
        return true;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, suspend: () => undefined },
      });

      service.setEnabled(true);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Tests pass.', true));
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
        totalCount: 1,
        sessions: [expect.objectContaining({ sessionId: 's1', phase: 'completed' })],
      });
      mocks.tapWindowBroadcast.mockClear();

      await vi.advanceTimersByTimeAsync(AGENT_ISLAND_COMPLETED_RETENTION_MS + 50);
      expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ totalCount: 0 });
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's1', phase: 'completed', attention: true }),
      );

      mocks.tapWindowBroadcast.mockClear();
      mocks.getSessionRowSnapshot.mockClear();
      service.handleSessionAttentionCleared('s1', 'passive');
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's1', attention: false }),
      );
      expect(mocks.getSessionRowSnapshot).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a stale not-found receipt clear a newer unread completion', async () => {
    const { AgentIslandService } = await import('../service.js');
    let releaseSnapshot: ((row: { status: string; title: string | null; userSendAt: number | null; workingDir: string | null; workspaceKind: string | null } | null) => void) | undefined;
    mocks.getSessionRowSnapshot.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseSnapshot = resolve;
      }),
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);

    service.handleSessionAttentionCleared('s1', 'passive');
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    mocks.tapWindowBroadcast.mockClear();

    releaseSnapshot?.({
      status: 'active',
      title: 'new',
      userSendAt: null,
      workingDir: '/tmp/x',
      workspaceKind: null,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({ sessionId: 's1', attention: false }),
    );
  });

  it('does not let a stale not-found receipt clear a newer unread error', async () => {
    const { AgentIslandService } = await import('../service.js');
    let releaseSnapshot: ((row: { status: string; title: string | null; userSendAt: number | null; workingDir: string | null; workspaceKind: string | null } | null) => void) | undefined;
    mocks.getSessionRowSnapshot.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseSnapshot = resolve;
      }),
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);

    service.handleSessionAttentionCleared('s1', 'passive');
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, terminalErrorEvent('boom'));
    mocks.tapWindowBroadcast.mockClear();

    releaseSnapshot?.({
      status: 'active',
      title: 'new-err',
      userSendAt: null,
      workingDir: '/tmp/x',
      workspaceKind: null,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({ sessionId: 's1', attention: false }),
    );
  });

  it('does not let a retrying error bump generation and drop a stale not-found clear', async () => {
    const { AgentIslandService } = await import('../service.js');
    let releaseSnapshot: ((row: { status: string; title: string | null; userSendAt: number | null; workingDir: string | null; workspaceKind: string | null } | null) => void) | undefined;
    mocks.getSessionRowSnapshot.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseSnapshot = resolve;
      }),
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);

    service.handleSessionAttentionCleared('s1', 'passive');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, recoverableErrorEvent('retrying'));
    mocks.tapWindowBroadcast.mockClear();

    releaseSnapshot?.({
      status: 'active',
      title: 'stale',
      userSendAt: null,
      workingDir: '/tmp/x',
      workspaceKind: null,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({ sessionId: 's1', attention: false }),
    );
  });

  it('broadcasts a terminal clear when a read receipt clears unread completion attention', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });

    service.setEnabled(false);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    mocks.tapWindowBroadcast.mockClear();

    service.handleSessionAttentionCleared('s1', 'passive');

    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({
        sessionId: 's1',
        phase: 'completed',
        attention: false,
      }),
    );
  });

  it('does not broadcast a terminal clear when a passive receipt hits an unread error', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });

    service.setEnabled(false);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, terminalErrorEvent('boom'));
    mocks.tapWindowBroadcast.mockClear();

    vi.mocked(retireReadMobileNotifications).mockClear();
    service.handleSessionAttentionCleared('s1', 'passive');

    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({ sessionId: 's1', attention: false }),
    );

    expect(retireReadMobileNotifications).not.toHaveBeenCalled();
    service.handleSessionAttentionCleared('s1', 'explicit');
    expect(retireReadMobileNotifications).toHaveBeenCalledWith('s1');
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({
        sessionId: 's1',
        attention: false,
      }),
    );
  });

  it('relays the last reply as a plain-text completion summary for other devices', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: () => true,
        suspend: () => undefined,
      },
    });
    service.setEnabled(false);
    const meta = { sessionId: 'summary', agentKind: 'codex' as const };

    service.handleUserPrompt(meta, 'fix the login bug');
    service.handleAgentEvent(meta, textEvent('**Fixed**: `foo_bar **literal**`', true));
    service.handleAgentEvent(meta, doneEvent());

    expect(mocks.tapWindowBroadcast).toHaveBeenLastCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({
        sessionId: 'summary',
        phase: 'completed',
        compactDetail: 'Fixed: foo_bar **literal**',
        summaryFormat: 'plain-text',
      }),
    );
  });

  it('clears pending compact activity relay state during runtime reset', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      mocks.getSessionRowSnapshot.mockImplementation(() => new Promise<null>(() => undefined));
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: {
          failed: false,
          headless: true,
          publish: () => true,
          suspend: () => undefined,
        },
      });

      service.setEnabled(false);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'first step');
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({
          sessionId: 's1',
          phase: 'running',
          compactDetail: 'first step',
        }),
      );

      mocks.tapWindowBroadcast.mockClear();
      vi.advanceTimersByTime(100);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'second step');
      expect(mocks.tapWindowBroadcast).not.toHaveBeenCalled();

      service.resetRuntimeState();
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        {
          sessionId: 's1',
          phase: 'completed',
          compactDetail: '',
          attention: false,
        },
      );

      mocks.tapWindowBroadcast.mockClear();
      vi.advanceTimersByTime(1_500);
      expect(mocks.tapWindowBroadcast).not.toHaveBeenCalled();

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'second step');
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({
          sessionId: 's1',
          phase: 'running',
          compactDetail: 'second step',
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces streaming text preview publishes on a short timer', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void state;
        void frameOrFrames;
        return true;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });

      syncEnabledForTest(service, publish);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      publish.mockClear();

      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Hello'));
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent(' world'));

      expect(publish).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(199);
      expect(publish).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.activityLines.map((line) => `${line.kind}:${line.text}`))
        .toContain('assistant:Hello world');

      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Hello world.', true));

      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.activityLines.map((line) => `${line.kind}:${line.text}`))
        .toContain('assistant:Hello world.');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('resolves permission actions from the island with session-scoped updates', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    const resolver = vi.fn(() => true);
    const sessionUpdate = { destination: 'session', type: 'addRules' };

    service.setPermissionResolver(resolver);
    handleInteractionRequestForTest(service,
      { sessionId: 's1' },
      {
        kind: 'permission',
        requestId: 'req-1',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
        suggestions: [sessionUpdate, { destination: 'project' }],
      },
    );

    service.handlePermissionAction({ requestId: 'req-1', action: 'allowForSession' });

    expect(resolver).toHaveBeenCalledWith('req-1', {
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [sessionUpdate],
    });
  });

  it('names the folder a session approval opens in the island hint', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((_state: AgentIslandDisplayState) => true);
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    handleInteractionRequestForTest(service, { sessionId: 's1' }, {
      kind: 'permission', requestId: 'req-1', toolName: 'Write', input: { file_path: '/repo/app/a.ts' },
      suggestions: [
        { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Edit', ruleContent: '//repo/app/**' }] },
        { type: 'addDirectories', directories: ['/shared'], destination: 'session' },
      ],
    });
    const hint = publish.mock.calls.at(-1)?.[0].sessions[0]?.permissionAction?.sessionScope;
    expect(hint).toContain('/repo/app');
    expect(hint).toContain('/shared');
    expect(hint).not.toContain('{{');
  });

  it('clears the island permission prompt immediately after native approval succeeds', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    const resolver = vi.fn(() => true);

    syncEnabledForTest(service, publish);
    service.setPermissionResolver(resolver);
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'codex' },
      {
        kind: 'permission',
        requestId: 'req-1',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
      },
    );

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'req-1' },
    });

    service.handlePermissionAction({ requestId: 'req-1', action: 'allow' });

    expect(resolver).toHaveBeenCalledWith('req-1', {
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: undefined,
    });
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'running',
      permissionAction: null,
    });
    expect(publish.mock.calls.at(-1)?.[0].pillSnapshot.pendingInteractionCount).toBe(0);
  });

  it('keeps permission routing through recoverable errors and clears it on terminal errors', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const resolver = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });

    syncEnabledForTest(service, publish);
    service.setPermissionResolver(resolver);
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'codex' },
      {
        kind: 'permission',
        requestId: 'req-reconnecting',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
      },
    );

    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'codex' },
      recoverableErrorEvent('Reconnecting... 1/5'),
    );
    service.handlePermissionAction({ requestId: 'req-reconnecting', action: 'allow' });

    expect(resolver).toHaveBeenCalledWith('req-reconnecting', {
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: undefined,
    });

    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'codex' },
      {
        kind: 'permission',
        requestId: 'req-terminal',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
      },
    );
    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'codex' },
      terminalErrorEvent('retry exhausted'),
    );
    service.handlePermissionAction({ requestId: 'req-terminal', action: 'allow' });

    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('clears an island permission prompt by request id after app-side approval', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });

    syncEnabledForTest(service, publish);
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'codex' },
      {
        kind: 'permission',
        requestId: 'req-1',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
      },
    );

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'req-1' },
    });

    expect(service.handleInteractionDismissedByRequestId('req-1')).toBe(true);

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'running',
      permissionAction: null,
    });
    expect(publish.mock.calls.at(-1)?.[0].pillSnapshot.pendingInteractionCount).toBe(0);
    expect(service.handleInteractionDismissedByRequestId('req-1')).toBe(false);
  });

  it('tracks plugin setup as a session interaction and returns to running when dismissed', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(
      (
        state: AgentIslandDisplayState,
        frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
      ) => {
        void state;
        void frameOrFrames;
        return true;
      },
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });

    syncEnabledForTest(service, publish);
    service.handleAgentEvent({ sessionId: 's1' }, { type: 'status', data: { isRunning: true }, source: 'claude-code' });
    service.handlePluginSetupInteraction('s1', 'setup-1', '连接 Google 账号');
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      interactionKind: 'plugin_setup',
      detail: '连接 Google 账号',
    });
    expect(publish.mock.calls.at(-1)?.[0].pillSnapshot.pendingInteractionCount).toBe(1);

    service.handleInteractionDismissed('s1', 'setup-1');
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'running',
    });
    expect(publish.mock.calls.at(-1)?.[0].sessions[0].interactionKind).toBeUndefined();
    expect(publish.mock.calls.at(-1)?.[0].pillSnapshot.pendingInteractionCount).toBe(0);
  });

  it('reveals the next pending permission prompt after approving the current one', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    const resolver = vi.fn(() => true);

    syncEnabledForTest(service, publish);
    service.setPermissionResolver(resolver);
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'claude-code' },
      {
        kind: 'permission',
        requestId: 'req-1',
        toolName: 'WebSearch',
        input: { query: 'first' },
      },
    );
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'claude-code' },
      {
        kind: 'permission',
        requestId: 'req-2',
        toolName: 'WebSearch',
        input: { query: 'second' },
      },
    );

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'req-1' },
    });

    service.handlePermissionAction({ requestId: 'req-1', action: 'allow' });

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'req-2' },
    });

    service.handlePermissionAction({ requestId: 'req-2', action: 'allow' });

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'running',
      permissionAction: null,
    });
  });

  it('keeps queued permissions until each is dismissed even after matching tool_use', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });

    syncEnabledForTest(service, publish);
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'claude-code' },
      {
        kind: 'permission',
        requestId: 'req-1',
        toolName: 'WebSearch',
        input: { query: 'first' },
      },
    );
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'claude-code' },
      {
        kind: 'permission',
        requestId: 'req-2',
        toolName: 'WebSearch',
        input: { query: 'second' },
      },
    );

    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'claude-code' },
      {
        type: 'tool_use',
        source: 'claude-code',
        data: { toolUseId: 'req-1', toolName: 'WebSearch', input: { query: 'first' } },
      },
    );

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'req-1' },
    });
    expect(service.getNotificationRequestIds('s1')).toEqual(['req-1', 'req-2']);

    service.handleInteractionDismissed('s1', 'req-1');
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'req-2' },
    });
    service.handleInteractionDismissed('s1', 'req-2');

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'running',
      permissionAction: null,
    });
  });

  it.each(['allow', 'deny', 'result'] as const)('keeps a Claude Code permission actionable after tool_use until settled by %s', async (action) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });

    const resolver = vi.fn(() => true);
    syncEnabledForTest(service, publish);
    service.setPermissionResolver(resolver);
    vi.mocked(retireAnsweredMobileNotifications).mockClear();
    handleInteractionRequestForTest(service,
      { sessionId: 's1', agentKind: 'claude-code' },
      {
        kind: 'permission',
        requestId: 'toolu_claude_123',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
      },
    );

    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'claude-code' },
      {
        type: 'tool_use',
        source: 'claude-code',
        data: { id: 'toolu_claude_123', name: 'Bash', input: { command: 'pnpm test' } },
      },
    );

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'toolu_claude_123' },
    });
    expect(service.getSessionActivitySnapshot('s1')?.phase).toBe('needs-interaction');
    expect(retireAnsweredMobileNotifications).not.toHaveBeenCalled();
    mocks.tapWindowBroadcast.mockClear();
    service.replaySessionActivity();
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({ sessionId: 's1', phase: 'needs-interaction', interactionKind: 'permission' }),
    );

    if (action !== 'result') {
      service.handlePermissionAction({ requestId: 'toolu_claude_123', action });
      expect(resolver).toHaveBeenCalledWith('toolu_claude_123', expect.objectContaining({
        kind: 'permission', behavior: action,
      }));
      expect(service.getSessionActivitySnapshot('s1')?.phase).toBe('running');
    }
    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'claude-code' },
      { type: 'tool_result', source: 'claude-code', data: { toolUseIds: ['toolu_claude_123'] } },
    );
    expect(retireAnsweredMobileNotifications).toHaveBeenCalledWith('s1', 'toolu_claude_123');
    expect(service.getSessionActivitySnapshot('s1')?.phase).toBe('running');
    expect(service.handleInteractionDismissedByRequestId('toolu_claude_123')).toBe(false);
    if (action === 'result') expect(resolver).not.toHaveBeenCalled();

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      phase: 'running',
      permissionAction: null,
    });
  });

  it('loads a companion identity for Bot Sessions and refreshes it when the companion changes', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const workingDir = '/Users/alice/Library/Application Support/Cindy/owners/o1/bots/b1/workspace';
    const identity = (name: string): AgentIslandCompanionIdentity => ({
      botId: 'b1',
      companion: { name, hue: 'violet', glyph: name[0]!, glyphIsInitial: true },
    });
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({
      status: 'active', title: 'Opus', userSendAt: null, workingDir, workspaceKind: null, source: 'bot',
    }));
    mocks.readAgentIslandCompanion.mockResolvedValue(identity('Opus'));
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'claude-code', workingDir }, 'hi');
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      title: 'Opus',
      projectName: null,
      companion: identity('Opus').companion,
    }));

    service.handleSessionMetadataPatch('s1', { title: 'Renamed task' });
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.companion?.name).toBe('Opus');

    service.handleCompanionProfileChanged('another-bot');
    expect(mocks.readAgentIslandCompanion).toHaveBeenCalledTimes(1);

    mocks.readAgentIslandCompanion.mockResolvedValue(identity('Sonnet'));
    service.handleCompanionProfileChanged('b1');
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      title: 'Sonnet',
      companion: { name: 'Sonnet' },
    }));
  });

  it('refreshes group-lane cards on a group rename, keeping only the latest of overlapping reads', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const lane = (groupName: string): AgentIslandCompanionIdentity => ({
      botId: 'b1', groupId: 'g1', companion: { name: 'Opus', groupName, hue: 'teal', glyph: 'O', glyphIsInitial: true },
    });
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({
      status: 'active', title: 'Opus', userSendAt: null, workingDir: '/home', workspaceKind: null, source: 'bot',
    }));
    mocks.readAgentIslandCompanion.mockResolvedValue(lane('旧群名'));
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'claude-code', workingDir: '/home' }, 'hi');
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.projectName).toBe('旧群名'));

    service.handleBotGroupChanged('other-group');
    expect(mocks.readAgentIslandCompanion).toHaveBeenCalledTimes(1);

    let releaseSlow!: (identity: AgentIslandCompanionIdentity) => void;
    mocks.readAgentIslandCompanion.mockImplementationOnce(() => new Promise((resolve) => { releaseSlow = resolve; }));
    service.handleBotGroupChanged('g1');
    mocks.readAgentIslandCompanion.mockResolvedValueOnce(lane('新群名'));
    service.handleBotGroupChanged('g1');
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.projectName).toBe('新群名'));
    releaseSlow(lane('过期群名'));
    await Promise.resolve();
    await Promise.resolve();
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.projectName).toBe('新群名');
  });

  it('re-reads an identity whose first load overlapped a companion change', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const named = (name: string): AgentIslandCompanionIdentity => ({
      botId: 'b1', companion: { name, hue: 'teal', glyph: name[0]!, glyphIsInitial: true },
    });
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({
      status: 'active', title: 'x', userSendAt: null, workingDir: '/home', workspaceKind: null, source: 'bot',
    }));
    let releaseFirst!: (identity: AgentIslandCompanionIdentity) => void;
    mocks.readAgentIslandCompanion.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    mocks.readAgentIslandCompanion.mockResolvedValue(named('新名字'));
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'claude-code', workingDir: '/home' }, 'hi');
    await vi.waitFor(() => expect(mocks.readAgentIslandCompanion).toHaveBeenCalledTimes(1));

    service.handleCompanionProfileChanged('b1');
    service.handleCompanionProfileChanged('b1');
    service.handleCompanionProfileChanged('b1');
    let releaseSecond!: (identity: AgentIslandCompanionIdentity) => void;
    mocks.readAgentIslandCompanion.mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }));
    releaseFirst(named('旧名字'));
    await vi.waitFor(() => expect(mocks.readAgentIslandCompanion).toHaveBeenCalledTimes(2));
    service.handleCompanionProfileChanged('b1');
    releaseSecond(named('中间名字'));
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.title).toBe('新名字'));
    expect(mocks.readAgentIslandCompanion).toHaveBeenCalledTimes(3);
  });

  it('retries a remote companion avatar after a failed read instead of keeping the glyph forever', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void state;
        void frameOrFrames;
        return true;
      });
      const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
      syncEnabledForTest(service, publish);
      const input = {
        sessionId: 'r1', deviceId: 'd1', deviceName: 'Studio', title: 'Opus', workingDir: null, workspaceKind: null,
        agentKind: null, phase: 'running' as const, detail: 'x',
        companion: { name: 'Opus', avatar: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', avatarColor: 'teal' },
      };
      service.setDeviceSessions([input]);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.companionAvatarThumbnail).toHaveBeenCalledTimes(1);
      service.setDeviceSessions([input]);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.companionAvatarThumbnail).toHaveBeenCalledTimes(1);

      mocks.companionAvatarThumbnail.mockResolvedValue('JPEGDATA');
      await vi.advanceTimersByTimeAsync(61_000);
      service.setDeviceSessions([input]);
      await vi.advanceTimersByTimeAsync(0);
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.companion?.imageJpeg).toBe('JPEGDATA');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps every remote companion identity stable when more than 64 are active', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    const inputs = Array.from({ length: 70 }, (_, index) => ({
      sessionId: `r${index}`, deviceId: 'd1', deviceName: 'Studio', title: `Bot${index}`, workingDir: null, workspaceKind: null,
      agentKind: null, phase: 'running' as const, detail: 'x',
      companion: { name: `Bot${index}`, avatar: '🦊', avatarColor: 'teal' },
    }));
    service.setDeviceSessions(inputs);
    const first = publish.mock.calls.at(-1)?.[0].sessions.map((session) => session.companion);
    const publishedBefore = publish.mock.calls.length;
    service.setDeviceSessions(inputs);
    expect(publish.mock.calls.length).toBe(publishedBefore);
    expect(first).toHaveLength(70);
    expect(new Set(first).size).toBe(70);
  });

  it('hydrates project membership and clears it on a move without reviving stale event metadata', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((_state: AgentIslandDisplayState, _frame: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => true);
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({
      status: 'active', title: 'Task', userSendAt: null,
      workingDir: '/tmp/checkout', projectDir: '/products/Chosen', workspaceKind: 'project',
    });
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', workingDir: '/tmp/checkout', workspaceKind: 'project' }, 'Work');
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.projectName).toBe('Chosen'));
    service.handleSessionMetadataPatch('s1', { workingDir: '/tmp/another-checkout' });
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.projectName).toBe('Chosen'));
    service.handleSessionMetadataPatch('s1', { projectDir: null, workingDir: '/products/Moved' });
    service.handleUserPrompt({ sessionId: 's1', projectDir: '/products/Chosen', workingDir: '/tmp/checkout', workspaceKind: 'project' }, 'Again');
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.projectName).toBe('Moved'));
  });

  it('refreshes placeholder titles and hides dialogue workspace folders', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({
      status: 'active',
      title: 'New Maker',
      userSendAt: null,
      workingDir: '/Users/alice/Library/Application Support/xdt-maker/dialogues/2026-06-16/14ad7035-b7aa-4f5d-bc9f-6e39cffdd9ea',
      workspaceKind: 'dialogue',
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    service.handleUserPrompt(
      {
        sessionId: 's1',
        agentKind: 'codex',
        workingDir: '/Users/alice/Library/Application Support/xdt-maker/dialogues/2026-06-16/14ad7035-b7aa-4f5d-bc9f-6e39cffdd9ea',
        workspaceKind: 'dialogue',
      },
      '/goal 测试一下是不是支持目标模式',
    );
    await vi.waitFor(() => expect(mocks.getSessionRowSnapshot).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      title: 'Untitled session',
      projectName: null,
    }));
    service.handleSessionMetadataPatch('s1', { title: '登录失败排查' });
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      title: '登录失败排查',
    }));
    service.handleSessionMetadataPatch('s1', { title: 'New Maker' });
    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      title: 'Untitled session',
    }));
    {
      const { setMainLocale } = await import('../../i18n.desktop.js');
      setMainLocale('zh-CN');
      service.refreshLocalization();
      await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
        title: '未命名任务',
      }));
      setMainLocale('en');
      service.refreshLocalization();
      await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
        title: 'Untitled session',
      }));
    }
    expect(publish.mock.calls.at(-1)?.[0].strings).toMatchObject({
      appName: BRAND_NAME,
      newMessage: 'New message',
      needsInput: 'Needs input',
      running: 'Running',
    });

    service.handleSessionMetadataPatch('s1', {
      title: '目标模式测试',
      workingDir: '/Users/alice/Library/Application Support/xdt-maker/dialogues/2026-06-16/14ad7035-b7aa-4f5d-bc9f-6e39cffdd9ea',
      workspaceKind: 'dialogue',
    });

    await vi.waitFor(() => expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      title: '目标模式测试',
      projectName: null,
    }));
  });

  it('does not recreate a closed session when async metadata finishes later', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    let resolveSnapshot!: (row: Awaited<ReturnType<typeof mocks.getSessionRowSnapshot>>) => void;
    let snapshotResolved = false;
    const snapshotPromise = new Promise<Awaited<ReturnType<typeof mocks.getSessionRowSnapshot>>>((resolve) => {
      resolveSnapshot = resolve;
    }).then((row) => {
      snapshotResolved = true;
      return row;
    });
    mocks.getSessionRowSnapshot.mockReturnValueOnce(snapshotPromise);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    await vi.waitFor(() => expect(mocks.getSessionRowSnapshot).toHaveBeenCalledTimes(1));
    expect((
      service as unknown as { state: { sessions: Map<string, unknown> } }
    ).state.sessions.has('s1')).toBe(true);

    service.handleSessionClosed('s1');
    const publishCountAfterClose = publish.mock.calls.length;
    expect((
      service as unknown as { state: { sessions: Map<string, unknown> } }
    ).state.sessions.has('s1')).toBe(false);

    resolveSnapshot({
      status: 'active',
      title: 'Late metadata',
      userSendAt: null,
      workingDir: '/repo',
      workspaceKind: 'project',
    });
    await vi.waitFor(() => expect(snapshotResolved).toBe(true));
    await Promise.resolve();

    expect((
      service as unknown as { state: { sessions: Map<string, unknown> } }
    ).state.sessions.has('s1')).toBe(false);
    expect(publish).toHaveBeenCalledTimes(publishCountAfterClose);
  });

  it('waits for the renderer enabled preference before publishing native state', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const suspend = vi.fn();
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
      isMinimizable: () => true,
    } as unknown as BrowserWindow;
    markAppContentWindow(focusedWindow);
    mocks.browserWindowGetAllWindows.mockReturnValue([focusedWindow]);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, suspend },
    });

    service.setAppFocused(true);
    expect(publish).not.toHaveBeenCalled();
    expect(suspend).not.toHaveBeenCalled();

    service.setEnabled(false);
    expect(publish).not.toHaveBeenCalled();
    expect(suspend).not.toHaveBeenCalled();

    service.setEnabled(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      visible: true,
      appFocused: true,
      notchStatus: 'closed',
    });

    service.setEnabled(false);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(suspend).toHaveBeenCalledTimes(1);

    service.setAppFocused(false);
    mocks.browserWindowGetAllWindows.mockReturnValue([]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(suspend).toHaveBeenCalledTimes(1);

    service.setEnabled(true);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]?.[0]).toMatchObject({
      visible: true,
      appFocused: false,
      notchStatus: 'closed',
    });
  });

  it('preserves focused secondary content windows when enabling', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const mainWindow = {
      isDestroyed: () => false,
      isFocused: () => false,
      isMinimizable: () => true,
    } as unknown as BrowserWindow;
    const secondaryWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
      isMinimizable: () => true,
    } as unknown as BrowserWindow;
    markAppContentWindow(mainWindow);
    markAppContentWindow(secondaryWindow);
    mocks.browserWindowGetAllWindows.mockReturnValue([mainWindow, secondaryWindow]);
    const service = new AgentIslandService({
      getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish },
    });

    service.setEnabled(true);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      visible: true,
      appFocused: true,
      notchStatus: 'closed',
    });
  });

  it('accepts visible session updates only from the focused window', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    service.registerIpc();
    const getVisibleSessionId = () => (
      service as unknown as { state: { visibleSessionId: string | null } }
    ).state.visibleSessionId;
    const getVisibleSessionIds = () => Array.from((
      service as unknown as { state: { visibleSessionIds: Set<string> } }
    ).state.visibleSessionIds);
    const event = { sender: {} };
    const backgroundWindow = {
      isDestroyed: () => false,
      isFocused: () => false,
    } as unknown as BrowserWindow;
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
    } as unknown as BrowserWindow;
    const destroyedWindow = {
      isDestroyed: () => true,
      isFocused: () => true,
    } as unknown as BrowserWindow;
    const handler = registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL);

    mocks.browserWindowFromWebContents.mockReturnValue(backgroundWindow);
    await handler(event, 'background-session');
    expect(getVisibleSessionId()).toBeNull();

    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await handler(event, 'focused-session');
    expect(getVisibleSessionId()).toBe('focused-session');
    expect(getVisibleSessionIds()).toEqual(['focused-session']);

    await handler(event, ['lead-session', 'worker-session']);
    expect(getVisibleSessionId()).toBe('lead-session');
    expect(getVisibleSessionIds()).toEqual(['lead-session', 'worker-session']);

    await handler(event, null);
    expect(getVisibleSessionId()).toBeNull();
    expect(getVisibleSessionIds()).toEqual([]);

    await handler(event, 'focused-session');
    expect(getVisibleSessionId()).toBe('focused-session');

    mocks.browserWindowFromWebContents.mockReturnValue(destroyedWindow);
    await handler(event, 'destroyed-session');
    expect(getVisibleSessionId()).toBe('focused-session');
  });

  it('accepts pending focus visible-session acks before the window focus flag settles', async () => {
    const { AgentIslandService } = await import('../service.js');
    const send = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      moveTop: vi.fn(),
      webContents: { send, isLoading: () => false },
    } as unknown as BrowserWindow;
    setDeepLinkMainWindow(mainWindow);
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    service.handleUserPrompt({ sessionId: 'target-session', agentKind: 'codex' }, 'run tests');
    const expand = (
      service as unknown as {
        handleNativeExpand(): void;
      }
    ).handleNativeExpand.bind(service);
    const focusSession = (
      service as unknown as {
        focusSession(sessionId: string): void;
      }
    ).focusSession.bind(service);
    const notYetFocusedWindow = {
      isDestroyed: () => false,
      isFocused: () => false,
    } as unknown as BrowserWindow;

    expand();
    publish.mockClear();
    focusSession('target-session');
    mocks.browserWindowFromWebContents.mockReturnValue(notYetFocusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      'target-session',
    );

    expect(send).toHaveBeenCalledWith('deep-link:navigate', { type: 'session', id: 'target-session' });
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      mode: 'compact',
      currentSessionId: 'target-session',
    });
  });

  it('collapses a completion before opening a loading window and retains its navigation', async () => {
    const { AgentIslandService } = await import('../service.js');
    const send = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => false,
      isFocused: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      moveTop: vi.fn(),
      webContents: { send, isLoading: () => true },
    } as unknown as BrowserWindow;
    setDeepLinkMainWindow(mainWindow);
    const publish = vi.fn((_state: AgentIslandDisplayState) => true);
    const service = new AgentIslandService({
      getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    service.handleUserPrompt({ sessionId: 'completed-session', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 'completed-session', agentKind: 'codex' }, doneEvent());
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'expanded' });
    const focusSession = (service as unknown as { focusSession(id: string): void }).focusSession.bind(service);

    vi.mocked(mainWindow.show).mockImplementation(() => {
      expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'compact' });
    });
    focusSession('completed-session');
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'compact' });

    expect(send).not.toHaveBeenCalled();
    expect(mainWindow.show).toHaveBeenCalled();
    expect(mainWindow.focus).toHaveBeenCalled();
    expect(takePendingDeepLink()).toEqual({
      type: 'session',
      id: 'completed-session',
      islandEntryId: expect.any(String),
    });
    expect(takePendingDeepLink()).toBeNull();

    service.setAppFocused(true);
    mocks.browserWindowFromWebContents.mockReturnValue(mainWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      'completed-session',
    );
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'compact' });
  });

  it('smart-suppresses all visible split sessions', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.setAppFocused(true);
    service.registerIpc();
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
    } as unknown as BrowserWindow;
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      ['lead-session', 'worker-session'],
    );

    service.handleUserPrompt({ sessionId: 'lead-session', agentKind: 'codex' }, 'lead prompt');
    service.handleUserPrompt({ sessionId: 'worker-session', agentKind: 'codex' }, 'worker prompt');
    service.handleAgentEvent({ sessionId: 'lead-session', agentKind: 'codex' }, doneEvent());
    service.handleAgentEvent({ sessionId: 'worker-session', agentKind: 'codex' }, doneEvent());

    const sessions = (
      service as unknown as {
        state: {
          sessions: Map<string, {
            unread: boolean;
            revealUntil: number | null;
            deferredReveal: boolean;
            deferredRevealReason: string | null;
          }>;
        };
      }
    ).state.sessions;
    expect(sessions.get('lead-session')).toMatchObject({
      unread: false,
      revealUntil: null,
      deferredReveal: false,
      deferredRevealReason: null,
    });
    expect(sessions.get('worker-session')).toMatchObject({
      unread: false,
      revealUntil: null,
      deferredReveal: false,
      deferredRevealReason: null,
    });
  });

  it('shows localized macOS protected-folder guidance once per folder kind', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      const event: AgentEvent = {
        type: 'tool_result_full',
        source: 'claude-code',
        data: {
          toolUseId: 'tool-1',
          fullText: `EPERM: operation not permitted, open '${protectedFolderFile('Desktop', 'blocked.txt')}'`,
        },
      };

      service.handleAgentEvent({ sessionId: 's1', agentKind: 'claude-code' }, event);
      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
      service.handleAgentEvent({ sessionId: 's2', agentKind: 'claude-code' }, event);
      await Promise.resolve();

      expect(mocks.showMessageBox).toHaveBeenCalledTimes(1);
      expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning',
        title: 'macOS folder access denied',
        message: 'Cindy cannot access your Desktop folder',
        buttons: ['Open System Settings', 'Cancel'],
      }));
      expect(mocks.openExternal).not.toHaveBeenCalled();
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('opens macOS folder settings from a guidance dialog attached to the main window', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const { AgentIslandService } = await import('../service.js');
      const mainWindow = { isDestroyed: () => false } as unknown as BrowserWindow;
      mocks.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
      const service = new AgentIslandService({
        getMainWindow: () => mainWindow,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: {
            toolUseId: 'tool-1',
            fullText: `EPERM: operation not permitted, open '${protectedFolderFile('Documents', 'blocked.txt')}'`,
            isError: true,
          },
        },
      );

      await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders',
      ));
      expect(mocks.showMessageBox).toHaveBeenCalledWith(
        mainWindow,
        expect.objectContaining({ message: 'Cindy cannot access your Documents folder' }),
      );
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('does not show protected-folder guidance for an explicitly successful tool result', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'codex' },
        {
          type: 'tool_result_full',
          source: 'codex',
          data: {
            toolUseId: 'tool-1',
            fullText: `Log excerpt: EPERM under '${protectedFolderFile('Desktop', 'blocked.txt')}'`,
            isError: false,
          },
        },
      );
      await Promise.resolve();

      expect(mocks.showMessageBox).not.toHaveBeenCalled();
      expect(mocks.openExternal).not.toHaveBeenCalled();
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('stays silent when the folder is readable, and still guides on a later real denial', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });
      const event: AgentEvent = {
        type: 'tool_result_full',
        source: 'claude-code',
        data: {
          toolUseId: 'tool-1',
          fullText: `EPERM: operation not permitted, open '${protectedFolderFile('Documents', 'blocked.txt')}'`,
        },
      };

      mocks.opendir.mockResolvedValue({ read: async () => null, close: async () => {} });
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'claude-code' }, event);
      await vi.waitFor(() => expect(mocks.opendir).toHaveBeenCalledTimes(1));
      expect(mocks.showMessageBox).not.toHaveBeenCalled();

      await new Promise((resolve) => setImmediate(resolve));

      mocks.opendir.mockRejectedValue(tccDeniedError());
      service.handleAgentEvent({ sessionId: 's2', agentKind: 'claude-code' }, event);
      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('shows macOS folder guidance for CLI Operation not permitted output and skips ordinary Permission denied', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: {
            toolUseId: 'tool-perm-denied',
            fullText: `cat: ${protectedFolderFile('Desktop', 'secret.txt')}: Permission denied`,
            isError: true,
          },
        },
      );
      await Promise.resolve();
      expect(mocks.opendir).not.toHaveBeenCalled();
      expect(mocks.showMessageBox).not.toHaveBeenCalled();

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: {
            toolUseId: 'tool-cli-eperm',
            fullText: `ls: ${path.join(homedir(), 'Desktop')}: Operation not permitted`,
            isError: true,
          },
        },
      );

      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
      expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        message: 'Cindy cannot access your Desktop folder',
      }));
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('guides for Documents when Desktop is readable and precedes the Documents EPERM line or shares an EPERM output', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const desktopDir = path.join(homedir(), 'Desktop');
    const documentsDir = path.join(homedir(), 'Documents');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });
      mocks.opendir.mockImplementation(async (dirPath: unknown) => {
        if (dirPath === documentsDir) throw tccDeniedError();
        return { read: async () => null, close: async () => {} };
      });

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: {
            toolUseId: 'tool-mixed-lines',
            fullText: `Scanning ${desktopDir}:\nEPERM: operation not permitted, scandir '${documentsDir}'`,
            isError: true,
          },
        },
      );

      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
      expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        message: 'Cindy cannot access your Documents folder',
      }));
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('guides for an adjacent-line denied folder when the folder on the EPERM line itself is readable', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const desktopDir = path.join(homedir(), 'Desktop');
    const documentsDir = path.join(homedir(), 'Documents');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });
      mocks.opendir.mockImplementation(async (dirPath: unknown) => {
        if (dirPath === desktopDir) throw tccDeniedError();
        return { read: async () => null, close: async () => {} };
      });

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: {
            toolUseId: 'tool-adjacent-line-fallback',
            fullText: `copy from '${path.join(desktopDir, 'a')}'\n  to '${path.join(documentsDir, 'b')}': Operation not permitted`,
            isError: true,
          },
        },
      );

      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
      expect(mocks.opendir).toHaveBeenCalledWith(documentsDir, { bufferSize: 1 });
      expect(mocks.opendir).toHaveBeenCalledWith(desktopDir, { bufferSize: 1 });
      expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        message: 'Cindy cannot access your Desktop folder',
      }));
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('continues probing remaining protected folder candidates when the first candidate is readable', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const desktopDir = path.join(homedir(), 'Desktop');
    const documentsDir = path.join(homedir(), 'Documents');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });
      mocks.opendir.mockImplementation(async (dirPath: unknown) => {
        if (dirPath === documentsDir) throw tccDeniedError();
        return { read: async () => null, close: async () => {} };
      });

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: {
            toolUseId: 'tool-multi-candidate',
            fullText: `ls: ${desktopDir}: Operation not permitted\nls: ${documentsDir}: Operation not permitted`,
            isError: true,
          },
        },
      );

      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
      expect(mocks.opendir).toHaveBeenCalledWith(desktopDir, { bufferSize: 1 });
      expect(mocks.opendir).toHaveBeenCalledWith(documentsDir, { bufferSize: 1 });
      expect(mocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        message: 'Cindy cannot access your Documents folder',
      }));
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('guides only once for Desktop when both Desktop and Documents are denied, then guides for Documents when repeated', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const desktopDir = path.join(homedir(), 'Desktop');
    const documentsDir = path.join(homedir(), 'Documents');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });
      mocks.opendir.mockImplementation(async (dirPath: unknown) => {
        if (dirPath === desktopDir || dirPath === documentsDir) throw tccDeniedError();
        return { read: async () => null, close: async () => {} };
      });
      const fullText = `ls: ${desktopDir}: Operation not permitted\nls: ${documentsDir}: Operation not permitted`;

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: { toolUseId: 'tool-both-denied-1', fullText, isError: true },
        },
      );

      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
      expect(mocks.showMessageBox).toHaveBeenNthCalledWith(1, expect.objectContaining({
        message: 'Cindy cannot access your Desktop folder',
      }));

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: { toolUseId: 'tool-both-denied-2', fullText, isError: true },
        },
      );

      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(2));
      expect(mocks.showMessageBox).toHaveBeenNthCalledWith(2, expect.objectContaining({
        message: 'Cindy cannot access your Documents folder',
      }));
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('does not show macOS protected-folder guidance on other platforms', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    try {
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish: vi.fn(() => true) },
      });

      service.handleAgentEvent(
        { sessionId: 's1', agentKind: 'claude-code' },
        {
          type: 'tool_result_full',
          source: 'claude-code',
          data: {
            toolUseId: 'tool-1',
            fullText: `EPERM: operation not permitted, open '${protectedFolderFile('Desktop', 'blocked.txt')}'`,
            isError: true,
          },
        },
      );
      await Promise.resolve();

      expect(mocks.showMessageBox).not.toHaveBeenCalled();
      expect(mocks.openExternal).not.toHaveBeenCalled();
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('clears unread completion attention when focused windows report visible sessions', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();

    service.handleUserPrompt({ sessionId: 'lead-session', agentKind: 'codex' }, 'lead prompt');
    service.handleUserPrompt({ sessionId: 'worker-session', agentKind: 'codex' }, 'worker prompt');
    service.handleAgentEvent({ sessionId: 'lead-session', agentKind: 'codex' }, doneEvent());
    service.handleAgentEvent({ sessionId: 'worker-session', agentKind: 'codex' }, doneEvent());

    expect(publish.mock.calls.at(-1)?.[0].pillSnapshot).toMatchObject({
      unreadCompletedCount: 2,
    });

    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
    } as unknown as BrowserWindow;
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      ['lead-session', 'worker-session'],
    );

    const lastState = publish.mock.calls.at(-1)?.[0];
    expect(lastState?.pillSnapshot).toMatchObject({
      unreadCompletedCount: 0,
      deferredRevealCount: 0,
    });
    expect(lastState?.sessions.some((session) => (
      session.sessionId === 'lead-session' || session.sessionId === 'worker-session'
    ))).toBe(false);
  });

  it('clears stale visible sessions before applying app focus', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
    } as unknown as BrowserWindow;
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);

    service.setAppFocused(true);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      'previous-session',
    );
    service.setAppFocused(false);
    service.handleAgentEvent({ sessionId: 'previous-session', agentKind: 'codex' }, doneEvent());

    service.setAppFocused(true);

    const lastState = publish.mock.calls.at(-1)?.[0];
    expect(lastState).toMatchObject({
      mode: 'expanded',
      displayPolicy: 'transient',
      displaySurface: 'completionCard',
      currentSessionId: 'previous-session',
      smartSuppressed: false,
    });
    expect(lastState?.pillSnapshot).toMatchObject({
      unreadCompletedCount: 1,
      deferredRevealCount: 0,
    });
    const state = (
      service as unknown as {
        state: {
          visibleSessionId: string | null;
          visibleSessionIds: Set<string>;
        };
      }
    ).state;
    expect(state.visibleSessionId).toBeNull();
    expect(Array.from(state.visibleSessionIds)).toEqual([]);
  });

  it('restores main window focus after runtime reset before visible-session suppression', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const suspend = vi.fn();
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
      isMinimizable: () => true,
    } as unknown as BrowserWindow;
    markAppContentWindow(focusedWindow);
    mocks.browserWindowGetAllWindows.mockReturnValue([focusedWindow]);
    const service = new AgentIslandService({
      getMainWindow: () => focusedWindow,
      nativeHost: { failed: false, publish, suspend },
    });
    service.registerIpc();
    syncEnabledForTest(service, publish);
    service.setAppFocused(true);

    service.resetRuntimeState();
    publish.mockClear();
    service.setEnabled(true);

    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      appFocused: true,
      displayPolicy: 'closed',
    });

    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      'visible-session',
    );
    service.handleAgentEvent({ sessionId: 'visible-session', agentKind: 'codex' }, doneEvent());

    const lastState = publish.mock.calls.at(-1)?.[0];
    expect(lastState).toMatchObject({
      mode: 'compact',
      currentSessionId: 'visible-session',
      smartSuppressed: false,
    });
    expect(lastState?.pillSnapshot).toMatchObject({
      unreadCompletedCount: 0,
      deferredRevealCount: 0,
    });
  });

  it('clears runtime sessions and suspends the native helper on reset', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const suspend = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, suspend },
    });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    expect((
      service as unknown as { state: { sessions: Map<string, unknown> } }
    ).state.sessions.size).toBe(1);

    service.resetRuntimeState();

    const state = (
      service as unknown as {
        state: {
          sessions: Map<string, unknown>;
          visibleSessionId: string | null;
          visibleSessionIds: Set<string>;
        };
      }
    ).state;
    expect(state.sessions.size).toBe(0);
    expect(state.visibleSessionId).toBeNull();
    expect(Array.from(state.visibleSessionIds)).toEqual([]);
    expect(suspend).toHaveBeenCalledTimes(1);

    publish.mockClear();
    service.setEnabled(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0].sessions).toEqual([]);
  });

  it('publishes sound settings and previews selected sounds through native helper', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    const settings: AgentIslandSoundSettings = {
      enabled: true,
      volume: 0.58,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: { type: 'builtin', id: 'none' },
        complete: customSound('complete.wav'),
      },
    };

    await registeredIpcHandler(AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL)(null, settings);

    expect(publish.mock.calls.at(-1)?.[0].soundSettings).toEqual(settings);

    await registeredIpcHandler(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL)(null, 'none');
    await registeredIpcHandler(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL)(null, 'not-a-sound');
    await registeredIpcHandler(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL)(null, 'startup-chime');
    await registeredIpcHandler(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL)(null, {
      type: 'custom',
      path: '/tmp/agent-island.wav',
      name: 'agent-island.wav',
    });

    expect(playSound).toHaveBeenCalledTimes(2);
    expect(playSound).toHaveBeenNthCalledWith(1, { type: 'builtin', id: 'startup-chime' }, 0.58);
    expect(playSound).toHaveBeenNthCalledWith(2, {
      type: 'custom',
      path: '/tmp/agent-island.wav',
      name: 'agent-island.wav',
    }, 0.58);
  });

  it('previews built-in and local sounds at the configured volume in island and live-only modes', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice, volume: number) => boolean>(() => true);
    const playSoundWithoutHelper = vi.fn<(sound: AgentIslandSoundChoice, volume: number) => void>();
    const liveActivity = { sync: vi.fn(), ownsAlerts: () => true, setEnabled: vi.fn(), isSupported: () => true };
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound, suspend: () => undefined },
      liveActivity: liveActivity as unknown as AgentIslandLiveActivity,
      playSoundWithoutHelper,
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    const settings: AgentIslandSoundSettings = {
      enabled: true,
      volume: 0.35,
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds },
    };
    await registeredIpcHandler(AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL)(null, settings);
    const preview = registeredIpcHandler(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL);
    const custom = { type: 'custom' as const, path: '/tmp/preview.wav', name: 'preview.wav' };

    await preview(null, { type: 'builtin', id: 'startup-chime' });
    await preview(null, custom);
    expect(playSound.mock.calls).toEqual([
      [{ type: 'builtin', id: 'startup-chime' }, 0.35],
      [custom, 0.35],
    ]);
    expect(playSoundWithoutHelper).not.toHaveBeenCalled();

    service.setEnabled(false);
    playSound.mockClear();
    await preview(null, { type: 'builtin', id: 'startup-chime' });
    await preview(null, custom);
    expect(playSoundWithoutHelper.mock.calls).toEqual([
      [{ type: 'builtin', id: 'startup-chime' }, 0.35],
      [custom, 0.35],
    ]);
    expect(playSound).not.toHaveBeenCalled();
  });

  it('uses the default 0.58 volume for sound settings saved without a volume', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState) => { void state; return true; });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice, volume: number) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    const legacy = {
      enabled: true,
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds },
    };
    await registeredIpcHandler(AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL)(null, legacy);
    expect(publish.mock.calls.at(-1)?.[0].soundSettings.volume).toBe(0.58);
    await registeredIpcHandler(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL)(null, 'startup-chime');
    expect(playSound).toHaveBeenCalledExactlyOnceWith({ type: 'builtin', id: 'startup-chime' }, 0.58);
  });

  it.each([false, true])('plays start, attention, complete and error sounds at the configured volume (liveOnly=%s)', async (liveOnly) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice, volume: number) => boolean>(() => true);
    const playSoundWithoutHelper = vi.fn<(sound: AgentIslandSoundChoice, volume: number) => void>();
    const liveActivity = { sync: vi.fn(), ownsAlerts: () => liveOnly, setEnabled: vi.fn(), isSupported: () => true };
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound, suspend: () => undefined },
      liveActivity: liveActivity as unknown as AgentIslandLiveActivity,
      playSoundWithoutHelper,
    });
    if (liveOnly) service.setEnabled(false);
    else syncEnabledForTest(service, publish);
    const sounds: Record<string, AgentIslandSoundChoice> = {
      start: { type: 'builtin', id: 'startup-chime' },
      attention: { type: 'custom', path: '/tmp/attention.wav', name: 'attention.wav' },
      complete: { type: 'builtin', id: 'gem-collect' },
      error: { type: 'custom', path: '/tmp/error.wav', name: 'error.wav' },
      select: { type: 'builtin', id: 'none' },
    };
    service.setSoundSettings({ enabled: true, volume: 0.4, sounds: sounds as AgentIslandSoundSettings['sounds'] });
    const target = liveOnly ? playSoundWithoutHelper : playSound;

    const startMeta = { sessionId: 'volume-start', agentKind: 'codex' as const };
    service.handleUserPrompt(startMeta, 'start');
    expect(target).toHaveBeenLastCalledWith(sounds.start, 0.4);

    target.mockClear();
    const attentionMeta = { sessionId: 'volume-attention', agentKind: 'codex' as const };
    service.handleUserPrompt(attentionMeta, 'attention');
    target.mockClear();
    handleInteractionRequestForTest(service, attentionMeta, {
      kind: 'permission', requestId: 'volume-permission', toolName: 'Bash', input: { command: 'pwd' },
    });
    expect(target).toHaveBeenLastCalledWith(sounds.attention, 0.4);

    target.mockClear();
    const completeMeta = { sessionId: 'volume-complete', agentKind: 'codex' as const };
    service.handleUserPrompt(completeMeta, 'complete');
    target.mockClear();
    service.handleAgentEvent(completeMeta, doneEvent());
    expect(target).toHaveBeenLastCalledWith(sounds.complete, 0.4);

    target.mockClear();
    const errorMeta = { sessionId: 'volume-error', agentKind: 'codex' as const };
    service.handleUserPrompt(errorMeta, 'error');
    target.mockClear();
    service.handleAgentEvent(errorMeta, terminalErrorEvent('failed'));
    expect(target).toHaveBeenLastCalledWith(sounds.error, 0.4);
    expect(target).toHaveBeenCalledTimes(1);
    if (liveOnly) expect(playSound).not.toHaveBeenCalled();
    else expect(playSoundWithoutHelper).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'zero volume', enabled: true, volume: 0, complete: customSound('complete.wav'), silenced: [true, true, true] },
    { name: 'disabled master switch', enabled: false, volume: 0.5, complete: customSound('complete.wav'), silenced: [false, false, false] },
    { name: 'silent event choice', enabled: true, volume: 0.5, complete: { type: 'builtin' as const, id: 'none' as const }, silenced: [false, true, true] },
  ].flatMap(spec => [false, true].map(liveOnly => ({ ...spec, liveOnly }))))('keeps alerts silent for $name (liveOnly=$liveOnly)', async ({ enabled, volume, complete, silenced, liveOnly }) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice, volume: number) => boolean>(() => true);
    const playSoundWithoutHelper = vi.fn<(sound: AgentIslandSoundChoice, volume: number) => void>();
    const liveActivity = { sync: vi.fn(), ownsAlerts: () => liveOnly, setEnabled: vi.fn(), isSupported: () => true };
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound, suspend: () => undefined },
      liveActivity: liveActivity as unknown as AgentIslandLiveActivity,
      playSoundWithoutHelper,
    });
    if (liveOnly) service.setEnabled(false);
    else syncEnabledForTest(service, publish);
    service.registerIpc();
    service.setSoundSettings({
      enabled,
      volume,
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete },
    });
    service.handleUserPrompt({ sessionId: 'quiet-alert', agentKind: 'codex' }, 'run');
    playSound.mockClear();
    playSoundWithoutHelper.mockClear();
    service.handleAgentEvent({ sessionId: 'quiet-alert', agentKind: 'codex' }, doneEvent());
    expect(playSound).not.toHaveBeenCalled();
    expect(playSoundWithoutHelper).not.toHaveBeenCalled();
    expect([
      service.shouldSilenceTaskNotification('done'),
      service.shouldSilenceTaskNotification('needs-reply'),
      service.shouldSilenceTaskNotification('error'),
    ]).toEqual(silenced);
    if (volume === 0) {
      await registeredIpcHandler(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL)(null, 'startup-chime');
      expect(playSound).not.toHaveBeenCalled();
      expect(playSoundWithoutHelper).not.toHaveBeenCalled();
    }
  });

  it('accepts subtle reminders only from the app and preserves automatic cards when disabled', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState) => { void state; return true; });
    const service = new AgentIslandService({ getMainWindow: () => null,
      nativeHost: { failed: false, publish } });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    const set = registeredIpcHandler(AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL);
    expect(() => set({}, 'true')).toThrow('INVALID_PARAMS');
    mocks.assertTrustedAppRendererEvent.mockImplementationOnce(() => { throw new Error('[PERMISSION_DENIED] Untrusted renderer'); });
    expect(() => set({}, true)).toThrow('PERMISSION_DENIED');
    set({}, true);
    service.handleAgentEvent({ sessionId: 'subtle' }, doneEvent());
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'compact', compactReminder: { phase: 'completed' } });
    set({}, false);
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'expanded', displaySurface: 'completionCard' });
    expect(publish.mock.calls.at(-1)?.[0].compactReminder).toBeUndefined();
  });

  it.each([false, true])('keeps completion sound after dismissing another task (subtle=%s)', async (subtle) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState) => { void state; return true; });
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({ getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound } });
      syncEnabledForTest(service, publish);
      service.registerIpc();
      service.setSoundSettings({ volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume, enabled: true, sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete: customSound('complete.wav'),
      } });
      handleInteractionRequestForTest(service, { sessionId: 'waiting' }, {
        kind: 'permission', requestId: 'p', toolName: 'Bash', input: { command: 'pwd' },
      });
      vi.setSystemTime(2_000);
      (service as unknown as { handleOutsideClick(): void }).handleOutsideClick();
      expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'compact', smartSuppressed: true });
      registeredIpcHandler(AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL)({}, subtle);
      playSound.mockClear();

      service.handleAgentEvent({ sessionId: 'done' }, doneEvent());
      expect(playSound).toHaveBeenCalledExactlyOnceWith(customSound('complete.wav'), 0.58);
      expect(publish.mock.calls.at(-1)?.[0].mode).toBe(subtle ? 'compact' : 'expanded');
      registeredIpcHandler(AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL)({}, subtle);
      expect(playSound).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes the selected mascot skin through native state', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();

    await registeredIpcHandler(AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL)(null, 'tarara');

    expect(publish.mock.calls.at(-1)?.[0].mascotSkin).toBe('tarara');
  });

  it('plays configured sounds for task start and completion transitions', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });
    playSound.mockClear();

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

    expect(playSound).toHaveBeenNthCalledWith(1, customSound('start.wav'), 0.58);
    expect(playSound).toHaveBeenNthCalledWith(2, customSound('complete.wav'), 0.58);
  });

  it('keeps event sounds and owns routine alerts when only the Live Activity is on', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const playSoundWithoutHelper = vi.fn<(sound: AgentIslandSoundChoice) => void>();
    const liveActivity = { sync: vi.fn(), ownsAlerts: () => true, setEnabled: vi.fn(), isSupported: () => true };
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound, suspend: () => undefined },
      liveActivity: liveActivity as unknown as AgentIslandLiveActivity,
      playSoundWithoutHelper,
    });
    service.setEnabled(false);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, start: customSound('start.wav'), complete: customSound('complete.wav') },
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

    expect(liveActivity.sync).toHaveBeenLastCalledWith(expect.objectContaining({ taskUrl: 'cindy://session/s1' }));
    expect(playSoundWithoutHelper.mock.calls).toEqual([[customSound('start.wav'), 0.58], [customSound('complete.wav'), 0.58]]);
    expect(playSound).not.toHaveBeenCalled();
    expect([service.ownsTaskAlert('done'), service.ownsTaskAlert('needs-reply'), service.ownsTaskAlert('error')])
      .toEqual([true, true, false]);
    liveActivity.sync.mockClear();
    service.resetRuntimeState();
    expect(liveActivity.sync).toHaveBeenCalledWith(null);
  });

  it.each(['configured', 'none', 'disabled'].flatMap(choice =>
    [false, true].map(liveOnly => ({ choice, liveOnly }))))('keeps task alert ownership independent of event sound settings (%j)', async ({ choice, liveOnly }) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn(() => true);
    let liveOwnsAlerts = liveOnly;
    const liveActivity = { sync: vi.fn(), ownsAlerts: () => liveOwnsAlerts };
    const service = new AgentIslandService({ getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      liveActivity: liveActivity as unknown as AgentIslandLiveActivity,
      playSoundWithoutHelper: playSound,
    });
    service.setEnabled(!liveOnly);
    service.setSoundSettings({ volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume, enabled: choice !== 'disabled', sounds: {
      ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
      complete: choice === 'none' ? { type: 'builtin', id: 'none' } : customSound('complete.wav'),
    } });
    service.handleUserPrompt({ sessionId: 'sound-policy', agentKind: 'codex' }, 'run');
    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'sound-policy', agentKind: 'codex' }, doneEvent());
    expect(playSound.mock.calls.length > 0).toBe(choice === 'configured');
    expect(service.shouldSilenceTaskNotification('done')).toBe(choice === 'configured');
    expect(service.ownsTaskAlert('done')).toBe(true);
    expect(service.ownsTaskAlert('needs-reply')).toBe(true);
    expect(service.ownsTaskAlert('error')).toBe(!liveOnly);
    expect(service.shouldSilenceTaskNotification('needs-reply')).toBe(choice !== 'disabled');
    expect(service.shouldSilenceTaskNotification('error')).toBe(choice !== 'disabled');
    liveOwnsAlerts = false;
    service.setEnabled(false);
    expect(service.shouldSilenceTaskNotification('done')).toBe(false);
    expect(service.ownsTaskAlert('done')).toBe(false);
  });

  it('plays the start sound on user prompt without waiting for an isRunning status event', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
      },
    });
    playSound.mockClear();

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(playSound).toHaveBeenCalledWith(customSound('start.wav'), 0.58);
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 's1',
      phase: 'running',
    });
  });

  it('keeps the first rollback snapshot when the same clientId is previewed again', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 's1', agentKind: 'codex' as const };

    service.handleUserPrompt(meta, 'first preview', { clientId: 'c1' });
    playSound.mockClear();
    service.handleUserPrompt(meta, 'persist preview', { clientId: 'c1' });
    expect(playSound).not.toHaveBeenCalled();
    service.rollbackUserPrompt(meta.sessionId, 'c1');

    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
  });

  it('does not rewind another session reveal when rolling back a blocked preview', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);

    service.handleUserPrompt({ sessionId: 'session-a', agentKind: 'codex' }, 'task a', {
      clientId: 'client-a',
    });
    service.handleUserPrompt({ sessionId: 'session-b', agentKind: 'codex' }, 'task b', {
      clientId: 'client-b',
    });
    service.rollbackUserPrompt('session-a', 'client-a');

    const sessionIds = (publish.mock.calls.at(-1)?.[0].sessions ?? []).map(
      (session) => session.sessionId,
    );
    expect(sessionIds).toContain('session-b');
    expect(sessionIds).not.toContain('session-a');
  });

  it('restores the same session completion reveal after a blocked follow-up preview', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setAppFocused(false);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      displaySurface: 'completionCard',
      currentSessionId: 's1',
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'follow up', {
      clientId: 'follow',
    });
    service.rollbackUserPrompt('s1', 'follow');

    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      displaySurface: 'completionCard',
      currentSessionId: 's1',
    });
  });

  it.each([
    { name: 'the card being answered', askedAgain: false },
    { name: 'an older withdrawn card before a new card is answered', askedAgain: true },
  ])('does not bring back $name when the first send attempt is rolled back', async ({ askedAgain }) => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    const meta = { sessionId: 's1', agentKind: 'claude-code' };
    const ask = (requestId: string) => handleInteractionRequestForTest(service, meta, {
      kind: 'ask_user_question', requestId, questions: [{ question: 'Same?' }], delivery: 'async',
    });

    service.handleUserPrompt(meta, 'start', { clientId: 'start' });
    service.commitUserPrompt(meta.sessionId, 'start');
    ask('first');
    service.handleAgentEvent(meta, doneEvent());
    expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({ phase: 'needs-interaction' });

    service.handleUserPrompt(meta, 'reply', { clientId: 'reply' });
    service.handleInteractionDismissed(meta.sessionId, 'first');
    service.rollbackUserPrompt(meta.sessionId, 'reply');
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.phase).not.toBe('needs-interaction');

    service.handleUserPrompt(meta, 'reply', { clientId: 'reply' });
    service.commitUserPrompt(meta.sessionId, 'reply');
    if (askedAgain) {
      ask('second');
      service.handleInteractionDismissed(meta.sessionId, 'second');
    }
    service.handleAgentEvent(meta, doneEvent());
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.phase).not.toBe('needs-interaction');
  });

  it('keeps a still-pending card waiting after the first send attempt is rolled back', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    const meta = { sessionId: 's1', agentKind: 'claude-code' };
    for (const requestId of ['first', 'second']) {
      handleInteractionRequestForTest(service, meta, {
        kind: 'ask_user_question', requestId, questions: [{ question: requestId }], delivery: 'async',
      });
    }
    service.handleAgentEvent(meta, doneEvent());

    service.handleUserPrompt(meta, 'reply', { clientId: 'reply' });
    service.handleInteractionDismissed(meta.sessionId, 'first');
    service.rollbackUserPrompt(meta.sessionId, 'reply');
    expect(service.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({
      phase: 'needs-interaction', interactionKind: 'ask_user_question',
    });

    service.handleInteractionDismissed(meta.sessionId, 'second');
    expect(service.getSessionActivitySnapshot(meta.sessionId)?.phase).not.toBe('needs-interaction');
  });

  it('removes user-stopped sessions and ignores provider completion tails without playing completion sound', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });

    service.handleUserPrompt({ sessionId: 'codex-stop', agentKind: 'codex' }, 'run tests');
    service.handleUserPrompt({ sessionId: 'claude-stop', agentKind: 'claude-code' }, 'run tests');
    handleInteractionRequestForTest(service,
      { sessionId: 'claude-stop', agentKind: 'claude-code' },
      { kind: 'permission', requestId: 'pending-stop', toolName: 'Bash', input: {} },
    );
    service.handleAgentEvent(
      { sessionId: 'claude-stop', agentKind: 'claude-code' },
      { type: 'tool_use', source: 'claude-code', data: { id: 'pending-stop', name: 'Bash', input: {} } },
    );
    expect(service.getSessionActivitySnapshot('claude-stop')?.phase).toBe('needs-interaction');
    playSound.mockClear();

    service.handleSessionStopped('codex-stop');
    service.handleAgentEvent(
      { sessionId: 'codex-stop', agentKind: 'codex' },
      cancelledDoneEvent(),
    );
    service.handleSessionStopped('claude-stop');
    service.handleAgentEvent(
      { sessionId: 'claude-stop', agentKind: 'claude-code' },
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );
    service.handleAgentEvent(
      { sessionId: 'claude-stop', agentKind: 'claude-code' },
      { type: 'done', source: 'claude-code', data: { reason: 'turn_interrupted' } },
    );

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);

    service.handleUserPrompt({ sessionId: 'claude-stop', agentKind: 'claude-code' }, 'run again');
    service.handleAgentEvent(
      { sessionId: 'claude-stop', agentKind: 'claude-code' },
      { type: 'status', source: 'claude-code', data: { isRunning: true, status: 'Thinking...' } },
    );
    service.handleAgentEvent(
      { sessionId: 'claude-stop', agentKind: 'claude-code' },
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );

    expect(playSound).not.toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    service.handleAgentEvent({ sessionId: 'claude-stop', agentKind: 'claude-code' }, doneEvent());
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 'claude-stop',
      phase: 'completed',
    });
  });

  it('removes a cancelled run that has no explicit Stop boundary', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });
    const meta = { sessionId: 'codex-permission-tighten', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'run tests');
    playSound.mockClear();

    service.handleAgentEvent(meta, cancelledDoneEvent());

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
  });

  it('keeps a replacement turn running while ordinary completion tails from the stopped turn drain', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });
    const meta = { sessionId: 'claude-replacement', agentKind: 'claude-code' as const };
    service.handleUserPrompt(meta, 'first turn');
    service.handleSessionStopped(meta.sessionId);
    service.handleUserPrompt(meta, 'replacement turn');
    playSound.mockClear();

    service.handleAgentEvent(
      meta,
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );
    service.handleAgentEvent(
      meta,
      { type: 'done', source: 'claude-code', data: { reason: 'turn_interrupted' } },
    );

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: meta.sessionId,
      phase: 'running',
    });

    service.handleAgentEvent(
      meta,
      { type: 'status', source: 'claude-code', data: { isRunning: true, status: 'Thinking...' } },
    );
    service.handleAgentEvent(
      meta,
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );

    expect(playSound).not.toHaveBeenCalled();
    service.handleAgentEvent(meta, doneEvent());
    expect(playSound).toHaveBeenCalledTimes(1);
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: meta.sessionId,
      phase: 'completed',
    });
  });

  it('uses the same replacement boundary when auto-resume withheld the old error', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        complete: customSound('complete.wav'),
      },
    });
    const meta = { sessionId: 'auto-resume-replacement', agentKind: 'claude-code' as const };
    service.handleUserPrompt(meta, 'first turn');
    service.handleUserPrompt(meta, 'continue automatically', {
      clientId: 'auto-retry-1',
      replacesCurrentTurn: true,
    });
    service.handleUserPromptDispatching(meta.sessionId);
    playSound.mockClear();

    service.handleAgentEvent(
      meta,
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );
    service.handleAgentEvent(
      meta,
      { type: 'done', source: 'claude-code', data: { reason: 'turn_interrupted' } },
    );

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: meta.sessionId,
      phase: 'running',
    });

    service.handleAgentEvent(
      meta,
      { type: 'status', source: 'claude-code', data: { isRunning: true, status: 'Thinking...' } },
    );
    service.handleAgentEvent(
      meta,
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );

    expect(playSound).not.toHaveBeenCalled();
    service.handleAgentEvent(meta, doneEvent());
    expect(playSound).toHaveBeenCalledTimes(1);
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
  });

  it('accepts replacement-turn interaction requests before its running status arrives', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    const resolver = vi.fn(() => true);
    const meta = { sessionId: 'replacement-interaction', agentKind: 'claude-code' as const };
    syncEnabledForTest(service, publish);
    service.setPermissionResolver(resolver);
    service.handleUserPrompt(meta, 'first turn');
    service.handleSessionStopped(meta.sessionId);
    service.handleUserPrompt(meta, 'replacement turn');
    service.handleUserPromptDispatching(meta.sessionId);

    handleInteractionRequestForTest(service,
      meta,
      {
        kind: 'permission',
        requestId: 'replacement-request',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
      },
    );

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: meta.sessionId,
      phase: 'needs-interaction',
      permissionAction: { requestId: 'replacement-request' },
    });

    service.handlePermissionAction({ requestId: 'replacement-request', action: 'allow' });

    expect(resolver).toHaveBeenCalledWith('replacement-request', {
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: undefined,
    });
  });

  it('rejects an interaction captured before the Stop and replacement prompt boundary', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    const resolver = vi.fn(() => true);
    const meta = { sessionId: 'stale-interaction', agentKind: 'claude-code' as const };
    syncEnabledForTest(service, publish);
    service.setPermissionResolver(resolver);
    service.handleUserPrompt(meta, 'first turn');
    const staleInteractionEpoch = service.captureInteractionEpoch(meta.sessionId);
    service.handleSessionStopped(meta.sessionId);
    service.handleUserPrompt(meta, 'replacement turn');

    service.handleInteractionRequest(
      meta,
      {
        kind: 'permission',
        requestId: 'stale-request',
        toolName: 'Bash',
        input: { command: 'rm -rf build' },
      },
      staleInteractionEpoch,
    );

    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: meta.sessionId,
      phase: 'running',
      permissionAction: null,
    });

    service.handlePermissionAction({ requestId: 'stale-request', action: 'allow' });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('rejects an old interaction that enters after replacement preview but before dispatch', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    const meta = { sessionId: 'preview-race-interaction', agentKind: 'claude-code' as const };
    syncEnabledForTest(service, publish);
    service.handleUserPrompt(meta, 'first turn');
    service.handleSessionStopped(meta.sessionId);
    service.handleUserPrompt(meta, 'replacement turn');

    const staleEpoch = service.captureInteractionEpoch(meta.sessionId);
    expect(service.isInteractionCurrent(meta.sessionId, staleEpoch)).toBe(false);

    service.handleUserPromptDispatching(meta.sessionId);
    expect(service.isInteractionCurrent(meta.sessionId, staleEpoch)).toBe(false);
    expect(service.isInteractionCurrent(
      meta.sessionId,
      service.captureInteractionEpoch(meta.sessionId),
    )).toBe(true);
  });

  it('restores stop-tail suppression when a replacement prompt preview rolls back', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });
    const meta = { sessionId: 'rollback-stop', agentKind: 'claude-code' as const };
    service.handleUserPrompt(meta, 'run tests');
    service.handleSessionStopped(meta.sessionId);
    const stoppedInteractionEpoch = service.captureInteractionEpoch(meta.sessionId);
    playSound.mockClear();

    service.handleUserPrompt(meta, 'retry', { clientId: 'retry-client' });
    service.rollbackUserPrompt(meta.sessionId, 'retry-client');
    expect(service.captureInteractionEpoch(meta.sessionId)).toBe(stoppedInteractionEpoch);
    service.handleAgentEvent(
      meta,
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
  });

  it('ignores a stale cancelled terminal event before a replacement turn dispatches', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });
    const meta = { sessionId: 'codex-stop', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'run tests');
    service.handleAgentEvent(meta, {
      type: 'status',
      source: 'codex',
      data: { isRunning: true, status: 'Generating...', turnId: 'turn-stopped' },
    });
    service.handleSessionStopped(meta.sessionId, 'turn-stopped');
    service.handleUserPrompt(meta, 'replacement turn');
    playSound.mockClear();

    service.handleAgentEvent(meta, cancelledDoneEvent('turn-stopped'));

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: meta.sessionId,
      phase: 'running',
    });
  });

  it('ignores an identified stopped-turn cancellation after the replacement is running', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 'codex-running-replacement', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'first turn');
    service.handleAgentEvent(meta, {
      type: 'status',
      source: 'codex',
      data: { isRunning: true, status: 'Generating...', turnId: 'turn-stopped' },
    });
    service.handleSessionStopped(meta.sessionId, 'turn-stopped');
    service.handleUserPrompt(meta, 'replacement turn');
    service.handleUserPromptDispatching(meta.sessionId);
    service.handleAgentEvent(meta, {
      type: 'status',
      source: 'codex',
      data: { isRunning: true, status: 'Generating...', turnId: 'turn-replacement' },
    });
    playSound.mockClear();

    service.handleAgentEvent(meta, cancelledDoneEvent('turn-stopped'));

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: meta.sessionId,
      phase: 'running',
    });
  });

  it('removes a replacement turn cancelled after its vendor dispatch boundary', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 'codex-replacement-cancelled', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'first turn');
    service.handleAgentEvent(meta, {
      type: 'status',
      source: 'codex',
      data: { isRunning: true, status: 'Generating...', turnId: 'turn-stopped' },
    });
    service.handleSessionStopped(meta.sessionId, 'turn-stopped');
    service.handleUserPrompt(meta, 'replacement turn');
    service.handleUserPromptDispatching(meta.sessionId);
    playSound.mockClear();

    service.handleAgentEvent(meta, cancelledDoneEvent('turn-replacement'));

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
  });

  it('clears an older provider turn id when a later stop cannot identify its turn', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 'codex-stop-without-turn-id', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'first turn');
    service.handleSessionStopped(meta.sessionId, 'turn-from-earlier-stop');
    service.handleSessionStopped(meta.sessionId);
    service.handleUserPrompt(meta, 'replacement turn');
    service.handleUserPromptDispatching(meta.sessionId);
    playSound.mockClear();

    service.handleAgentEvent(meta, cancelledDoneEvent('turn-from-earlier-stop'));

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions).toEqual([]);
  });

  it('clears silenced-run bookkeeping when a session is stopped', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
      },
    });
    const meta = { sessionId: 'silenced-stop', agentKind: 'claude-code' as const };
    service.handleScheduleEvent({
      type: 'silenced',
      scheduleId: 'schedule-1',
      runId: 'run-1',
      sessionId: meta.sessionId,
    });
    service.handleUserPrompt(meta, 'scheduled run');
    service.handleSessionStopped(meta.sessionId);
    playSound.mockClear();

    service.handleUserPrompt(meta, 'manual replacement');

    expect(playSound).toHaveBeenCalledWith(customSound('start.wav'), 0.58);
  });

  it('plays the completion sound when the completed visible session is smart-suppressed', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });
    service.setAppFocused(true);
    service.registerIpc();
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
    } as unknown as BrowserWindow;
    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      's1',
    );
    playSound.mockClear();

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

    expect(playSound).toHaveBeenNthCalledWith(1, customSound('start.wav'), 0.58);
    expect(playSound).toHaveBeenNthCalledWith(2, customSound('complete.wav'), 0.58);
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 's1',
      phase: 'completed',
      attention: false,
    });
  });

  it('keeps an unplanned remote daemon close in error and does not play completion sound', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const isPlannedRemoteDaemonClose = vi.fn(() => false);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      isPlannedRemoteDaemonClose,
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        error: customSound('error.wav'),
        complete: customSound('complete.wav'),
      },
    });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'claude-code' }, 'run tests');
    playSound.mockClear();

    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'claude-code' },
      terminalErrorEvent('remote daemon closed', REMOTE_DAEMON_CLOSED_REASON),
    );
    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'claude-code' },
      { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } },
    );
    service.handleAgentEvent(
      { sessionId: 's1', agentKind: 'claude-code' },
      doneEvent(),
    );

    expect(playSound).toHaveBeenCalledTimes(1);
    expect(playSound).toHaveBeenCalledWith(customSound('error.wav'), 0.58);
    expect(isPlannedRemoteDaemonClose).toHaveBeenCalledWith('s1');
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 's1',
      phase: 'error',
      detail: 'remote daemon closed',
    });
  });

  it('allows a remote daemon close inside the upgrade window to converge to completed', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const isPlannedRemoteDaemonClose = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
      isPlannedRemoteDaemonClose,
    });
    syncEnabledForTest(service, publish);

    service.handleAgentEvent(
      { sessionId: 'upgrade', agentKind: 'claude-code' },
      terminalErrorEvent('remote daemon closed', REMOTE_DAEMON_CLOSED_REASON),
    );
    service.handleAgentEvent(
      { sessionId: 'upgrade', agentKind: 'claude-code' },
      { type: 'done', source: 'claude-code', data: { reason: REMOTE_DAEMON_CLOSED_REASON } },
    );

    expect(isPlannedRemoteDaemonClose).toHaveBeenCalledWith('upgrade');
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 'upgrade',
      phase: 'completed',
    });
  });

  it('keeps a successful remote auth retry transient until its replacement turn starts', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void state;
        void frameOrFrames;
        return true;
      });
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound },
      });
      syncEnabledForTest(service, publish);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: {
          ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
          error: customSound('error.wav'),
          complete: customSound('complete.wav'),
        },
      });
      const meta = { sessionId: 'remote-auth', agentKind: 'claude-code' };
      service.handleUserPrompt(meta, 'retry me');
      playSound.mockClear();
      publish.mockClear();

      service.deferRemoteAuthRetryError(meta, authenticationErrorEvent());
      service.handleAgentEvent(meta, {
        type: 'status',
        source: 'claude-code',
        data: { isRunning: false, status: 'Done' },
      });
      service.handleAgentEvent(meta, doneEvent());

      expect(playSound).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();

      service.handleAgentEvent(meta, {
        type: 'status',
        source: 'claude-code',
        data: { isRunning: true, status: 'Working' },
      });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(playSound).not.toHaveBeenCalled();
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
        sessionId: 'remote-auth',
        phase: 'running',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a deferred remote auth error when the retry fails', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        error: customSound('error.wav'),
      },
    });
    const meta = { sessionId: 'remote-auth-failed', agentKind: 'claude-code' };
    service.handleUserPrompt(meta, 'retry me');
    playSound.mockClear();

    service.deferRemoteAuthRetryError(meta, authenticationErrorEvent('invalid api key'));
    service.handleAgentEvent(meta, doneEvent());

    expect(service.reconcileSessionIdle(meta.sessionId)).toBe(false);
    expect(service.resolveDeferredRemoteAuthRetryError(meta.sessionId)).toBe(true);
    expect(service.resolveDeferredRemoteAuthRetryError(meta.sessionId)).toBe(false);
    expect(playSound).toHaveBeenCalledTimes(1);
    expect(playSound).toHaveBeenCalledWith(customSound('error.wav'), 0.58);
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 'remote-auth-failed',
      phase: 'error',
      detail: 'invalid api key',
    });
  });

  it('falls back to the deferred remote auth error when no renderer reports an outcome', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void state;
        void frameOrFrames;
        return true;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      const meta = { sessionId: 'background-auth', agentKind: 'claude-code' };
      service.handleUserPrompt(meta, 'retry me');
      publish.mockClear();

      service.deferRemoteAuthRetryError(meta, authenticationErrorEvent('background 401'));
      service.handleAgentEvent(meta, doneEvent());
      expect(service.reconcileSessionIdle(meta.sessionId)).toBe(false);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
        sessionId: 'background-auth',
        phase: 'running',
      });

      await vi.advanceTimersByTimeAsync(1);
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
        sessionId: 'background-auth',
        phase: 'error',
        detail: 'background 401',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not play task start sound for a silent scheduler run', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
      },
    });
    playSound.mockClear();

    service.handleScheduleEvent({
      type: 'silenced',
      scheduleId: 'schedule-1',
      runId: 'run-1',
      sessionId: 's1',
    });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');

    expect(playSound).not.toHaveBeenCalled();
  });

  it('does not play deferred transition sounds for events that completed while disabled', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const suspend = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound, suspend },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    expect(playSound).toHaveBeenCalledWith(customSound('start.wav'), 0.58);
    playSound.mockClear();

    service.setEnabled(false);
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    service.setEnabled(true);

    expect(playSound).not.toHaveBeenCalled();
  });

  it('defers completion reveal and sound until the session input queue drains', async () => {
    const { AgentIslandService } = await import('../service.js');
    let deferCompletion = true;
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void frameOrFrames;
      return state.visible;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    service.setCompletionDeferResolver(() => deferCompletion);
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
      },
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'first queued task');
    playSound.mockClear();
    publish.mockClear();

    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

    expect(playSound).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 's1',
      phase: 'running',
      attention: false,
    });

    deferCompletion = false;
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'final queued task');
    playSound.mockClear();

    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({
      sessionId: 's1',
      phase: 'completed',
      attention: true,
    });
  });

  it('keeps a deferred completion running for activity consumers until it is replayed', async () => {
    const { AgentIslandService } = await import('../service.js');
    let deferCompletion = true;
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void frameOrFrames;
      return state.visible;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const onSessionActivityChange = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      onSessionActivityChange,
    });
    service.setCompletionDeferResolver(() => deferCompletion);
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        complete: customSound('complete.wav'),
      },
    });

    service.handleUserPrompt({ sessionId: 'lead', agentKind: 'codex' }, 'split the work');
    service.handleAgentEvent({ sessionId: 'lead', agentKind: 'codex' }, doneEvent());
    playSound.mockClear();

    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'lead', phase: 'running', attention: false }),
    ]);

    service.notifyQueueEmptied('lead');
    expect(playSound).not.toHaveBeenCalled();

    deferCompletion = false;
    service.notifyQueueEmptied('lead');

    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'lead', phase: 'completed', attention: true }),
    ]);
  });

  it.each([
    ['still working', true, 'running'],
    ['stopped before the turn ended', false, 'completed'],
  ] as const)(
    'lets plugin engine work signalled before a deferred turn end show once the turn ends (%s)',
    async (_label, workingAfterTurnEnd, phase) => {
      const { AgentIslandService } = await import('../service.js');
      let deferCompletion = true;
      const publish = vi.fn((state: AgentIslandDisplayState) => state.visible);
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound },
      });
      service.setCompletionDeferResolver(() => deferCompletion);
      syncEnabledForTest(service, publish);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete: customSound('complete.wav') },
      });
      const meta = { sessionId: 'agy', agentKind: 'acp' };

      service.handleUserPrompt(meta, 'Play chapter one');
      service.handleAgentEvent(meta, doneEvent());
      service.setSessionBackgroundWork(meta, true);
      if (!workingAfterTurnEnd) service.setSessionBackgroundWork(meta, false);
      playSound.mockClear();

      deferCompletion = false;
      service.notifyQueueEmptied('agy');

      expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
      expect(service.getSessionActivitySnapshots()).toEqual([
        expect.objectContaining({ sessionId: 'agy', phase }),
      ]);
      if (!workingAfterTurnEnd) return;

      service.setSessionBackgroundWork(meta, false);
      expect(service.getSessionActivitySnapshots()).toEqual([
        expect.objectContaining({ sessionId: 'agy', phase: 'completed' }),
      ]);
    },
  );

  it.each([
    ['a silent IM turn end', (service: AgentIslandService, meta: { sessionId: string; agentKind: string }) => {
      const turnOrigin = { kind: 'user', surface: 'im' } as const;
      service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true }, turnOrigin });
      service.setSessionBackgroundWork(meta, true);
      service.handleAgentEvent(meta, { ...doneEvent(), turnOrigin });
    }],
    ['an input handoff dismissed after the turn end', (service: AgentIslandService, meta: { sessionId: string; agentKind: string }) => {
      service.handleUserPrompt(meta, 'Play chapter one');
      service.handlePluginSetupInteraction(meta.sessionId, 'handoff', 'Sign in', 'input_handoff');
      service.handleAgentEvent(meta, doneEvent());
      service.setSessionBackgroundWork(meta, true);
      service.handleInteractionDismissed(meta.sessionId, 'handoff');
    }],
  ] as const)('keeps held plugin engine work through %s', async (_label, release) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState) => state.visible);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 'agy', agentKind: 'acp' };

    release(service, meta);

    expect(service.getSessionActivitySnapshots()).toEqual([
      expect.objectContaining({ sessionId: 'agy', phase: 'running' }),
    ]);
    service.setSessionBackgroundWork(meta, false);
    expect(service.getSessionActivitySnapshots()).not.toContainEqual(
      expect.objectContaining({ sessionId: 'agy', phase: 'running' }),
    );
  });

  it('gives activity consumers the other-device tasks the island shows, without relaying them', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((_state: AgentIslandDisplayState, _frame: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => true);
    const onSessionActivityChange = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
      onSessionActivityChange,
    });
    syncEnabledForTest(service, publish);
    const remote = {
      sessionId: 'r1', deviceId: 'd1', deviceName: 'Studio', title: 'Remote task', workingDir: null,
      workspaceKind: null, agentKind: null, phase: 'running' as const, detail: 'Working',
    };

    service.handleUserPrompt({ sessionId: 'local', agentKind: 'codex' }, 'Work');
    service.setDeviceSessions([remote]);
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'local', phase: 'running' }),
      expect.objectContaining({ sessionId: 'r1', phase: 'running' }),
    ]);
    expect(service.getSessionActivitySnapshots().map((item) => item.sessionId)).toEqual(['local']);

    service.setDeviceSessions([{ ...remote, phase: 'completed' }]);
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toContainEqual(
      expect.objectContaining({ sessionId: 'r1', phase: 'completed', attention: true }),
    );

    service.setDeviceSessions([]);
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'local' }),
    ]);
    service.resetRuntimeState();
  });

  it.each([
    [false, 'user'], [true, 'user'], [false, 'scheduler'], [true, 'scheduler'],
  ] as const)('keeps direct IM completions quiet (headless=%s, kind=%s)', async (headless, kind) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn(() => true);
    const onSessionActivityChange = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless, publish, playSound },
      onSessionActivityChange,
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({ volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume, enabled: true, sounds: {
      ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
      complete: customSound('complete.wav'),
    } });
    const meta = { sessionId: 'im', agentKind: 'codex' as const };
    const turnOrigin = { kind, surface: 'im' } as const;
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true }, turnOrigin });
    service.setCompletionDeferResolver(() => true);
    playSound.mockClear();
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: false, status: 'Done' }, turnOrigin });
    service.handleAgentEvent(meta, { ...doneEvent(), turnOrigin });
    service.notifyQueueEmptied(meta.sessionId);
    expect(playSound).not.toHaveBeenCalled();
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([]);

    service.setCompletionDeferResolver(() => false);
    service.handleUserPrompt(meta, 'App message');
    service.handleAgentEvent(meta, doneEvent());
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'im', phase: 'completed', attention: true }),
    ]);
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true }, turnOrigin });
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: false, status: 'Done' }, turnOrigin });
    service.handleAgentEvent(meta, { ...doneEvent(), turnOrigin });
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'im', attention: true }),
    ]);
    service.resetRuntimeState();
    syncEnabledForTest(service, publish);
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true }, turnOrigin });
    service.handleAgentEvent(meta, {
      type: 'error', data: { message: 'model unavailable' }, turnOrigin,
    });
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'im', phase: 'error', attention: true }),
    ]);
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true }, turnOrigin });
    service.handleAgentEvent(meta, { ...doneEvent(), turnOrigin });
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'im', attention: true }),
    ]);
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: true }, turnOrigin });
    service.handleSessionAttentionCleared(meta.sessionId, 'explicit');
    service.handleAgentEvent(meta, { type: 'status', data: { isRunning: false, status: 'Done' }, turnOrigin });
    service.handleAgentEvent(meta, { ...doneEvent(), turnOrigin });
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([]);
    service.resetRuntimeState();
  });

  it.each(['silent', 'notify', 'error'] as const)('uses the terminal event, not the Claude Done status, for %s attention', async outcome => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((_state: AgentIslandDisplayState) => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    const completionSound = customSound('complete.wav');
    const errorSound = customSound('error.wav');
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete: completionSound, error: errorSound },
    });
    const meta = { sessionId: 'claude-turn', agentKind: 'claude-code' as const };
    const status: AgentEvent = { type: 'status', source: 'claude-code', data: { isRunning: false, status: 'Done' } };
    try {
      service.handleUserPrompt(meta, 'run tests');
      playSound.mockClear();
      service.handleAgentEvent(meta, status);
      expect(playSound).not.toHaveBeenCalled();
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.phase).toBe('running');

      if (outcome === 'error') {
        service.handleAgentEvent(meta, terminalErrorEvent('failed'));
      } else {
        service.handleAgentEvent(meta, {
          ...doneEvent(), source: 'claude-code',
          agentMeta: outcome === 'silent' ? { silentCompletion: true } : { turnInboxPolicy: 'notify' },
        });
      }
      service.handleAgentEvent(meta, status);

      if (outcome === 'silent') {
        expect(playSound).not.toHaveBeenCalled();
        expect(publish.mock.calls.at(-1)?.[0].pillSnapshot.unreadCompletedCount).toBe(0);
      } else {
        expect(playSound).toHaveBeenCalledExactlyOnceWith(outcome === 'notify' ? completionSound : errorSound, 0.58);
        expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.phase).toBe(outcome === 'notify' ? 'completed' : 'error');
      }
    } finally {
      service.resetRuntimeState();
    }
  });

  it('syncs in-memory turnInboxPolicy when session inbox facts update to silent or null', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 'policy-sync-1', agentKind: 'claude-code' as const };
    try {
      service.handleUserPrompt(meta, 'check PR');
      service.handleAgentEvent(meta, {
        ...doneEvent(),
        source: 'claude-code',
        agentMeta: { turnInboxPolicy: 'notify' },
      });
      expect(service.getSessionActivitySnapshot('policy-sync-1')?.turnInboxPolicy).toBe('notify');

      service.handleSessionInboxFactsChanged('policy-sync-1', 'silent');
      expect(service.getSessionActivitySnapshot('policy-sync-1')?.turnInboxPolicy).toBe('silent');

      service.handleSessionInboxFactsChanged('policy-sync-1', null);
      expect(service.getSessionActivitySnapshot('policy-sync-1')?.turnInboxPolicy).toBeUndefined();
    } finally {
      service.resetRuntimeState();
    }
  });

  it('refreshes the phone summary when an inbox policy changes while startup interruptions are pending', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    const overview = vi.fn();
    service.subscribeTaskOverview(overview);
    try {
      service.setStartupInterruptedTasks([
        { sessionId: 'lead-1', title: 'Lead', startedAt: 1, direct: true, interruptions: [['worker-1', 1]] },
      ]);
      overview.mockClear();
      service.handleSessionInboxFactsChanged('lead-1', 'silent');
      expect(overview).not.toHaveBeenCalled();

      syncEnabledForTest(service, publish);
      expect(overview).toHaveBeenCalled();

      overview.mockClear();
      service.handleSessionInboxFactsChanged('lead-1', 'notify');
      expect(overview).toHaveBeenCalled();

      overview.mockClear();
      service.handleSessionInboxFactsChanged('lead-1');
      expect(overview).toHaveBeenCalledTimes(1);
    } finally {
      service.resetRuntimeState();
    }
  });

  it('keeps phone counts and inbox refreshes unchanged when no startup question is waiting', async () => {
    const { AgentIslandService } = await import('../service.js');
    const { projectHostTaskActivity } = await import('../../device-link/taskActivity.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    const overview = vi.fn();
    service.subscribeTaskOverview(overview);
    try {
      service.setStartupInterruptedTasks([], []);
      overview.mockClear();
      service.handleSessionInboxFactsChanged('lead-1');
      expect(overview).not.toHaveBeenCalled();
      service.handleAgentEvent({ sessionId: 'running-1' }, { type: 'status', data: { isRunning: true, status: 'Running' } });
      const broken = { sessionId: 'lead-1', title: 'Lead', startedAt: 1, direct: true, interruptions: [['worker-1', 1]] as [string, number][] };
      service.setStartupInterruptedTasks([broken]);
      overview.mockClear();
      service.setStartupInterruptedTasks([broken], []);
      expect(overview).not.toHaveBeenCalled();
      const { revision: _revision, ...summary } = service.getForegroundTaskActivity();
      expect(summary).toEqual(projectHostTaskActivity(service.getLocalTaskOverview(), { includeCompanion: true, interrupted: [broken] }));
      expect(summary).toMatchObject({ waitingCount: 1, runningCount: 1, selected: { sessionId: 'lead-1', status: 'attention' } });
    } finally {
      service.resetRuntimeState();
    }
  });

  it('reports a task stopped on a startup question as waiting in the foreground phone summary', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    const overview = vi.fn();
    service.subscribeTaskOverview(overview);
    try {
      const question = { sessionId: 'lead-1', title: 'Lead', startedAt: 1, direct: false, interruptions: [['worker-1', 1]] as [string, number][] };
      service.setStartupInterruptedTasks([], [question]);
      expect(overview).toHaveBeenCalled();
      expect(service.getForegroundTaskActivity()).toMatchObject({
        waitingCount: 1, selected: { sessionId: 'lead-1', title: 'Lead', status: 'attention' },
      });
      overview.mockClear();
      service.handleSessionInboxFactsChanged('lead-1');
      expect(overview).toHaveBeenCalledTimes(1);
      service.setStartupInterruptedTasks([], []);
      expect(service.getForegroundTaskActivity()).toMatchObject({ waitingCount: 0, selected: null });
    } finally {
      service.resetRuntimeState();
    }
  });

  it('does not play a completion sound or reveal card for a silenced scheduler completion', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound },
      });
      syncEnabledForTest(service, publish);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: {
          ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
          start: customSound('start.wav'),
          complete: customSound('complete.wav'),
        },
      });
      playSound.mockClear();

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      expect(playSound).toHaveBeenCalledWith(customSound('start.wav'), 0.58);
      playSound.mockClear();

      service.handleScheduleEvent({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
      });
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

      expect(playSound).not.toHaveBeenCalled();
      const lastState = publish.mock.calls.at(-1)?.[0];
      expect(lastState?.displayPolicy).toBe('closed');
      expect(lastState?.totalCount).toBe(0);
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a silenced run quiet across intermediate agent dones without scheduler completed', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound },
      });
      syncEnabledForTest(service, publish);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: {
          ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
          start: customSound('start.wav'),
          complete: customSound('complete.wav'),
        },
      });
      playSound.mockClear();

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');
      service.handleScheduleEvent({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
      });
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      expect(playSound).not.toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
      expect(publish.mock.calls.at(-1)?.[0].displayPolicy).toBe('closed');
      playSound.mockClear();

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'continued work');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

      expect(playSound).not.toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
      const lastState = publish.mock.calls.at(-1)?.[0];
      expect(lastState?.pillSnapshot.unreadCompletedCount).toBe(0);
      expect(lastState?.displayPolicy).toBe('closed');
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('suppresses a silenced scheduler completion even when the early silenced event was missed', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      const stateAfterDoneBeforeSchedulerCompletion = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterDoneBeforeSchedulerCompletion?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateAfterDoneBeforeSchedulerCompletion?.totalCount).toBe(1);

      service.handleScheduleEvent({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
        silenced: true,
      });

      const stateAfterSilencedCompletion = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterSilencedCompletion?.displayPolicy).toBe('closed');
      expect(stateAfterSilencedCompletion?.pillSnapshot.unreadCompletedCount).toBe(0);
      expect(stateAfterSilencedCompletion?.totalCount).toBe(0);
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not leave a silenced scheduler completion in running state when completion arrives before done', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');
      expect(publish.mock.calls.at(-1)?.[0].sessions[0]?.phase).toBe('running');

      service.handleScheduleEvent({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
        silenced: true,
      });

      const stateAfterCompletedOnlySilence = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterCompletedOnlySilence?.displayPolicy).toBe('closed');
      expect(stateAfterCompletedOnlySilence?.totalCount).toBe(0);
      expect(stateAfterCompletedOnlySilence?.sessions.some((session) => session.phase === 'running')).toBe(false);
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves older attention when only the final silenced scheduler completion arrives', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound },
      });
      syncEnabledForTest(service, publish);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: {
          ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
          start: customSound('start.wav'),
          complete: customSound('complete.wav'),
        },
      });

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'previous run');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      const stateWithOlderAttention = publish.mock.calls.at(-1)?.[0];
      expect(stateWithOlderAttention?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateWithOlderAttention?.totalCount).toBe(1);

      playSound.mockClear();
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');
      service.handleScheduleEvent({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-2',
        sessionId: 's1',
        silenced: true,
      });

      const stateAfterCompletedOnlySilence = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterCompletedOnlySilence?.sessions[0]?.phase).toBe('completed');
      expect(stateAfterCompletedOnlySilence?.pillSnapshot.unreadCompletedCount).toBe(1);

      playSound.mockClear();
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      expect(playSound).not.toHaveBeenCalled();
      const stateAfterSilencedDone = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterSilencedDone?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateAfterSilencedDone?.totalCount).toBe(1);
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores completion attention after a silent queued run is skipped', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState) => state.visible);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete: customSound('complete.wav') },
    });
    const meta = { sessionId: 'busy-target', agentKind: 'codex' as const };
    service.handleUserPrompt(meta, 'ordinary work still running');
    service.handleScheduleEvent({ type: 'silenced', scheduleId: 'schedule-1', runId: 'queued-run', sessionId: meta.sessionId });
    service.handleScheduleEvent({ type: 'skipped', scheduleId: 'schedule-1', runId: 'queued-run', sessionId: meta.sessionId });
    playSound.mockClear();

    service.handleAgentEvent(meta, doneEvent());

    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(publish.mock.calls.at(-1)?.[0].pillSnapshot.unreadCompletedCount).toBe(1);
    expect(publish.mock.calls.at(-1)?.[0].totalCount).toBe(1);
  });

  it('does not mute a normal follow-up completion during the prior silenced linger window', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound },
      });
      syncEnabledForTest(service, publish);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: {
          ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
          start: customSound('start.wav'),
          complete: customSound('complete.wav'),
        },
      });

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');
      service.handleScheduleEvent({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
      });
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      service.handleScheduleEvent({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
        silenced: true,
      });
      expect(publish.mock.calls.at(-1)?.[0].totalCount).toBe(0);
      playSound.mockClear();

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'normal follow-up');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

      expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
      const lastState = publish.mock.calls.at(-1)?.[0];
      expect(lastState?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(lastState?.totalCount).toBe(1);
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true].flatMap(oldUnread => ['scheduled', 'b2b'].map(origin => ({ oldUnread, origin }))))('keeps internal completions silent on source and remote devices (%j)', async ({ oldUnread, origin }) => {
    vi.useFakeTimers();
    const { AgentIslandService } = await import('../service.js');
    const sourcePublish = vi.fn((state: AgentIslandDisplayState) => state.visible);
    const sourceSound = vi.fn(() => true);
    const remotePublish = vi.fn((state: AgentIslandDisplayState) => state.visible);
    const remoteSound = vi.fn(() => true);
    const desktopEvent = vi.fn();
    const source = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish: sourcePublish, playSound: sourceSound } });
    const remote = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish: remotePublish, playSound: remoteSound } });
    const desktop = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish: () => false }, onDeviceSessionEvent: desktopEvent });
    try {
      syncEnabledForTest(source, sourcePublish);
      syncEnabledForTest(remote, remotePublish);
      for (const service of [source, remote]) service.setSoundSettings({ volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume, enabled: true, sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete: customSound('complete.wav') } });
      mocks.tapWindowBroadcast.mockImplementation((channel, raw) => {
        if (channel !== SESSION_ACTIVITY_CHANNEL) return;
        const p = raw as { sessionId: string; phase: 'running' | 'needs-interaction' | 'completed' | 'error'; compactDetail: string; attention: boolean; completionNotification?: 'pending' | 'teammate' | 'silent' };
        const keep = p.phase === 'running' || p.phase === 'needs-interaction' || p.attention;
        const inputs = keep ? [{ sessionId: p.sessionId, deviceId: 'source', deviceName: 'Source', title: 'Task', workingDir: null, workspaceKind: 'conversation' as const, agentKind: 'cc' as const, phase: p.phase, detail: p.compactDetail, completionNotification: p.completionNotification }] : [];
        remote.setDeviceSessions(inputs);
        desktop.setDeviceSessions(inputs);
      });
      const meta = { sessionId: 'scheduled-silent', agentKind: 'codex' };
      if (oldUnread) {
        source.handleUserPrompt(meta, 'Earlier manual task');
        source.handleAgentEvent(meta, doneEvent());
        await vi.advanceTimersByTimeAsync(2000);
      }
      if (origin === 'scheduled') source.handleScheduleEvent({ type: 'silenced', scheduleId: 'schedule', runId: 'run', sessionId: meta.sessionId });
      source.handleUserPrompt(meta, 'Scheduled check');
      await vi.advanceTimersByTimeAsync(2000);
      sourceSound.mockClear(); remoteSound.mockClear(); desktopEvent.mockClear();
      source.handleAgentEvent(meta, { ...doneEvent(), ...(origin === 'b2b' ? { agentMeta: { botPrivateReply: true } } : {}) });
      if (origin === 'scheduled') source.handleScheduleEvent({ type: 'completed', scheduleId: 'schedule', runId: 'run', sessionId: meta.sessionId, silenced: true });
      await vi.advanceTimersByTimeAsync(0);
      if (oldUnread) expect(source.getSessionActivitySnapshot(meta.sessionId)).toMatchObject({ completionNotification: 'silent' });
      else expect(source.getSessionActivitySnapshot(meta.sessionId)?.attention).not.toBe(true);
      expect(sourceSound).not.toHaveBeenCalled();
      expect(desktopEvent).not.toHaveBeenCalled();
      expect(remoteSound).not.toHaveBeenCalled();
      expect(remotePublish.mock.calls.at(-1)?.[0].pillSnapshot.unreadCompletedCount).toBe(oldUnread ? 1 : 0);

      source.handleUserPrompt(meta, 'Manual follow-up');
      await vi.advanceTimersByTimeAsync(2000);
      source.handleAgentEvent(meta, doneEvent());
      await vi.advanceTimersByTimeAsync(0);
      expect(sourceSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
      expect(remoteSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
      expect(desktopEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'done' }));
    } finally {
      source.resetRuntimeState(); remote.resetRuntimeState(); desktop.resetRuntimeState();
      mocks.tapWindowBroadcast.mockReset();
      vi.useRealTimers();
    }
  });

  it('preserves older session attention without playing completion sound for a silenced run', async () => {
    vi.useFakeTimers();
    try {
      const { markSessionNeedsAttention, clearSessionAttention } = await import('../../appBadgeService.js');
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish, playSound },
      });
      syncEnabledForTest(service, publish);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: {
          ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
          start: customSound('start.wav'),
          complete: customSound('complete.wav'),
        },
      });
      markSessionNeedsAttention('s1');
      playSound.mockClear();

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      service.handleScheduleEvent({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
      });
      playSound.mockClear();
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());

      expect(playSound).not.toHaveBeenCalled();
      const lastState = publish.mock.calls.at(-1)?.[0];
      expect(lastState?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(lastState?.totalCount).toBe(1);

      service.handleScheduleEvent({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 's1',
        silenced: true,
      });
      const stateAfterCompleted = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterCompleted?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateAfterCompleted?.totalCount).toBe(1);

      clearSessionAttention('s1');
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses island attention rather than app badge state for silenced run baselines', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'previous run');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      const stateWithOlderAttention = publish.mock.calls.at(-1)?.[0];
      expect(stateWithOlderAttention?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateWithOlderAttention?.totalCount).toBe(1);

      service.handleScheduleEvent({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-2',
        sessionId: 's1',
      });
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      const stateAfterSilencedDone = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterSilencedDone?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateAfterSilencedDone?.totalCount).toBe(1);

      service.handleScheduleEvent({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-2',
        sessionId: 's1',
        silenced: true,
      });
      const stateAfterSilencedCompleted = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterSilencedCompleted?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateAfterSilencedCompleted?.totalCount).toBe(1);

      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves older unread attention when scheduler silence arrives after a new run starts', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void frameOrFrames;
        return state.visible;
      });
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'previous run');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      const stateWithOlderAttention = publish.mock.calls.at(-1)?.[0];
      expect(stateWithOlderAttention?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateWithOlderAttention?.totalCount).toBe(1);

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'silent run');
      const stateAfterSilentRunStarted = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterSilentRunStarted?.sessions[0]?.phase).toBe('running');
      expect(stateAfterSilentRunStarted?.pillSnapshot.unreadCompletedCount).toBe(0);

      service.handleScheduleEvent({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-2',
        sessionId: 's1',
      });
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      const stateAfterSilencedDone = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterSilencedDone?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateAfterSilencedDone?.totalCount).toBe(1);

      service.handleScheduleEvent({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-2',
        sessionId: 's1',
        silenced: true,
      });
      const stateAfterSilencedCompleted = publish.mock.calls.at(-1)?.[0];
      expect(stateAfterSilencedCompleted?.pillSnapshot.unreadCompletedCount).toBe(1);
      expect(stateAfterSilencedCompleted?.totalCount).toBe(1);

      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds remote session activity running across process-closed settlement until archive or scheduler completion while closing local island immediately', async () => {
    vi.useFakeTimers();
    const { AgentIslandService } = await import('../service.js');
    const { SILENCED_RELAY_HOLD_MAX_MS } = await import('../silencedRelayHold.js');
    const relayEvents: Array<{ sessionId: string; phase: string; attention: boolean }> = [];
    mocks.tapWindowBroadcast.mockImplementation((channel, raw) => {
      if (channel !== SESSION_ACTIVITY_CHANNEL) return;
      relayEvents.push(raw as { sessionId: string; phase: string; attention: boolean });
    });
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void frameOrFrames;
      return state.visible;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    try {
      syncEnabledForTest(service, publish);
      const meta = { sessionId: 's-quiet-archive', agentKind: 'codex' };
      service.handleScheduleEvent({ type: 'silenced', scheduleId: 'sched-1', runId: 'run-1', sessionId: meta.sessionId });
      service.handleUserPrompt(meta, 'Quiet check');
      expect(relayEvents.at(-1)).toMatchObject({ sessionId: meta.sessionId, phase: 'running', attention: false });

      const countBeforeDone = relayEvents.length;
      service.handleAgentEvent(meta, doneEvent());
      expect(publish.mock.calls.at(-1)?.[0].displayPolicy).toBe('closed');
      expect(publish.mock.calls.at(-1)?.[0].totalCount).toBe(0);
      service.handleSessionClosed(meta.sessionId, { reason: 'process-closed' });
      expect(relayEvents.slice(countBeforeDone)).toEqual([]);
      const replayedDuringSettle: Array<{ sessionId: string; phase: string; attention?: boolean }> = [];
      service.replaySessionActivity((payload) => {
        replayedDuringSettle.push(payload);
      }, meta.sessionId);
      expect(replayedDuringSettle.at(-1)).toMatchObject({ sessionId: meta.sessionId, phase: 'running', attention: false });

      service.handleSessionStatusChanged(meta.sessionId, 'archived');
      expect(relayEvents.at(-1)).toMatchObject({ sessionId: meta.sessionId, phase: 'completed', attention: false });

      const keptMeta = { sessionId: 's-quiet-kept', agentKind: 'codex' };
      service.handleScheduleEvent({ type: 'silenced', scheduleId: 'sched-2', runId: 'run-2', sessionId: keptMeta.sessionId });
      service.handleUserPrompt(keptMeta, 'Quiet check kept');
      const countBeforeKeptDone = relayEvents.length;
      service.handleAgentEvent(keptMeta, doneEvent());
      expect(relayEvents.slice(countBeforeKeptDone)).toEqual([]);
      service.handleScheduleEvent({ type: 'completed', scheduleId: 'sched-2', runId: 'run-2', sessionId: keptMeta.sessionId, silenced: true });
      expect(relayEvents.at(-1)).toMatchObject({ sessionId: keptMeta.sessionId, phase: 'completed', attention: false });

      const lostMeta = { sessionId: 's-quiet-lost', agentKind: 'codex' };
      service.handleScheduleEvent({ type: 'silenced', scheduleId: 'sched-3', runId: 'run-3', sessionId: lostMeta.sessionId });
      service.handleUserPrompt(lostMeta, 'Quiet check lost');
      const countBeforeLostDone = relayEvents.length;
      service.handleAgentEvent(lostMeta, doneEvent());
      expect(relayEvents.slice(countBeforeLostDone)).toEqual([]);
      await vi.advanceTimersByTimeAsync(SILENCED_RELAY_HOLD_MAX_MS);
      expect(relayEvents.at(-1)).toMatchObject({ sessionId: lostMeta.sessionId, phase: 'completed', attention: false });
    } finally {
      service.resetRuntimeState();
      mocks.tapWindowBroadcast.mockReset();
      vi.useRealTimers();
    }
  });

  it('does not play transition sounds when Agent Island sounds are disabled', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS,
      enabled: false,
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(playSound).not.toHaveBeenCalled();
  });

  it('dispatches expanded top bar commands with command-specific window activation', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const send = vi.fn();
    const restore = vi.fn();
    const show = vi.fn();
    const focus = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore,
      show,
      focus,
      webContents: { send },
    } as unknown as BrowserWindow;
    const service = new AgentIslandService({
      getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish },
    });
    const dispatchCommand = (
      service as unknown as {
        dispatchMainWindowCommand(
          command: 'open-agent-island-settings' | 'new-maker' | 'toggle-agent-island-sound',
        ): void;
      }
    ).dispatchMainWindowCommand.bind(service);

    dispatchCommand('toggle-agent-island-sound');

    expect(restore).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('app-menu:command', 'toggle-agent-island-sound');

    dispatchCommand('open-agent-island-settings');
    dispatchCommand('new-maker');

    expect(restore).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(2, 'app-menu:command', 'open-agent-island-settings');
    expect(send).toHaveBeenNthCalledWith(3, 'app-menu:command', 'new-maker');
  });

  it('does not route already visible secondary sessions through the main window', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const send = vi.fn();
    const restore = vi.fn();
    const show = vi.fn();
    const focus = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore,
      show,
      focus,
      webContents: { send },
    } as unknown as BrowserWindow;
    const secondaryWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
    } as unknown as BrowserWindow;
    const service = new AgentIslandService({
      getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    service.setAppFocused(true);
    service.handleUserPrompt({ sessionId: 'secondary-session', agentKind: 'codex' }, 'run tests');
    const expand = (
      service as unknown as {
        handleNativeExpand(): void;
      }
    ).handleNativeExpand.bind(service);
    const focusSession = (
      service as unknown as {
        focusSession(sessionId: string): void;
      }
    ).focusSession.bind(service);

    mocks.browserWindowFromWebContents.mockReturnValue(secondaryWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
      { sender: {} },
      'secondary-session',
    );
    expand();
    publish.mockClear();

    focusSession('secondary-session');

    expect(restore).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      mode: 'compact',
      currentSessionId: 'secondary-session',
    });
  });

  it('keeps compact and expanded resize widths independent', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const setLayoutPreference = (
      service as unknown as {
        handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
      }
    ).handleNativeLayoutPreference.bind(service);

    setLayoutPreference({ compactContentWidth: 250 });
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'compact' });
    expect(latestNativeFrame(publish)).toMatchObject({ width: 600, contentWidth: 250 });

    const request: InteractionRequest = {
      kind: 'permission',
      requestId: 'r1',
      toolName: 'Bash',
      input: { command: 'pnpm test' },
      displayName: 'Run command',
    };
    handleInteractionRequestForTest(service, { sessionId: 's1', agentKind: 'codex' }, request);
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'expanded' });
    expect(latestNativeFrame(publish)).toMatchObject({ width: 600, contentWidth: 440 });

    setLayoutPreference({ expandedContentWidth: 700 });
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'expanded' });
    expect(latestNativeFrame(publish)).toMatchObject({ width: 860, contentWidth: 700 });

    service.handleInteractionDismissed('s1', 'r1');
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ mode: 'compact' });
    expect(latestNativeFrame(publish)).toMatchObject({ width: 860, contentWidth: 250 });
    expect(mocks.writeLayoutPreference).toHaveBeenCalledWith(1, expect.objectContaining({
      compactContentWidth: 250,
    }));
    expect(mocks.writeLayoutPreference).toHaveBeenCalledWith(1, expect.objectContaining({
      expandedContentWidth: 700,
    }));
  });

  it('republishes expanded height from native content measurement without resizing the carrier', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const expand = (
      service as unknown as {
        handleNativeExpand(): void;
      }
    ).handleNativeExpand.bind(service);
    const setContentHeight = (
      service as unknown as {
        handleNativeContentHeight(height: number): void;
      }
    ).handleNativeContentHeight.bind(service);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    expand();
    expect(latestNativeFrame(publish)).toMatchObject({ height: 640 });

    setContentHeight(126);

    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ measuredContentHeight: 126 });
    expect(latestNativeFrame(publish)).toMatchObject({ height: 640 });
  });

  it('collapses a click-expanded island from the compact-position click', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const expand = (
      service as unknown as {
        handleNativeExpand(): void;
      }
    ).handleNativeExpand.bind(service);
    const collapse = (
      service as unknown as {
        handleNativeCollapse(): void;
      }
    ).handleNativeCollapse.bind(service);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
    expand();
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      mode: 'expanded',
      displayPolicy: 'manualExpanded',
    });

    collapse();
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      mode: 'compact',
      displaySurface: 'collapsed',
    });
  });

  it('publishes native frames for every display in all-displays render mode', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const secondaryDisplay = {
      id: 2,
      label: 'Studio Display',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, secondaryDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(latestNativeFrames(publish).map((frame) => frame.displayId)).toEqual([1, 2]);
  });

  it('expands only the hovered display when multiple display islands are visible', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((
        state: AgentIslandDisplayState,
        frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
        statesByDisplayId?: Record<string, AgentIslandDisplayState>,
      ) => {
        void state;
        void frameOrFrames;
        void statesByDisplayId;
        return true;
      });
      const secondaryDisplay = {
        id: 2,
        bounds: { x: 1728, y: 0, width: 1512, height: 982 },
        internal: true,
      };
      mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, secondaryDisplay);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      const setPointerZones = (
        service as unknown as {
          handleNativePointerZones(zones: { menuBar: boolean; panel: boolean; displayId?: number | null }): void;
        }
      ).handleNativePointerZones.bind(service);

      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      setPointerZones({ menuBar: true, panel: false, displayId: 2 });
      vi.advanceTimersByTime(560);

      const statesByDisplayId = latestNativeStatesByDisplayId(publish);
      expect(statesByDisplayId?.['1']).toMatchObject({
        mode: 'compact',
        displayPolicy: 'peek',
        expandedDisplayId: null,
      });
      expect(statesByDisplayId?.['2']).toMatchObject({
        mode: 'expanded',
        displayPolicy: 'manualExpanded',
        expandedDisplayId: 2,
      });

      const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
      expect(framesById.get(1)).toMatchObject({ contentWidth: 328 });
      expect(framesById.get(2)).toMatchObject({ contentWidth: 440 });
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes native frames only for the selected display target', async () => {
    const { AgentIslandService } = await import('../service.js');
    const prepare = vi.fn();
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const secondaryDisplay = {
      id: 2,
      label: 'Studio Display',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, secondaryDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, prepare },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();

    await registeredIpcHandler(AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL)(null, { mode: 'display', displayId: 2 });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(latestNativeFrames(publish).map((frame) => frame.displayId)).toEqual([2]);

    const options = await registeredIpcHandler(AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL)(null);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(options).toEqual({
      ok: true,
      options: [
        {
          id: 1,
          index: 1,
          name: 'Built-in Retina Display',
          isPrimary: true,
          internal: false,
          bounds: mocks.primaryDisplay.bounds,
        },
        {
          id: 2,
          index: 2,
          name: 'Studio Display',
          isPrimary: false,
          internal: true,
          bounds: secondaryDisplay.bounds,
        },
      ],
      target: {
        mode: 'display',
        displayId: 2,
        displayName: 'Studio Display',
        displayIndex: 2,
        displayInternal: true,
        displayBounds: secondaryDisplay.bounds,
      },
    });
  });

  it('hides the island while its selected display is disconnected and restores it on reconnect', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    service.registerIpc();

    await registeredIpcHandler(AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL)(null, {
      mode: 'display',
      displayId: 99,
      displayName: 'Disconnected Display',
      displayIndex: 2,
      displayInternal: false,
      displayBounds: { x: 1728, y: 0, width: 1512, height: 982 },
    });
    service.setEnabled(true);
    expect(publish.mock.lastCall?.[1]).toEqual([]);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(publish.mock.lastCall?.[1]).toEqual([]);

    const options = await registeredIpcHandler(AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL)(null);
    expect(options).toMatchObject({
      target: {
        mode: 'display',
        displayId: 99,
        displayName: 'Disconnected Display',
      },
    });

    const displayEvents = new Map(mocks.onDisplayEvent.mock.calls);
    mocks.displays.push({
      id: 7, label: 'Disconnected Display', internal: false,
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
    });
    displayEvents.get('display-added')!();
    expect(latestNativeFrames(publish).map((frame) => frame.displayId)).toEqual([7]);

    mocks.displays.pop();
    displayEvents.get('display-removed')!();
    expect(publish.mock.lastCall?.[1]).toEqual([]);
  });

  it.each([false, true].flatMap(liveOwnsAlerts =>
    [true, false].map(soundEnabled => ({ liveOwnsAlerts, soundEnabled }))))('releases alert ownership while disconnected (%j)', async ({ liveOwnsAlerts, soundEnabled }) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, available: true, publish },
      liveActivity: { sync: vi.fn(), ownsAlerts: () => liveOwnsAlerts } as unknown as AgentIslandLiveActivity,
    });
    service.registerIpc();
    service.setEnabled(true);
    service.setSoundSettings({ ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS, enabled: soundEnabled });
    service.setGroupChat('group', { groupId: 'group', name: 'Product', messageId: 'message',
      mentioned: true, preview: 'hello', lastMessageAt: 1, members: [] });
    const display = { id: 7, label: 'Studio Display', internal: false,
      bounds: { x: 1728, y: 0, width: 1512, height: 982 } };
    await registeredIpcHandler(AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL)(null, {
      mode: 'display', displayId: display.id, displayName: display.label,
    });
    const ownsTaskAlerts = () => (['done', 'needs-reply', 'error'] as const).map(kind => service.ownsTaskAlert(kind));
    expect(ownsTaskAlerts()).toEqual([liveOwnsAlerts, liveOwnsAlerts, false]);
    expect(service.notifyGroupChat('group')).toBe(false);

    mocks.displays.push(display);
    const displayEvents = new Map(mocks.onDisplayEvent.mock.calls);
    displayEvents.get('display-added')!();
    expect(ownsTaskAlerts()).toEqual([true, true, true]);
    expect(service.notifyGroupChat('group')).toBe(true);

    mocks.displays.pop();
    displayEvents.get('display-removed')!();
    expect(ownsTaskAlerts()).toEqual([liveOwnsAlerts, liveOwnsAlerts, false]);
    expect(service.notifyGroupChat('group')).toBe(false);
  });

  it('remaps by persisted identity before trusting a reused display id', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const wrongDisplayWithReusedId = {
      id: 2,
      label: 'Other Display',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    const reenumeratedDisplay = {
      id: 7,
      label: 'Studio Display',
      bounds: { x: 3240, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, wrongDisplayWithReusedId, reenumeratedDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();

    await registeredIpcHandler(AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL)(null, {
      mode: 'display',
      displayId: 2,
      displayName: 'Studio Display',
      displayIndex: 3,
      displayInternal: false,
      displayBounds: reenumeratedDisplay.bounds,
    });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(latestNativeFrames(publish).map((frame) => frame.displayId)).toEqual([7]);
    const options = await registeredIpcHandler(AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL)(null);
    expect(options).toMatchObject({
      target: {
        mode: 'display',
        displayId: 7,
        displayName: 'Studio Display',
      },
    });
  });

  it('uses bounds to disambiguate identical display names', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const firstDisplay = {
      id: 2,
      label: 'Studio Display',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    const secondDisplay = {
      id: 7,
      label: 'Studio Display',
      bounds: { x: 3240, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, firstDisplay, secondDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();

    await registeredIpcHandler(AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL)(null, {
      mode: 'display',
      displayId: 99,
      displayName: 'Studio Display',
      displayIndex: 3,
      displayInternal: false,
      displayBounds: secondDisplay.bounds,
    });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(latestNativeFrames(publish).map((frame) => frame.displayId)).toEqual([7]);
  });

  it('stores and applies layout preferences independently per display', async () => {
    vi.useFakeTimers();
    try {
      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
        void state;
        void frameOrFrames;
        return true;
      });
      const secondaryDisplay = {
        id: 2,
        bounds: { x: 1728, y: 0, width: 1512, height: 982 },
        internal: true,
      };
      mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, secondaryDisplay);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      const setLayoutPreference = (
        service as unknown as {
          handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
        }
      ).handleNativeLayoutPreference.bind(service);
      const setLayoutDragActive = (
        service as unknown as {
          handleNativeLayoutDragActive(active: boolean): void;
        }
      ).handleNativeLayoutDragActive.bind(service);

      setLayoutDragActive(true);
      setLayoutPreference({ displayId: 2, compactContentWidth: 420, centerXRatio: 0.25 });

      let framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
      expect(framesById.get(1)).not.toMatchObject({ contentWidth: 420 });
      expect(framesById.get(2)).toMatchObject({ contentWidth: 420 });
      expect(mocks.writeLayoutPreference).not.toHaveBeenCalled();

      vi.advanceTimersByTime(150);
      expect(mocks.writeLayoutPreference).toHaveBeenCalledWith(2, expect.objectContaining({
        centerXRatio: 0.25,
        compactContentWidth: 420,
      }));

      setLayoutPreference({ displayId: 1, compactContentWidth: 300 });

      framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
      expect(framesById.get(1)).toMatchObject({ contentWidth: 300 });
      expect(framesById.get(2)).toMatchObject({ contentWidth: 420 });
      expect(mocks.writeLayoutPreference).toHaveBeenCalledTimes(1);

      setLayoutDragActive(false);
      expect(mocks.writeLayoutPreference).toHaveBeenCalledWith(1, expect.objectContaining({
        compactContentWidth: 300,
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads saved layout preferences per display', async () => {
    mocks.readLayoutPreferences.mockReturnValueOnce(new Map<number, AgentIslandLayoutPreference>([
      [1, { compactContentWidth: 300 }],
      [2, { compactContentWidth: 420 }],
    ]));
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const secondaryDisplay = {
      id: 2,
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, secondaryDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(1)).toMatchObject({ contentWidth: 300 });
    expect(framesById.get(2)).toMatchObject({ contentWidth: 420 });
  });

  it('does not reuse an identity-less compact width on a multi-display notch screen', async () => {
    mocks.readLayoutPreferences.mockReturnValueOnce(new Map<number, AgentIslandLayoutPreference>([
      [1, { compactContentWidth: 500, centerXRatio: 0.25 }],
    ]));
    const builtInDisplay = {
      id: 1,
      label: 'Built-in Retina Display',
      bounds: { x: 0, y: 0, width: 1728, height: 1117 },
      internal: false,
    };
    const externalDisplay = {
      id: 2,
      label: 'Mi Monitor',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.displays.splice(0, mocks.displays.length, builtInDisplay, externalDisplay);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    setNativeScreenMetrics({
      preferredDisplayId: 1,
      screens: [
        {
          displayId: 1,
          frame: builtInDisplay.bounds,
          hasNotch: true,
          notchWidth: 256,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: true,
          signature: 'builtin-notch',
        },
        {
          displayId: 2,
          frame: externalDisplay.bounds,
          hasNotch: false,
          notchWidth: 0,
          topBarHeight: 25,
          menuBarHeight: 25,
          safeAreaTop: 0,
          isMain: false,
          signature: 'external',
        },
      ],
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(1)).toMatchObject({ contentWidth: 320 });
    expect(framesById.get(2)).toMatchObject({ contentWidth: 210 });
  });

  it.each([
    { stored: undefined, expectRightOfSystemIsland: true },
    { stored: 0.25, expectRightOfSystemIsland: false },
  ])('starts beside the macOS Dynamic Island unless a position is stored ($stored)', async ({ stored, expectRightOfSystemIsland }) => {
    const display = {
      id: 1,
      label: 'Built-in Liquid Retina XDR Display',
      bounds: { x: 0, y: 0, width: 1512, height: 993 },
      internal: true,
    };
    mocks.readLayoutPreferences.mockReturnValueOnce(new Map<number, AgentIslandLayoutPreference>(
      stored === undefined
        ? []
        : [[1, { centerXRatio: stored, displayName: display.label, displayIndex: 0, displayInternal: true, displayBounds: display.bounds }]],
    ));
    mocks.displays.splice(0, mocks.displays.length, display);
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    (
      service as unknown as {
        handleNativeScreenMetrics(metrics: { screens: unknown[]; preferredDisplayId: number | null }): void;
      }
    ).handleNativeScreenMetrics({
      preferredDisplayId: 1,
      screens: [{
        displayId: 1,
        frame: display.bounds,
        hasNotch: false,
        hasSystemIsland: true,
        notchWidth: 211,
        topBarHeight: 30,
        menuBarHeight: 30,
        safeAreaTop: 0,
        isMain: true,
        signature: 'builtin-system-island',
      }],
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const frame = latestNativeFrames(publish).find((item) => item.displayId === 1);
    if (!frame || typeof frame.contentWidth !== 'number') throw new Error('missing native frame');
    const compactLeftEdge = frame.x + frame.width / 2 - frame.contentWidth / 2;
    const systemIslandRightEdge = display.bounds.width / 2 + 131;
    if (expectRightOfSystemIsland) {
      expect(compactLeftEdge).toBeGreaterThanOrEqual(systemIslandRightEdge);
    } else {
      expect(frame.x + frame.width / 2).toBeCloseTo(display.bounds.width * stored!, 0);
    }
  });

  it('applies native layout preferences to the emitting display instead of the current target display', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const notchedDisplay = {
      id: 2,
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, notchedDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    const setLayoutPreference = (
      service as unknown as {
        handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
      }
    ).handleNativeLayoutPreference.bind(service);

    setNativeScreenMetrics({
      preferredDisplayId: 2,
      screens: [
        {
          displayId: 1,
          frame: { x: 0, y: 0, width: 1728, height: 1117 },
          hasNotch: false,
          notchWidth: 240,
          topBarHeight: 25,
          menuBarHeight: 25,
          safeAreaTop: 0,
          isMain: false,
          signature: 'external',
        },
        {
          displayId: 2,
          frame: { x: 1728, y: 0, width: 1512, height: 982 },
          hasNotch: true,
          notchWidth: 256,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: true,
          signature: 'builtin-notch',
        },
      ],
    });

    setLayoutPreference({ displayId: 1, compactContentWidth: 500, centerXRatio: 0.5 });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(mocks.writeLayoutPreference).toHaveBeenLastCalledWith(1, {
      compactContentWidth: 500,
      centerXRatio: 0.5,
      displayName: 'Built-in Retina Display',
      displayIndex: 1,
      displayInternal: false,
      displayBounds: mocks.primaryDisplay.bounds,
    });
    const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(1)).toMatchObject({ contentWidth: 500 });
    expect(framesById.get(2)).toMatchObject({ contentWidth: 320 });
  });

  it('trusts matching native display ids when vertical frame coordinates differ', async () => {
    const lowerDisplay = {
      id: 1,
      label: 'Mi Monitor',
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    const upperDisplay = {
      id: 2,
      label: 'Built-in Retina Display',
      bounds: { x: 0, y: -982, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, lowerDisplay, upperDisplay);
    mocks.getPrimaryDisplay.mockReturnValue(lowerDisplay);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(
      (
        state: AgentIslandDisplayState,
        frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
      ) => {
        void state;
        void frameOrFrames;
        return true;
      },
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    const setLayoutPreference = (
      service as unknown as {
        handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
      }
    ).handleNativeLayoutPreference.bind(service);

    setNativeScreenMetrics({
      preferredDisplayId: 2,
      screens: [
        {
          displayId: 1,
          frame: { x: 0, y: 0, width: 1512, height: 982 },
          hasNotch: false,
          notchWidth: 0,
          topBarHeight: 25,
          menuBarHeight: 25,
          safeAreaTop: 0,
          isMain: true,
          signature: 'lower',
        },
        {
          displayId: 2,
          frame: { x: 0, y: 982, width: 1512, height: 982 },
          hasNotch: true,
          notchWidth: 256,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: false,
          signature: 'upper-notch',
        },
      ],
    });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const framesById = new Map(
      latestNativeFrames(publish).map((frame) => [frame.displayId, frame]),
    );
    expect(framesById.get(2)).toMatchObject({ contentWidth: 320 });

    setLayoutPreference({ displayId: 2, compactContentWidth: 500, centerXRatio: 0.5 });
    expect(mocks.writeLayoutPreference).toHaveBeenLastCalledWith(
      2,
      expect.objectContaining({
        compactContentWidth: 500,
        displayName: 'Built-in Retina Display',
      }),
    );
  });

  it('remaps saved layout preferences by display identity when runtime ids change', async () => {
    mocks.readLayoutPreferences.mockReturnValueOnce(new Map<number, AgentIslandLayoutPreference>([
      [1, {
        compactContentWidth: 500,
        displayName: 'Mi Monitor',
        displayIndex: 2,
        displayInternal: false,
        displayBounds: { x: 1728, y: 0, width: 1512, height: 982 },
      }],
    ]));
    const builtInDisplay = {
      id: 1,
      label: 'Built-in Retina Display',
      bounds: { x: 0, y: 0, width: 1728, height: 1117 },
      internal: true,
    };
    const externalDisplay = {
      id: 2,
      label: 'Mi Monitor',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.displays.splice(0, mocks.displays.length, builtInDisplay, externalDisplay);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    setNativeScreenMetrics({
      preferredDisplayId: 1,
      screens: [
        {
          displayId: 1,
          frame: builtInDisplay.bounds,
          hasNotch: true,
          notchWidth: 256,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: true,
          signature: 'builtin-notch',
        },
        {
          displayId: 2,
          frame: externalDisplay.bounds,
          hasNotch: false,
          notchWidth: 0,
          topBarHeight: 25,
          menuBarHeight: 25,
          safeAreaTop: 0,
          isMain: false,
          signature: 'external',
        },
      ],
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(1)).toMatchObject({ contentWidth: 320 });
    expect(framesById.get(2)).toMatchObject({ contentWidth: 500 });
    const persisted = mocks.writeLayoutPreferences.mock.calls.at(-1)?.[0] as Map<number, AgentIslandLayoutPreference> | undefined;
    expect(persisted?.get(2)).toEqual(expect.objectContaining({
      compactContentWidth: 500,
      displayName: 'Mi Monitor',
    }));
    expect(persisted?.has(1)).toBe(false);
  });

  it('moves exchanged display preferences as one atomic snapshot', async () => {
    const builtInDisplay = {
      id: 1,
      label: 'Built-in Retina Display',
      bounds: { x: 0, y: 0, width: 1728, height: 1117 },
      internal: false,
    };
    const externalDisplay = {
      id: 2,
      label: 'Mi Monitor',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.readLayoutPreferences.mockReturnValueOnce(new Map<number, AgentIslandLayoutPreference>([
      [1, {
        compactContentWidth: 500,
        displayName: 'Mi Monitor',
        displayIndex: 2,
        displayInternal: false,
        displayBounds: externalDisplay.bounds,
      }],
      [2, {
        compactContentWidth: 300,
        displayName: 'Built-in Retina Display',
        displayIndex: 1,
        displayInternal: false,
        displayBounds: builtInDisplay.bounds,
      }],
    ]));
    mocks.displays.splice(0, mocks.displays.length, builtInDisplay, externalDisplay);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);

    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    setNativeScreenMetrics({
      preferredDisplayId: 1,
      screens: [
        {
          displayId: 1,
          frame: builtInDisplay.bounds,
          hasNotch: true,
          notchWidth: 256,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: true,
          signature: 'builtin-notch',
        },
        {
          displayId: 2,
          frame: externalDisplay.bounds,
          hasNotch: false,
          notchWidth: 0,
          topBarHeight: 25,
          menuBarHeight: 25,
          safeAreaTop: 0,
          isMain: false,
          signature: 'external',
        },
      ],
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(1)).toMatchObject({ contentWidth: 320 });
    expect(framesById.get(2)).toMatchObject({ contentWidth: 500 });
    expect(mocks.writeLayoutPreferences).toHaveBeenCalledTimes(1);
    const persisted = mocks.writeLayoutPreferences.mock.calls[0]?.[0] as Map<number, AgentIslandLayoutPreference>;
    expect(Array.from(persisted.keys())).toEqual([2, 1]);
    expect(persisted.get(1)).toEqual(expect.objectContaining({
      compactContentWidth: 300,
      displayName: 'Built-in Retina Display',
    }));
    expect(persisted.get(2)).toEqual(expect.objectContaining({
      compactContentWidth: 500,
      displayName: 'Mi Monitor',
    }));
    expect(mocks.writeLayoutPreferences.mock.calls[0]?.[1]).toEqual([]);
  });

  it('preserves a disconnected display preference when its old runtime id is reused', async () => {
    const externalBounds = { x: 1728, y: 0, width: 1512, height: 982 };
    mocks.readLayoutPreferences.mockReturnValueOnce(
      new Map<number, AgentIslandLayoutPreference>([
        [
          1,
          {
            compactContentWidth: 500,
            centerXRatio: 0.25,
            displayName: 'Mi Monitor',
            displayIndex: 2,
            displayInternal: false,
            displayBounds: externalBounds,
          },
        ],
        [
          2,
          {
            compactContentWidth: 300,
            centerXRatio: 0.5,
            displayName: 'Built-in Retina Display',
            displayIndex: 1,
            displayInternal: false,
            displayBounds: mocks.primaryDisplay.bounds,
          },
        ],
      ]),
    );
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(
      (
        state: AgentIslandDisplayState,
        frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
      ) => {
        void state;
        void frameOrFrames;
        return true;
      },
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    let persistedCall = mocks.writeLayoutPreferences.mock.calls.at(-1);
    let persisted = persistedCall?.[0] as Map<number, AgentIslandLayoutPreference>;
    expect(persisted.get(1)).toEqual(
      expect.objectContaining({
        compactContentWidth: 300,
        displayName: 'Built-in Retina Display',
      }),
    );
    expect(persistedCall?.[1]).toEqual([
      expect.objectContaining({
        compactContentWidth: 500,
        displayName: 'Mi Monitor',
      }),
    ]);
    expect(latestNativeFrame(publish)).toMatchObject({ displayId: 1, contentWidth: 300 });

    const reconnectedDisplay = {
      id: 2,
      label: 'Mi Monitor',
      bounds: externalBounds,
      internal: false,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, reconnectedDisplay);
    service.handleUserPrompt({ sessionId: 's2', agentKind: 'codex' }, 'run more tests');

    persistedCall = mocks.writeLayoutPreferences.mock.calls.at(-1);
    persisted = persistedCall?.[0] as Map<number, AgentIslandLayoutPreference>;
    expect(persisted.get(1)).toEqual(expect.objectContaining({ compactContentWidth: 300 }));
    expect(persisted.get(2)).toEqual(expect.objectContaining({ compactContentWidth: 500 }));
    expect(persistedCall?.[1]).toEqual([]);
    const framesById = new Map(
      latestNativeFrames(publish).map((frame) => [frame.displayId, frame]),
    );
    expect(framesById.get(1)).toMatchObject({ contentWidth: 300 });
    expect(framesById.get(2)).toMatchObject({ contentWidth: 500 });
  });

  it('restores a detached display preference when the display is connected at startup', async () => {
    const externalDisplay = {
      id: 2,
      label: 'Mi Monitor',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.readDetachedLayoutPreferences.mockReturnValueOnce([
      {
        compactContentWidth: 500,
        centerXRatio: 0.25,
        displayName: 'Mi Monitor',
        displayIndex: 3,
        displayInternal: false,
        displayBounds: { x: 1000, y: 0, width: 1512, height: 982 },
      },
    ]);
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, externalDisplay);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(
      (
        state: AgentIslandDisplayState,
        frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
      ) => {
        void state;
        void frameOrFrames;
        return true;
      },
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const persistedCall = mocks.writeLayoutPreferences.mock.calls.at(-1);
    const persisted = persistedCall?.[0] as Map<number, AgentIslandLayoutPreference>;
    expect(persisted.get(2)).toEqual(
      expect.objectContaining({
        compactContentWidth: 500,
        displayBounds: externalDisplay.bounds,
        displayIndex: 2,
        displayName: 'Mi Monitor',
      }),
    );
    expect(persistedCall?.[1]).toEqual([]);
    const framesById = new Map(
      latestNativeFrames(publish).map((frame) => [frame.displayId, frame]),
    );
    expect(framesById.get(2)).toMatchObject({ contentWidth: 500 });
  });

  it('keeps an ambiguous preference detached when display order and bounds change', async () => {
    const firstExternal = {
      id: 1,
      label: 'Mi Monitor',
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    const secondExternal = {
      id: 2,
      label: 'Mi Monitor',
      bounds: { x: 1512, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.readLayoutPreferences.mockReturnValueOnce(
      new Map<number, AgentIslandLayoutPreference>([
        [
          9,
          {
            compactContentWidth: 500,
            centerXRatio: 0.25,
            displayName: 'Mi Monitor',
            displayIndex: 2,
            displayInternal: false,
            displayBounds: { x: 1728, y: 0, width: 1512, height: 982 },
          },
        ],
      ]),
    );
    mocks.displays.splice(0, mocks.displays.length, firstExternal, secondExternal);
    mocks.getPrimaryDisplay.mockReturnValue(firstExternal);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(
      (
        state: AgentIslandDisplayState,
        frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
      ) => {
        void state;
        void frameOrFrames;
        return true;
      },
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const persistedCall = mocks.writeLayoutPreferences.mock.calls.at(-1);
    const persisted = persistedCall?.[0] as Map<number, AgentIslandLayoutPreference>;
    expect(persisted.size).toBe(0);
    expect(persistedCall?.[1]).toEqual([
      expect.objectContaining({
        compactContentWidth: 500,
        displayIndex: 2,
        displayName: 'Mi Monitor',
      }),
    ]);
  });

  it('moves a pending layout write into detached storage when the display disconnects', async () => {
    vi.useFakeTimers();
    try {
      const externalDisplay = {
        id: 2,
        label: 'Mi Monitor',
        bounds: { x: 1728, y: 0, width: 1512, height: 982 },
        internal: false,
      };
      mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, externalDisplay);

      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn(
        (
          state: AgentIslandDisplayState,
          frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
        ) => {
          void state;
          void frameOrFrames;
          return true;
        },
      );
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      const setLayoutPreference = (
        service as unknown as {
          handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
        }
      ).handleNativeLayoutPreference.bind(service);
      const setLayoutDragActive = (
        service as unknown as {
          handleNativeLayoutDragActive(active: boolean): void;
        }
      ).handleNativeLayoutDragActive.bind(service);

      setLayoutDragActive(true);
      setLayoutPreference({ displayId: 2, compactContentWidth: 525, centerXRatio: 0.25 });
      expect(mocks.writeLayoutPreference).not.toHaveBeenCalled();

      mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

      const persistedCall = mocks.writeLayoutPreferences.mock.calls.at(-1);
      const persisted = persistedCall?.[0] as Map<number, AgentIslandLayoutPreference>;
      expect(persisted.has(2)).toBe(false);
      expect(persistedCall?.[1]).toEqual([
        expect.objectContaining({
          compactContentWidth: 525,
          centerXRatio: 0.25,
          displayName: 'Mi Monitor',
        }),
      ]);

      await vi.advanceTimersByTimeAsync(150);
      expect(mocks.writeLayoutPreference).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles all connected displays while rendering only the selected display', async () => {
    const builtInDisplay = {
      id: 1,
      label: 'Built-in Retina Display',
      bounds: { x: 0, y: 0, width: 1728, height: 1117 },
      internal: false,
    };
    const externalDisplay = {
      id: 2,
      label: 'Mi Monitor',
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: false,
    };
    mocks.readLayoutPreferences.mockReturnValueOnce(
      new Map<number, AgentIslandLayoutPreference>([
        [
          1,
          {
            compactContentWidth: 500,
            displayName: 'Mi Monitor',
            displayIndex: 2,
            displayInternal: false,
            displayBounds: externalDisplay.bounds,
          },
        ],
        [
          2,
          {
            compactContentWidth: 300,
            displayName: 'Built-in Retina Display',
            displayIndex: 1,
            displayInternal: false,
            displayBounds: builtInDisplay.bounds,
          },
        ],
      ]),
    );
    mocks.displays.splice(0, mocks.displays.length, builtInDisplay, externalDisplay);
    mocks.getPrimaryDisplay.mockReturnValue(builtInDisplay);

    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(
      (
        state: AgentIslandDisplayState,
        frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
      ) => {
        void state;
        void frameOrFrames;
        return true;
      },
    );
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    service.setDisplayTarget({ mode: 'display', displayId: 1 });
    syncEnabledForTest(service, publish);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    expect(latestNativeFrames(publish).map((frame) => frame.displayId)).toEqual([1]);
    const persistedCall = mocks.writeLayoutPreferences.mock.calls.at(-1);
    const persisted = persistedCall?.[0] as Map<number, AgentIslandLayoutPreference>;
    expect(persisted.get(1)).toEqual(
      expect.objectContaining({
        compactContentWidth: 300,
        displayName: 'Built-in Retina Display',
      }),
    );
    expect(persisted.get(2)).toEqual(
      expect.objectContaining({
        compactContentWidth: 500,
        displayName: 'Mi Monitor',
      }),
    );
    expect(persistedCall?.[1]).toEqual([]);
  });

  it('persists a pending layout write in the migrated snapshot without a stale single write', async () => {
    vi.useFakeTimers();
    try {
      const externalDisplay = {
        id: 2,
        label: 'Mi Monitor',
        bounds: { x: 1728, y: 0, width: 1512, height: 982 },
        internal: false,
      };
      mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, externalDisplay);

      const { AgentIslandService } = await import('../service.js');
      const publish = vi.fn(
        (
          state: AgentIslandDisplayState,
          frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
        ) => {
          void state;
          void frameOrFrames;
          return true;
        },
      );
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      const setLayoutPreference = (
        service as unknown as {
          handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
        }
      ).handleNativeLayoutPreference.bind(service);
      const setLayoutDragActive = (
        service as unknown as {
          handleNativeLayoutDragActive(active: boolean): void;
        }
      ).handleNativeLayoutDragActive.bind(service);

      setLayoutDragActive(true);
      setLayoutPreference({ displayId: 2, compactContentWidth: 500, centerXRatio: 0.25 });
      expect(mocks.writeLayoutPreference).not.toHaveBeenCalled();

      const reenumeratedExternal = { ...externalDisplay, id: 1 };
      const reenumeratedBuiltIn = { ...mocks.primaryDisplay, id: 2 };
      mocks.displays.splice(0, mocks.displays.length, reenumeratedExternal, reenumeratedBuiltIn);
      mocks.getPrimaryDisplay.mockReturnValue(reenumeratedBuiltIn);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

      const migrated = mocks.writeLayoutPreferences.mock.calls.at(-1)?.[0] as Map<
        number,
        AgentIslandLayoutPreference
      >;
      expect(migrated.get(1)).toEqual(
        expect.objectContaining({
          compactContentWidth: 500,
          displayIndex: 1,
          displayName: 'Mi Monitor',
        }),
      );
      expect(migrated.has(2)).toBe(false);

      await vi.advanceTimersByTimeAsync(150);
      expect(mocks.writeLayoutPreference).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-publishes native frames when a wake refresh keeps the same screen signature', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
          forceRefresh?: boolean;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    const metrics = {
      preferredDisplayId: mocks.primaryDisplay.id,
      screens: [{
        displayId: mocks.primaryDisplay.id,
        frame: mocks.primaryDisplay.bounds,
        hasNotch: false,
        notchWidth: 0,
        topBarHeight: 24,
        menuBarHeight: 24,
        safeAreaTop: 0,
        isMain: true,
        signature: 'primary',
      }],
    };

    publish.mockClear();
    setNativeScreenMetrics(metrics);
    expect(publish).toHaveBeenCalledTimes(1);

    setNativeScreenMetrics(metrics);
    expect(publish).toHaveBeenCalledTimes(1);

    setNativeScreenMetrics({ ...metrics, forceRefresh: true });
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('uses native notched-display metrics when computing display frames', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const notchedDisplay = {
      id: 2,
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, notchedDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);

    setNativeScreenMetrics({
      preferredDisplayId: 2,
      screens: [
        {
          displayId: 1,
          frame: { x: 0, y: 0, width: 1728, height: 1117 },
          hasNotch: false,
          notchWidth: 240,
          topBarHeight: 25,
          menuBarHeight: 25,
          safeAreaTop: 0,
          isMain: false,
          signature: 'external',
        },
        {
          displayId: 2,
          frame: { x: 1728, y: 0, width: 1512, height: 982 },
          hasNotch: true,
          notchWidth: 256,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: true,
          signature: 'builtin-notch',
        },
      ],
    });

    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      displayId: 2,
      displayBounds: notchedDisplay.bounds,
      contentWidth: 320,
    });
  });

  it('keeps expanded controls outside the hardware notch when centered on a notched display', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const notchedDisplay = {
      id: 2,
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, notchedDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    const setLayoutPreference = (
      service as unknown as {
        handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
      }
    ).handleNativeLayoutPreference.bind(service);

    setNativeScreenMetrics({
      preferredDisplayId: 2,
      screens: [
        {
          displayId: 2,
          frame: { x: 1728, y: 0, width: 1512, height: 982 },
          hasNotch: true,
          notchWidth: 256,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: true,
          signature: 'builtin-notch',
        },
      ],
    });
    setLayoutPreference({ displayId: 2, centerXRatio: 0.5, expandedContentWidth: 360 });
    const request: InteractionRequest = {
      kind: 'permission',
      requestId: 'r1',
      toolName: 'Bash',
      input: { command: 'pnpm test' },
      displayName: 'Run command',
    };

    handleInteractionRequestForTest(service, { sessionId: 's1', agentKind: 'codex' }, request);

    const framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 484,
      width: 644,
    });
  });

  it('snaps true-notch compact widths only when centered', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void state;
      void frameOrFrames;
      return true;
    });
    const notchedDisplay = {
      id: 2,
      bounds: { x: 1728, y: 0, width: 1512, height: 982 },
      internal: true,
    };
    mocks.displays.splice(0, mocks.displays.length, mocks.primaryDisplay, notchedDisplay);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const setNativeScreenMetrics = (
      service as unknown as {
        handleNativeScreenMetrics(metrics: {
          screens: Array<{
            displayId: number;
            frame: { x: number; y: number; width: number; height: number };
            hasNotch: boolean;
            notchWidth: number;
            topBarHeight: number;
            menuBarHeight: number;
            safeAreaTop: number;
            isMain: boolean;
            signature: string;
          }>;
          preferredDisplayId: number | null;
        }): void;
      }
    ).handleNativeScreenMetrics.bind(service);
    const setLayoutPreference = (
      service as unknown as {
        handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void;
      }
    ).handleNativeLayoutPreference.bind(service);

    setNativeScreenMetrics({
      preferredDisplayId: 2,
      screens: [
        {
          displayId: 1,
          frame: { x: 0, y: 0, width: 1728, height: 1117 },
          hasNotch: false,
          notchWidth: 240,
          topBarHeight: 25,
          menuBarHeight: 25,
          safeAreaTop: 0,
          isMain: false,
          signature: 'external',
        },
        {
          displayId: 2,
          frame: { x: 1728, y: 0, width: 1512, height: 982 },
          hasNotch: true,
          notchWidth: 180,
          topBarHeight: 37,
          menuBarHeight: 37,
          safeAreaTop: 37,
          isMain: true,
          signature: 'builtin-notch',
        },
      ],
    });
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');

    setLayoutPreference({ displayId: 2, centerXRatio: 0.25 });
    let framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)?.contentWidth).toBeCloseTo(299.68);

    setLayoutPreference({ displayId: 2, centerXRatio: 0.5, compactContentWidth: 180 });
    framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 180,
    });

    setLayoutPreference({ displayId: 2, compactContentWidth: 230 });
    framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 244,
    });

    setLayoutPreference({ displayId: 2, compactContentWidth: 250 });
    framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 250,
    });

    setLayoutPreference({ displayId: 2, compactContentWidth: 80 });
    framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 180,
    });

    setLayoutPreference({ displayId: 2, centerXRatio: 0.25, compactContentWidth: 180 });
    framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 180,
    });

    setLayoutPreference({ displayId: 2, compactContentWidth: 80 });
    framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 80,
    });

    setLayoutPreference({ displayId: 2, compactContentWidth: 250 });
    framesById = new Map(latestNativeFrames(publish).map((frame) => [frame.displayId, frame]));
    expect(framesById.get(2)).toMatchObject({
      contentWidth: 250,
    });
  });
});

describe('AgentIslandService session attention cleared bridge (error read semantics)', () => {
  it('ignores passive-default clears for unread error sessions and honors explicit clears', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publishSpy = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: true,
        publish: publishSpy,
        suspend: () => undefined,
      },
    });

    service.setEnabled(true);
    service.handleAgentEvent({ sessionId: 's-err', agentKind: 'codex' }, terminalErrorEvent('boom'));
    const publishCountAfterError = publishSpy.mock.calls.length;
    expect(publishCountAfterError).toBeGreaterThan(0);

    service.handleSessionAttentionCleared('s-err');
    expect(publishSpy.mock.calls.length).toBe(publishCountAfterError);

    service.handleSessionAttentionCleared('s-err', 'explicit');
    expect(publishSpy.mock.calls.length).toBeGreaterThan(publishCountAfterError);
  });
});

describe('AgentIslandService island-entry alert disposal', () => {
  async function setup() {
    const { AgentIslandService } = await import('../service.js');
    const { initAppBadgeService, clearAllSessionAttention } = await import('../../appBadgeService.js');
    clearAllSessionAttention();
    const mainWindow = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFocused: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      moveTop: vi.fn(),
      webContents: { send: vi.fn(), isLoading: () => true },
    } as unknown as BrowserWindow;
    setDeepLinkMainWindow(mainWindow);
    const publish = vi.fn((state: AgentIslandDisplayState) => {
      void state;
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => mainWindow,
      nativeHost: { failed: false, publish },
    });
    initAppBadgeService({
      getWindow: () => null,
      onSessionAttentionCleared: (sessionId, intent) => service.handleSessionAttentionCleared(sessionId, intent),
    });
    syncEnabledForTest(service, publish);
    service.registerIpc();
    const click = (sessionId: string): string | null => {
      (service as unknown as { focusSession(id: string): void }).focusSession(sessionId);
      const payload = takePendingDeepLink() as { type: string; id?: string; islandEntryId?: string } | null;
      expect(payload).toMatchObject({ type: 'session', id: sessionId });
      return payload?.islandEntryId ?? null;
    };
    const consume = (sessionId: unknown, entryId: unknown, sender: unknown = mainWindow.webContents) =>
      registeredIpcHandler(AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL)({ sender }, sessionId, entryId) as {
        ok: true;
        consumed: boolean;
      };
    const shown = () => (publish.mock.calls.at(-1)?.[0]?.sessions ?? []).map((session) => session.sessionId);
    const island = (service as unknown as {
      state: { sessions: Map<string, { phase: string; unread: boolean; pendingInteractionIds: Set<string> }> };
    }).state;
    return { service, click, consume, shown, island, mainWindow };
  }
  const lane = { sessionId: 'lane', agentKind: 'codex' as const };
  const other = { sessionId: 'other-err', agentKind: 'codex' as const };

  it('disposes only the clicked card for that click, once', async () => {
    const { service, click, consume, shown, island } = await setup();
    service.handleAgentEvent(lane, terminalErrorEvent('400 invalid_request_error'));
    service.handleAgentEvent(other, terminalErrorEvent('boom'));
    service.handleUserPrompt({ sessionId: 'done', agentKind: 'codex' }, 'run');
    service.handleAgentEvent({ sessionId: 'done', agentKind: 'codex' }, doneEvent());
    service.handleUserPrompt({ sessionId: 'running', agentKind: 'codex' }, 'run');
    handleInteractionRequestForTest(service, { sessionId: 'ask', agentKind: 'codex' }, {
      kind: 'permission',
      requestId: 'ask-r1',
      toolName: 'Bash',
      input: { command: 'pnpm test' },
    } as InteractionRequest);

    expect(consume('lane', '1')).toEqual({ ok: true, consumed: false });
    expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });

    const entryId = click('lane');
    expect(entryId).toEqual(expect.any(String));
    expect(consume('lane', entryId)).toEqual({ ok: true, consumed: true });
    expect(island.sessions.has('lane')).toBe(false);
    expect(shown()).not.toContain('lane');
    expect(shown()).toEqual(expect.arrayContaining(['other-err', 'done', 'running', 'ask']));
    expect(island.sessions.get('other-err')).toMatchObject({ phase: 'error', unread: true });
    expect(island.sessions.get('ask')?.pendingInteractionIds.has('ask-r1')).toBe(true);
    expect(consume('lane', entryId)).toEqual({ ok: true, consumed: false });
    expect(click('lane')).toBeNull();
    service.handleSessionAttentionMarked('lane');
    expect(island.sessions.has('lane')).toBe(false);
  });

  it('a newer click on another card supersedes the earlier one, including a later manual visit', async () => {
    const { service, click, consume, island } = await setup();
    service.handleAgentEvent(lane, terminalErrorEvent('lane failure'));
    service.handleAgentEvent(other, terminalErrorEvent('other failure'));
    const laneEntry = click('lane');
    const otherEntry = click('other-err');
    expect(consume('lane', laneEntry)).toEqual({ ok: true, consumed: false });
    expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
    expect(consume('other-err', otherEntry)).toEqual({ ok: true, consumed: true });
    expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
  });

  it('two clicks on the same card: a late first request never takes the second click', async () => {
    const { service, click, consume, island } = await setup();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      service.handleAgentEvent(lane, terminalErrorEvent('first failure'));
      const first = click('lane');
      vi.setSystemTime(1_000_500);
      service.handleUserPrompt(lane, 'try again');
      vi.setSystemTime(1_001_000);
      service.handleAgentEvent(lane, terminalErrorEvent('second failure'));
      const second = click('lane');
      expect(first).not.toEqual(second);
      expect(consume('lane', first)).toEqual({ ok: true, consumed: false });
      expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
      expect(consume('lane', second)).toEqual({ ok: true, consumed: true });
      expect(island.sessions.has('lane')).toBe(false);

      vi.setSystemTime(1_002_000);
      service.handleUserPrompt(lane, 'again');
      service.handleAgentEvent(lane, terminalErrorEvent('third failure'));
      const third = click('lane');
      const fourth = click('lane');
      expect(consume('lane', third)).toEqual({ ok: true, consumed: false });
      expect(consume('lane', fourth)).toEqual({ ok: true, consumed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a failure that arrived after the click, and alerts on it normally', async () => {
    const { service, click, consume, island } = await setup();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      service.handleAgentEvent(lane, terminalErrorEvent('first failure'));
      const first = click('lane');
      vi.setSystemTime(1_000_500);
      service.handleUserPrompt(lane, 'try again');
      expect(consume('lane', first)).toEqual({ ok: true, consumed: false });
      vi.setSystemTime(1_001_000);
      service.handleAgentEvent(lane, terminalErrorEvent('second failure'));
      expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });

      const second = click('lane');
      vi.setSystemTime(1_001_500);
      service.handleAgentEvent(lane, terminalErrorEvent('third failure'));
      expect(consume('lane', second)).toEqual({ ok: true, consumed: false });
      expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a same-millisecond terminal after the click never gets consumed by the old click', async () => {
    const { service, click, consume, island } = await setup();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      service.handleAgentEvent(lane, terminalErrorEvent('first failure'));
      const entryId = click('lane');
      service.handleUserPrompt(lane, 'try again');
      service.handleAgentEvent(lane, terminalErrorEvent('second failure'));
      expect(consume('lane', entryId)).toEqual({ ok: true, consumed: false });
      expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a trailing bookkeeping done keeps the clicked error card disposable', async () => {
    const { service, click, consume, island } = await setup();
    service.handleAgentEvent(lane, terminalErrorEvent('boom'));
    const entryId = click('lane');
    service.handleAgentEvent(lane, doneEvent());
    expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
    expect(consume('lane', entryId)).toEqual({ ok: true, consumed: true });
    expect(island.sessions.has('lane')).toBe(false);
  });

  it('delivers the click id even when the target is the visible, focused session', async () => {
    const { service, click, consume, island, mainWindow } = await setup();
    const history = { sessionId: 'history', agentKind: 'codex' as const };
    service.handleAgentEvent(history, terminalErrorEvent('history failure'));
    service.setAppFocused(true);
    mocks.browserWindowFromWebContents.mockReturnValue(mainWindow);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: mainWindow.webContents }, 'history');
    expect(island.sessions.get('history')).toMatchObject({ phase: 'error', unread: true });
    const entryId = click('history');
    expect(entryId).toEqual(expect.any(String));
    expect(consume('history', entryId)).toEqual({ ok: true, consumed: true });
    expect(island.sessions.has('history')).toBe(false);
  });

  it('the production preload bridge reaches the handler with this click id', async () => {
    const preloadSource = readFileSync(new URL('../../../preload/preload.ts', import.meta.url), 'utf8');
    const start = preloadSource.indexOf('    consumeEntryAlert: (');
    const end = preloadSource.indexOf('\n', preloadSource.indexOf('AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL, sessionId', start));
    expect(start).toBeGreaterThan(0);
    const compiled = transpileModule(`const bridge = {${preloadSource.slice(start, end)}};`, {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText;
    const { service, click, island, mainWindow } = await setup();
    const ipcRenderer = {
      invoke: (channel: string, ...args: unknown[]) =>
        Promise.resolve(registeredIpcHandler(channel)({ sender: mainWindow.webContents }, ...args)),
    };
    const bridge = new Function('ipcRenderer', 'AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL', `${compiled}; return bridge;`)(
      ipcRenderer,
      AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL,
    ) as { consumeEntryAlert(sessionId: string, islandEntryId: string): Promise<{ ok: true; consumed: boolean }> };
    service.handleAgentEvent(lane, terminalErrorEvent('lane failure'));
    const entryId = click('lane');
    await expect(bridge.consumeEntryAlert('lane', 'not-this-click')).resolves.toEqual({ ok: true, consumed: false });
    await expect(bridge.consumeEntryAlert('lane', entryId!)).resolves.toEqual({ ok: true, consumed: true });
    expect(island.sessions.has('lane')).toBe(false);
  });

  it('expires an unconsumed click and rejects senders other than the main window', async () => {
    const { service, click, consume, island } = await setup();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(2_000_000);
      service.handleAgentEvent(lane, terminalErrorEvent('boom'));
      const entryId = click('lane');
      expect(consume('lane', entryId, { other: true })).toEqual({ ok: true, consumed: false });
      vi.setSystemTime(2_000_000 + 60_001);
      expect(consume('lane', entryId)).toEqual({ ok: true, consumed: false });
      expect(island.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
      expect(() => consume('', entryId)).toThrow();
      expect(() => consume('x'.repeat(129), entryId)).toThrow();
      expect(() => consume('lane', undefined)).toThrow();
      expect(() => consume('lane', 'x'.repeat(33))).toThrow();
      expect(mocks.assertTrustedAppRendererEvent).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('会话关闭原因决定条目去留', () => {
  it('removes an archived error card and ignores a trailing error until the task is restored', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn((_frame: AgentIslandDisplayState) => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const meta = { sessionId: 'archived-task', agentKind: 'codex' } as const;
    const error = terminalErrorEvent('Session closed before the current turn delivered a terminal event');
    const errorCards = () => service.getTaskOverview()
      .filter((session) => session.phase === 'error').map((session) => session.sessionId).sort();

    service.handleAgentEvent(meta, error);
    expect(publish.mock.calls.at(-1)?.[0].sessions[0]).toMatchObject({ sessionId: meta.sessionId, phase: 'error' });
    service.handleAgentEvent({ sessionId: 'other-task' }, error);
    expect(errorCards()).toEqual(['archived-task', 'other-task']);
    service.handleSessionStatusChanged(meta.sessionId, 'archived');
    expect(errorCards()).toEqual(['other-task']);
    service.handleAgentEvent(meta, error);
    service.handleSessionClosed(meta.sessionId, { reason: 'process-closed' });
    expect(errorCards()).toEqual(['other-task']);

    service.handleSessionStatusChanged(meta.sessionId, 'active');
    expect(errorCards()).toEqual(['other-task']);
    service.handleAgentEvent(meta, terminalErrorEvent('A later turn failed'));
    expect(errorCards()).toEqual(['archived-task', 'other-task']);
  });

  it('进程关闭保留仍在展示的完成卡片,归档/删除照常硬删', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const sessions = (
      service as unknown as { state: { sessions: Map<string, unknown> } }
    ).state.sessions;

    service.handleAgentEvent({ sessionId: 'ephemeral' }, doneEvent());
    expect(sessions.has('ephemeral')).toBe(true);
    service.handleSessionClosed('ephemeral', { reason: 'process-closed' });
    expect(sessions.has('ephemeral')).toBe(true);

    service.handleSessionClosed('ephemeral');
    expect(sessions.has('ephemeral')).toBe(false);
  });

  it('进程关闭时若已无展示需求,条目照常删除', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
    });
    syncEnabledForTest(service, publish);
    const sessions = (
      service as unknown as { state: { sessions: Map<string, unknown> } }
    ).state.sessions;

    service.handleUserPrompt({ sessionId: 'plain', agentKind: 'codex' }, 'hi');
    expect(sessions.has('plain')).toBe(true);

    service.handleSessionClosed('plain', { reason: 'process-closed' });
    expect(sessions.has('plain')).toBe(false);
  });

  it('drops unread generation when a session is discarded without leftover attention', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish, suspend: () => undefined },
    });
    service.setEnabled(false);
    service.handleUserPrompt({ sessionId: 'gone', agentKind: 'codex' }, 'run tests');
    service.handleAgentEvent({ sessionId: 'gone', agentKind: 'codex' }, doneEvent());
    const generations = (
      service as unknown as { unreadAttentionGenerationBySession: Map<string, number> }
    ).unreadAttentionGenerationBySession;
    expect(generations.has('gone')).toBe(true);

    service.handleSessionClosed('gone');
    expect(generations.has('gone')).toBe(false);
  });

  it('TTL prune 后再 Stop 会清账本并立刻给远端发收尾包', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const { AgentIslandService } = await import('../service.js');
      const { AGENT_ISLAND_COMPLETED_RETENTION_MS } = await import('../state.js');
      const publish = vi.fn(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish, suspend: () => undefined },
      });
      service.setEnabled(false);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      await vi.advanceTimersByTimeAsync(AGENT_ISLAND_COMPLETED_RETENTION_MS + 50);
      const islandState = (
        service as unknown as { state: { sessions: Map<string, unknown>; remoteUnreadTerminals: Map<string, unknown> } }
      ).state;
      expect(islandState.sessions.has('s1')).toBe(false);
      expect(islandState.remoteUnreadTerminals.has('s1')).toBe(true);

      mocks.tapWindowBroadcast.mockClear();
      service.handleSessionStopped('s1');
      expect(islandState.remoteUnreadTerminals.has('s1')).toBe(false);
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's1', attention: false }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('TTL prune 后再 process-close 仍保留远程未读,直到真正 ack', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const { AgentIslandService } = await import('../service.js');
      const { AGENT_ISLAND_COMPLETED_RETENTION_MS } = await import('../state.js');
      const publish = vi.fn(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish, suspend: () => undefined },
      });
      service.setEnabled(false);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'run tests');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      await vi.advanceTimersByTimeAsync(AGENT_ISLAND_COMPLETED_RETENTION_MS + 50);
      const islandState = (
        service as unknown as { state: { sessions: Map<string, unknown>; remoteUnreadTerminals: Map<string, unknown> } }
      ).state;
      expect(islandState.sessions.has('s1')).toBe(false);
      expect(islandState.remoteUnreadTerminals.has('s1')).toBe(true);

      mocks.tapWindowBroadcast.mockClear();
      service.handleSessionClosed('s1', { reason: 'process-closed' });
      expect(islandState.remoteUnreadTerminals.has('s1')).toBe(true);
      expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's1', attention: false }),
      );

      mocks.tapWindowBroadcast.mockClear();
      service.handleSessionAttentionCleared('s1', 'passive');
      expect(islandState.remoteUnreadTerminals.has('s1')).toBe(false);
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's1', attention: false }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains plugin page error attention until an explicit read', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    service.handlePageSessionUpdate('page', 'error');
    service.handlePageSessionUpdate('page', 'running');
    expect(service.getSessionActivitySnapshot('page')).toMatchObject({ phase: 'error', attention: true });
    service.handleSessionAttentionCleared('page', 'passive');
    expect(service.getSessionActivitySnapshot('page')?.attention).toBe(true);
    service.handleSessionAttentionCleared('page', 'explicit');
    expect(service.getSessionActivitySnapshot('page')).toBeNull();
  });

  it('未过期的 ledger-only error 在新一轮 running 被 App badge 镜像后 passive 仍免疫，且超 4 小时自动清账本并广播收尾', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const { markSessionNeedsAttention, clearAllSessionAttention } = await import('../../appBadgeService.js');
    try {
      const { AgentIslandService } = await import('../service.js');
      const { AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS } = await import('../state.js');
      const publish = vi.fn(() => true);
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish, suspend: () => undefined },
      });
      service.setEnabled(false);
      service.handlePageSessionUpdate('s-err', 'error');
      markSessionNeedsAttention('s-err');
      const islandState = (
        service as unknown as { state: { sessions: Map<string, { phase: string; unread: boolean }>; remoteUnreadTerminals: Map<string, { phase: string }> } }
      ).state;
      expect(islandState.sessions.has('s-err')).toBe(false);
      expect(islandState.remoteUnreadTerminals.get('s-err')?.phase).toBe('error');

      service.handleUserPrompt({ sessionId: 's-err', agentKind: 'codex' }, 'retry');
      expect(islandState.sessions.get('s-err')?.phase).toBe('running');
      expect(islandState.sessions.get('s-err')?.unread).toBe(true);
      expect(islandState.remoteUnreadTerminals.get('s-err')?.phase).toBe('error');

      mocks.tapWindowBroadcast.mockClear();
      service.handleSessionAttentionCleared('s-err', 'passive');
      expect(islandState.remoteUnreadTerminals.get('s-err')?.phase).toBe('error');
      expect(islandState.sessions.get('s-err')?.unread).toBe(true);
      expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's-err', attention: false }),
      );

      mocks.tapWindowBroadcast.mockClear();
      service.handleSessionAttentionCleared('s-err', 'explicit');
      expect(islandState.remoteUnreadTerminals.has('s-err')).toBe(false);
      expect(islandState.sessions.get('s-err')?.unread).toBe(false);

      service.handleUserPrompt({ sessionId: 's-expire', agentKind: 'codex' }, 'run tests');
      const failedAt = Date.now();
      service.handleAgentEvent({ sessionId: 's-expire', agentKind: 'codex' }, terminalErrorEvent('boom'));
      expect(islandState.sessions.get('s-expire')?.phase).toBe('error');
      await vi.advanceTimersByTimeAsync(AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS - 1_000);
      service.handleAgentEvent({ sessionId: 's-expire', agentKind: 'codex' }, {
        type: 'tool_result',
        turnScope: 'background',
        data: { toolUseId: 'late-tool' },
      });
      const replay = vi.fn();
      service.replaySessionActivity(replay);
      expect(replay).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 's-expire',
        phase: 'error',
        attention: true,
        lastActivityAtMs: failedAt,
      }));
      mocks.tapWindowBroadcast.mockClear();
      await vi.advanceTimersByTimeAsync(1_050);
      expect(islandState.sessions.has('s-expire')).toBe(false);
      expect(islandState.remoteUnreadTerminals.has('s-expire')).toBe(false);
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(
        SESSION_ACTIVITY_CHANNEL,
        expect.objectContaining({ sessionId: 's-expire', attention: false }),
      );
    } finally {
      clearAllSessionAttention();
      vi.useRealTimers();
    }
  });
});

describe('Agent Island device sessions', () => {
  afterEach(() => {
    mocks.isSessionNotificationsMutedSync.mockReturnValue(false);
  });

  function deviceSession(
    phase: 'running' | 'needs-interaction' | 'completed' | 'error',
    sessionId = 'remote-1',
  ) {
    return {
      sessionId,
      deviceId: 'device-a',
      deviceName: 'Studio Mac',
      title: 'Fix login',
      workingDir: '/Users/me/code/cindy',
      workspaceKind: 'project',
      agentKind: 'codex',
      phase,
      detail: '',
    };
  }

  it('links the system needs-input card to the remote task on its owning computer', async () => {
    const { AgentIslandService } = await import('../service.js');
    const liveActivity = { sync: vi.fn(), ownsAlerts: () => true };
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish: () => true, playSound: () => true },
      liveActivity: liveActivity as unknown as AgentIslandLiveActivity,
    });
    service.setEnabled(true);
    service.setDeviceSessions([deviceSession('needs-interaction')]);
    expect(liveActivity.sync).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'attention', taskUrl: 'cindy://session/remote-1?device=device-a',
    }));
  });

  it('stays silent for first-seen remote tasks and sounds on observed completion', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const onDeviceSessionEvent = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      onDeviceSessionEvent,
    });
    syncEnabledForTest(service, publish);

    service.setDeviceSessions([deviceSession('running'), deviceSession('completed', 'remote-2')]);
    expect(publish).toHaveBeenCalled();
    expect(playSound).not.toHaveBeenCalled();

    service.setDeviceSessions([deviceSession('completed'), deviceSession('completed', 'remote-2')]);
    expect(playSound).toHaveBeenCalledWith(DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds.complete, 0.58);
    expect(onDeviceSessionEvent).not.toHaveBeenCalled();
    expect(service.getSessionActivitySnapshots()).toEqual([]);
    expect(mocks.tapWindowBroadcast).not.toHaveBeenCalledWith(
      SESSION_ACTIVITY_CHANNEL,
      expect.objectContaining({ sessionId: 'remote-1' }),
    );
  });

  it('本机同 id 任务被静音时不吞掉其它设备投影来的任务', async () => {
    const { AgentIslandService } = await import('../service.js');
    const published: AgentIslandDisplayState[] = [];
    const publish = vi.fn((display: AgentIslandDisplayState) => {
      published.push(display);
      return true;
    });
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound: () => true },
    });
    syncEnabledForTest(service, publish);

    mocks.isSessionNotificationsMutedSync.mockImplementation((id: string) => id === 'remote-1');
    service.setDeviceSessions([deviceSession('needs-interaction')]);

    expect(published.at(-1)?.sessions.map((session) => session.sessionId)).toEqual(['remote-1']);
  });

  it('keeps first-seen remote tasks silent when they arrive before the island setting syncs', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
    });

    service.setDeviceSessions([deviceSession('running'), deviceSession('completed', 'remote-2')]);
    service.setEnabled(true);
    expect(playSound).not.toHaveBeenCalled();

    service.setDeviceSessions([deviceSession('completed'), deviceSession('completed', 'remote-2')]);
    expect(playSound).toHaveBeenCalledWith(DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds.complete, 0.58);
  });

  it('registers the remote-session channel on platforms without the native island', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const { initAgentIslandService } = await import('../service.js');
      initAgentIslandService({ getMainWindow: () => null });
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }

    const channels = mocks.ipcHandle.mock.calls.map(([channel]) => channel);
    expect(channels).toContain(AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL);
    expect(channels).not.toContain(AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL);
  });

  it('keeps the originating device when a remote island card opens its task', async () => {
    const { AgentIslandService } = await import('../service.js');
    setDeepLinkMainWindow(null);
    const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish: () => true } });
    service.setDeviceSessions([deviceSession('completed')]);
    (service as unknown as { focusSession(id: string): void }).focusSession('remote-1');
    expect(takePendingDeepLink()).toMatchObject({ type: 'session', id: 'remote-1', deviceId: 'device-a' });
    service.resetRuntimeState();
  });

  it.each(['none', 'disabled'].flatMap(choice =>
    [false, true].map(liveOnly => ({ choice, liveOnly }))))('keeps remote completions off OS notifications without an event sound (%j)', async ({ choice, liveOnly }) => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const playSound = vi.fn(() => true);
    const onDeviceSessionEvent = vi.fn();
    const liveActivity = { sync: vi.fn(), ownsAlerts: () => liveOnly };
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      liveActivity: liveActivity as unknown as AgentIslandLiveActivity,
      playSoundWithoutHelper: playSound,
      onDeviceSessionEvent,
    });
    if (liveOnly) service.setEnabled(false);
    else syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: choice !== 'disabled',
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete: { type: 'builtin', id: 'none' } },
    });
    service.setDeviceSessions([deviceSession('running')]);
    service.setDeviceSessions([deviceSession('completed')]);
    expect(playSound).not.toHaveBeenCalled();
    expect(onDeviceSessionEvent).not.toHaveBeenCalled();
  });

  it('hands observed transitions to desktop notifications when the island is off', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const onDeviceSessionEvent = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish },
      onDeviceSessionEvent,
    });
    service.setEnabled(false);

    service.setDeviceSessions([deviceSession('running')]);
    expect(onDeviceSessionEvent).not.toHaveBeenCalled();

    service.setDeviceSessions([deviceSession('completed')]);
    expect(onDeviceSessionEvent).toHaveBeenCalledTimes(1);
    expect(onDeviceSessionEvent).toHaveBeenCalledWith({
      sessionId: 'remote-1',
      deviceId: 'device-a',
      title: 'Fix login',
      deviceName: 'Studio Mac',
      kind: 'done',
    });
  });
});

it.each([{ botTaskCoordination: true, botPrivateReply: false }, { botPrivateReply: true }])('does not sound or mark attention for internal completion (%j), but surfaces a failure', async (agentMeta) => {
  const { AgentIslandService } = await import('../service.js');
  const publish = vi.fn(() => true);
  const playSound = vi.fn(() => true);
  const service = new AgentIslandService({ getMainWindow: () => null, nativeHost: { failed: false, publish, playSound } });
  syncEnabledForTest(service, publish);
  service.setSoundSettings({ volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume, enabled: true, sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
    complete: customSound('complete.wav'), error: customSound('error.wav') } });
  const meta = { sessionId: 'coordination', agentKind: 'codex' as const };
  service.handleAgentEvent(meta, { type: 'status', source: 'codex', data: { isRunning: true } });
  playSound.mockClear();
  service.handleAgentEvent(meta, { ...doneEvent(), agentMeta });
  expect(playSound).not.toHaveBeenCalled();
  expect(service.getSessionActivitySnapshot(meta.sessionId)?.attention).not.toBe(true);
  service.handleAgentEvent(meta, terminalErrorEvent('User action required'));
  expect(playSound).toHaveBeenCalledWith(customSound('error.wav'), 0.58);
});

it('preserves async pushes across Stop until their own settlement', async () => {
  const { AgentIslandService } = await import('../service.js');
  const ledger = createNotificationDismissalLedger({ pending: [], retired: [] }, () => {});
  ledger.record({ id: 'sync', sessionId: 'stopped', kind: 'needs-reply', requestIds: ['sync-request'] });
  ledger.record({ id: 'async', sessionId: 'stopped', kind: 'needs-reply', requestIds: ['async-request'] });
  vi.mocked(retireAnsweredMobileNotifications).mockImplementation((session, request) => ledger.resolve(session, request));
  vi.mocked(retireReadMobileNotifications).mockImplementation(session => ledger.read(session));
  try {
    const service = new AgentIslandService({ getMainWindow: () => null });
    service.handleUserPrompt({ sessionId: 'stopped', agentKind: 'codex' }, 'work');
    service.handleInteractionDismissed('stopped', 'sync-request');
    service.handleSessionStopped('stopped');
    expect(ledger.batch()).toEqual(['sync']);
    service.handleInteractionDismissed('stopped', 'async-request');
    expect(ledger.batch()).toEqual(['sync', 'async']);
  } finally {
    vi.mocked(retireAnsweredMobileNotifications).mockReset();
    vi.mocked(retireReadMobileNotifications).mockReset();
  }
});

describe('灵动岛点击优先唤起已拖出的副窗口', () => {
  function createMockWindow(options: {
    url: string;
    focused?: boolean;
    visible?: boolean;
    minimized?: boolean;
  }) {
    let focused = options.focused ?? false;
    let visible = options.visible ?? true;
    let minimized = options.minimized ?? false;
    let destroyed = false;
    let currentUrl = options.url;
    const send = vi.fn();
    const show = vi.fn(() => { visible = true; });
    const restore = vi.fn(() => { minimized = false; });
    const focus = vi.fn(() => { focused = true; });
    const moveTop = vi.fn();
    const setAlwaysOnTop = vi.fn();
    const webContentsListeners = new Map<string, Array<() => void>>();
    const win = {
      isDestroyed: () => destroyed,
      isFocused: () => focused,
      isVisible: () => visible,
      isMinimized: () => minimized,
      show,
      restore,
      focus,
      moveTop,
      setAlwaysOnTop,
      on: vi.fn(),
      once: vi.fn(),
      webContents: {
        isDestroyed: () => destroyed,
        isLoading: () => false,
        getURL: () => currentUrl,
        on: vi.fn((event: string, listener: () => void) => {
          const list = webContentsListeners.get(event) ?? [];
          list.push(listener);
          webContentsListeners.set(event, list);
        }),
        send,
      },
    } as unknown as BrowserWindow;
    return {
      win,
      send,
      show,
      restore,
      focus,
      setUrl: (next: string) => { currentUrl = next; },
      setFocused: (next: boolean) => { focused = next; },
      emitWebContents: (event: string) => {
        for (const listener of [...(webContentsListeners.get(event) ?? [])]) listener();
      },
      destroy: () => {
        destroyed = true;
        unregisterSecondaryAppWindow(win);
      },
    };
  }

  it('focuses an unfocused or minimized secondary window for a task instead of the main window, and falls back after closing', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/task-a', focused: true });
    const secondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=task-a#/cc-agent/task-a',
      focused: false,
      minimized: true,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(secondary.win, { bootSession: 'task-a', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.registerIpc();
      service.setAppFocused(true);
      mocks.browserWindowFromWebContents.mockReturnValue(main.win);
      await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: main.win.webContents }, 'task-a');
      service.handleUserPrompt({ sessionId: 'task-a', agentKind: 'codex' }, 'ship feature');

      (service as unknown as { focusSession(id: string): void }).focusSession('task-a');

      expect(secondary.restore).toHaveBeenCalledOnce();
      expect(secondary.focus).toHaveBeenCalledOnce();
      expect(secondary.send).not.toHaveBeenCalled();
      expect(main.focus).not.toHaveBeenCalled();
      expect(main.send).not.toHaveBeenCalled();

      secondary.destroy();
      service.setAppFocused(false);
      (service as unknown as { focusSession(id: string): void }).focusSession('task-a');
      expect(main.focus).toHaveBeenCalledOnce();
      expect(main.send).toHaveBeenCalledWith('deep-link:navigate', { type: 'session', id: 'task-a' });
    } finally {
      secondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('focuses a detached group-chat window and routes the clicked message anchor to it', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/other', focused: false });
    const secondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fgroups%2Fgrp-1#/bots/groups/grp-1',
      focused: false,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(secondary.win, { bootSession: '/bots/groups/grp-1', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.setGroupChat('grp-1', {
        groupId: 'grp-1',
        name: 'Release',
        messageId: 'msg-9',
        threadRootId: 'root-3',
        mentioned: true,
        preview: 'Ready to ship',
        lastMessageAt: Date.now(),
        members: [],
      });

      (service as unknown as { focusSession(id: string): void }).focusSession('chat-group:grp-1');

      expect(secondary.focus).toHaveBeenCalledOnce();
      expect(secondary.send).toHaveBeenCalledWith('deep-link:navigate', {
        type: 'chat-message',
        groupId: 'grp-1',
        messageId: 'msg-9',
        threadRootId: 'root-3',
      });
      expect(main.focus).not.toHaveBeenCalled();
      expect(main.send).not.toHaveBeenCalled();
    } finally {
      secondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('matches a detached remote companion window by companion identity without touching the main window', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/other', focused: false });
    const secondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fremote%2Fstudio%2Fbot-1#/bots/remote/studio/bot-1',
      focused: false,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(secondary.win, { bootSession: '/bots/remote/studio/bot-1', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.setCompanionChats([{
        sessionId: 'remote-bot-session',
        botId: 'bot-1',
        deviceId: 'studio',
        companion: { name: 'Ada', avatar: 'sparkles', avatarColor: '#6366f1' },
        visible: true,
        unread: true,
        lastMessageAt: Date.now(),
        preview: 'Done',
      }]);

      (service as unknown as { focusSession(id: string): void }).focusSession('remote-bot-session');

      expect(secondary.focus).toHaveBeenCalledOnce();
      expect(secondary.send).not.toHaveBeenCalled();
      expect(main.focus).not.toHaveBeenCalled();
      expect(main.send).not.toHaveBeenCalled();
    } finally {
      secondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('routes a split-pane session click to its secondary window and scopes entry-alert disposal to that window', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/main-task', focused: false });
    const secondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=pane-a#/cc-agent/pane-a',
      focused: false,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(secondary.win, { bootSession: 'pane-a', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.registerIpc();
      mocks.browserWindowFromWebContents.mockImplementation((sender: unknown) => {
        if (sender === secondary.win.webContents) return secondary.win;
        if (sender === main.win.webContents) return main.win;
        return null;
      });
      await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
        { sender: secondary.win.webContents },
        ['pane-a', 'pane-b'],
      );
      service.handleAgentEvent({ sessionId: 'pane-b', agentKind: 'codex' }, terminalErrorEvent('failed'));

      (service as unknown as { focusSession(id: string): void }).focusSession('pane-b');

      expect(secondary.focus).toHaveBeenCalledOnce();
      expect(main.focus).not.toHaveBeenCalled();
      expect(main.send).not.toHaveBeenCalled();
      expect(secondary.send).toHaveBeenCalledWith(
        'deep-link:navigate',
        expect.objectContaining({ type: 'session', id: 'pane-b', islandEntryId: expect.any(String) }),
      );
      const entryId = (secondary.send.mock.calls[0]?.[1] as { islandEntryId: string }).islandEntryId;

      const consumeHandler = registeredIpcHandler(AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL);
      expect(consumeHandler({ sender: main.win.webContents }, 'pane-b', entryId)).toEqual({
        ok: true,
        consumed: false,
      });
      expect(consumeHandler({ sender: secondary.win.webContents }, 'pane-b', entryId)).toEqual({
        ok: true,
        consumed: true,
      });
    } finally {
      secondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('navigates a files-view secondary window back to chat when its chat rail is collapsed, but keeps it when expanded', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/other', focused: false });
    const secondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=files-task#/cc-agent/files/files-task',
      focused: false,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(secondary.win, { bootSession: 'files-task', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.registerIpc();
      mocks.browserWindowFromWebContents.mockReturnValue(secondary.win);
      await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
        { sender: secondary.win.webContents },
        null,
      );

      (service as unknown as { focusSession(id: string): void }).focusSession('files-task');

      expect(secondary.focus).toHaveBeenCalledOnce();
      expect(secondary.send).toHaveBeenCalledWith('deep-link:navigate', { type: 'session', id: 'files-task' });
      expect(main.focus).not.toHaveBeenCalled();

      secondary.send.mockClear();
      secondary.setFocused(false);
      await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
        { sender: secondary.win.webContents },
        'files-task',
      );
      (service as unknown as { focusSession(id: string): void }).focusSession('files-task');

      expect(secondary.focus).toHaveBeenCalledTimes(2);
      expect(secondary.send).not.toHaveBeenCalled();
    } finally {
      secondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('delivers the clicked group message anchor once a booting group secondary window finishes boot navigation', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/other', focused: false });
    const secondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fgroups%2Fgrp-boot#/cc-agent/boot',
      focused: false,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(secondary.win, { bootSession: '/bots/groups/grp-boot', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.setGroupChat('grp-boot', {
        groupId: 'grp-boot',
        name: 'Boot Group',
        messageId: 'msg-42',
        threadRootId: 'root-7',
        mentioned: true,
        preview: 'Check this',
        lastMessageAt: Date.now(),
        members: [],
      });

      (service as unknown as { focusSession(id: string): void }).focusSession('chat-group:grp-boot');

      expect(secondary.focus).toHaveBeenCalledOnce();
      expect(secondary.send).not.toHaveBeenCalled();
      expect(main.focus).not.toHaveBeenCalled();

      secondary.setUrl(
        'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fgroups%2Fgrp-boot#/bots/groups/grp-boot',
      );
      secondary.emitWebContents('did-navigate-in-page');
      secondary.emitWebContents('did-navigate-in-page');

      expect(secondary.send).toHaveBeenCalledTimes(1);
      expect(secondary.send).toHaveBeenCalledWith('deep-link:navigate', {
        type: 'chat-message',
        groupId: 'grp-boot',
        messageId: 'msg-42',
        threadRootId: 'root-7',
      });
    } finally {
      secondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('raises a companion secondary window on settings (?settings=1) and forces navigation back to the conversation', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/other', focused: false });
    const secondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fbot-1#/bots/bot-1?settings=1',
      focused: false,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(secondary.win, { bootSession: '/bots/bot-1', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.setCompanionChats([{
        sessionId: 'bot-chat-1',
        botId: 'bot-1',
        deviceId: null,
        companion: { name: 'Ada', avatar: 'sparkles', avatarColor: '#6366f1' },
        visible: true,
        unread: true,
        lastMessageAt: Date.now(),
        preview: 'Hi',
      }]);

      (service as unknown as { focusSession(id: string): void }).focusSession('bot-chat-1');

      expect(secondary.focus).toHaveBeenCalledOnce();
      expect(secondary.send).toHaveBeenCalledWith('deep-link:navigate', {
        type: 'session',
        id: 'bot-chat-1',
      });
      expect(main.focus).not.toHaveBeenCalled();
      expect(main.send).not.toHaveBeenCalled();
    } finally {
      secondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('falls back to the main window instead of hijacking a secondary window that navigated away to another page or old companion session', async () => {
    const { AgentIslandService } = await import('../service.js');
    const publish = vi.fn(() => true);
    const main = createMockWindow({ url: 'http://localhost:5173/#/cc-agent/other', focused: false });
    const orcaSecondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/cc-agent/lead-1',
      focused: false,
    });
    const oldBotSecondary = createMockWindow({
      url: 'http://localhost:5173/?secondaryWindow=1&bootSession=%2Fbots%2Fbot-1#/bots/bot-1/session/bot-old',
      focused: false,
    });
    setDeepLinkMainWindow(main.win);
    registerSecondaryAppWindow(orcaSecondary.win, { bootSession: 'lead-1', bootDeviceId: null });
    registerSecondaryAppWindow(oldBotSecondary.win, { bootSession: '/bots/bot-1', bootDeviceId: null });
    try {
      const service = new AgentIslandService({
        getMainWindow: () => main.win,
        nativeHost: { failed: false, publish },
      });
      syncEnabledForTest(service, publish);
      service.registerIpc();
      mocks.browserWindowFromWebContents.mockImplementation((sender: unknown) => {
        if (sender === orcaSecondary.win.webContents) return orcaSecondary.win;
        if (sender === oldBotSecondary.win.webContents) return oldBotSecondary.win;
        if (sender === main.win.webContents) return main.win;
        return null;
      });

      await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
        { sender: orcaSecondary.win.webContents },
        ['lead-1', 'worker-1'],
      );
      orcaSecondary.setUrl('http://localhost:5173/?secondaryWindow=1&bootSession=lead-1#/bots/groups/g1');
      orcaSecondary.emitWebContents('did-navigate-in-page');
      await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)(
        { sender: orcaSecondary.win.webContents },
        'lead-1',
      );
      service.handleUserPrompt({ sessionId: 'lead-1', agentKind: 'codex' }, 'plan');

      (service as unknown as { focusSession(id: string): void }).focusSession('lead-1');

      expect(orcaSecondary.focus).not.toHaveBeenCalled();
      expect(orcaSecondary.send).not.toHaveBeenCalled();
      expect(main.focus).toHaveBeenCalledTimes(1);
      expect(main.send).toHaveBeenCalledWith('deep-link:navigate', { type: 'session', id: 'lead-1' });

      main.focus.mockClear();
      main.send.mockClear();
      service.setCompanionChats([{
        sessionId: 'bot-current',
        botId: 'bot-1',
        deviceId: null,
        companion: { name: 'Ada', avatar: 'sparkles', avatarColor: '#6366f1' },
        visible: true,
        unread: true,
        lastMessageAt: Date.now(),
        preview: 'New',
      }]);

      (service as unknown as { focusSession(id: string): void }).focusSession('bot-current');

      expect(oldBotSecondary.focus).not.toHaveBeenCalled();
      expect(oldBotSecondary.send).not.toHaveBeenCalled();
      expect(main.focus).toHaveBeenCalledTimes(1);
      expect(main.send).toHaveBeenCalledWith('deep-link:navigate', { type: 'session', id: 'bot-current' });
    } finally {
      orcaSecondary.destroy();
      oldBotSecondary.destroy();
      setDeepLinkMainWindow(null);
    }
  });

  it('reuses cached localized strings across streaming events and refreshes on locale switch', async () => {
    vi.useFakeTimers();
    try {
      const { setMainLocale } = await import('../../i18n.desktop.js');
      const { AgentIslandService } = await import('../service.js');
      setMainLocale('en');
      const published: AgentIslandDisplayState[] = [];
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: {
          failed: false,
          publish: (state) => {
            published.push(state);
            return true;
          },
          suspend: () => undefined,
        },
      });
      service.setEnabled(true);
      const meta = { sessionId: 'sess-locale-cache', agentKind: 'claude-code' };
      service.handleAgentEvent(meta, {
        type: 'status',
        source: 'claude-code',
        data: { isRunning: true, status: 'Running' },
      });
      const initialStrings = published.at(-1)?.strings;
      expect(initialStrings).toBeDefined();

      for (let i = 0; i < 100; i += 1) {
        service.handleAgentEvent(meta, textEvent(`chunk-${i} `, false));
      }
      vi.advanceTimersByTime(300);

      expect(published.at(-1)?.strings).toBe(initialStrings);

      setMainLocale('zh-CN');
      service.refreshLocalization();
      const refreshedStrings = published.at(-1)?.strings;
      expect(refreshedStrings).toBeDefined();
      expect(refreshedStrings).not.toBe(initialStrings);
      expect(refreshedStrings?.running).not.toBe(initialStrings?.running);
      service.handleAgentEvent(meta, {
        type: 'error',
        source: 'claude-code',
        data: { message: 'Upstream temporarily unavailable', willRetry: true, retryAttempt: 2, maxRetries: 3 },
      });
      vi.advanceTimersByTime(300);
      expect(published.at(-1)?.sessions.find(session => session.sessionId === meta.sessionId)?.compactDetail)
        .toBe('正在自动重试 · 2/3');
      setMainLocale('en');
    } finally {
      vi.useRealTimers();
    }
  });

  it('syncs sidebar visibility over IPC to Agent Island, Live Activity, menu bar, and sounds without distorting mobile counts', async () => {
    const { AgentIslandService } = await import('../service.js');
    const published: AgentIslandDisplayState[] = [];
    const liveActivityStates: Array<unknown> = [];
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const mainWebContents = { id: 1 } as unknown as Electron.WebContents;
    const otherWebContents = { id: 2 } as unknown as Electron.WebContents;
    const mainWindow = { isDestroyed: () => false, webContents: mainWebContents } as unknown as BrowserWindow;

    const service = new AgentIslandService({
      getMainWindow: () => mainWindow,
      liveActivity: {
        sync: (next: unknown) => { liveActivityStates.push(next); },
        setEnabled: vi.fn(),
        isSupported: () => true,
        ownsAlerts: () => false,
        notifyWindowVisible: vi.fn(),
        dispose: vi.fn(),
      } as unknown as AgentIslandLiveActivity,
      nativeHost: {
        failed: false,
        headless: false,
        publish: (display) => {
          published.push(display);
          return true;
        },
        playSound,
        suspend: () => undefined,
      },
    });
    service.registerDeviceSessionIpc();
    const handler = mocks.ipcHandle.mock.calls.find(
      ([channel]) => channel === AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL,
    )?.[1] as ((event: { sender: Electron.WebContents }, raw: unknown) => unknown) | undefined;
    expect(handler).toBeDefined();

    expect(() => handler!({ sender: mainWebContents }, { hiddenSessionIds: [] })).toThrow();
    expect(() => handler!({ sender: mainWebContents }, {
      dataOwnerId: 'test-owner', ownerGeneration: 1, hiddenSessionIds: [123], knownSessionIds: [],
      fallbackRules: { hideAutomations: false, hideTaskCreated: false, hideTeammates: false },
    })).toThrow();
    expect(handler!({ sender: otherWebContents }, { invalid: true })).toEqual({ ok: true });
    expect(handler!({ sender: mainWebContents }, {
      dataOwnerId: 'other-owner', ownerGeneration: 1, hiddenSessionIds: ['auto-1'], knownSessionIds: ['auto-1'],
      fallbackRules: { hideAutomations: true, hideTaskCreated: false, hideTeammates: false },
    })).toEqual({ ok: true });

    service.setEnabled(true);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        start: customSound('start.wav'),
        complete: customSound('complete.wav'),
        attention: customSound('attention.wav'),
        error: customSound('error.wav'),
      },
    });

    expect(handler!({ sender: mainWebContents }, {
      dataOwnerId: 'test-owner',
      ownerGeneration: 1,
      hiddenSessionIds: ['auto-1'],
      knownSessionIds: ['auto-1'],
      fallbackRules: { hideAutomations: true, hideTaskCreated: false, hideTeammates: false },
    })).toEqual({ ok: true });

    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'auto-1', agentKind: 'codex' }, {
      type: 'status', source: 'codex', data: { isRunning: true, status: 'Working' },
    });
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(service.getTaskOverview().map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(liveActivityStates.at(-1)).toMatchObject({ status: 'running', runningCount: 1 });
    expect(playSound).toHaveBeenCalledWith(customSound('start.wav'), 0.58);

    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'auto-1', agentKind: 'codex' }, doneEvent());
    expect(published.at(-1)?.sessions).toEqual([]);
    expect(service.getTaskOverview()).toEqual([]);
    expect(liveActivityStates.at(-1)).toBeNull();
    expect(playSound).not.toHaveBeenCalled();
    expect(service.getLocalTaskOverview().map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(service.getSessionActivitySnapshots()).toEqual([
      expect.objectContaining({ sessionId: 'auto-1', phase: 'completed', attention: true }),
    ]);

    handleInteractionRequestForTest(service, { sessionId: 'auto-1', agentKind: 'codex' }, {
      kind: 'ask_user_question',
      requestId: 'q-auto',
      questions: [{ question: 'Proceed?', header: 'Confirm', options: [], multiSelect: false }],
    });
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(liveActivityStates.at(-1)).toMatchObject({ status: 'attention', attentionCount: 1 });
    expect(playSound).toHaveBeenCalledWith(customSound('attention.wav'), 0.58);

    service.handleInteractionDismissed('auto-1', 'q-auto');
    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'auto-1', agentKind: 'codex' }, doneEvent());
    expect(published.at(-1)?.sessions).toEqual([]);
    expect(playSound).not.toHaveBeenCalled();

    handler!({ sender: mainWebContents }, {
      dataOwnerId: 'test-owner',
      ownerGeneration: 1,
      hiddenSessionIds: [],
      knownSessionIds: ['auto-1'],
      fallbackRules: { hideAutomations: false, hideTaskCreated: false, hideTeammates: false },
    });
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(playSound).not.toHaveBeenCalled();
  }, 20_000);

  it('uses sidebar fallbackRules for brand-new local tasks not yet synced from renderer while exempting pinned tasks', async () => {
    const { AgentIslandService } = await import('../service.js');
    const published: AgentIslandDisplayState[] = [];
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    let resolveChildFacts!: (facts: AgentIslandSessionSidebarFacts) => void;
    const childFacts = new Promise<AgentIslandSessionSidebarFacts>((resolve) => {
      resolveChildFacts = resolve;
    });
    const readSessionSidebarFacts = vi.fn(async (sessionId: string) => {
      if (sessionId === 'new-child') {
        return childFacts;
      }
      if (sessionId === 'new-pinned-child') {
        return {
          source: 'desktop',
          title: 'Pinned child',
          pinnedAt: 1_000,
          hasCreatedBySession: true,
          workingDir: '/repo',
          projectDir: '/repo',
          companionRole: null,
        };
      }
      return null;
    });

    const service = new AgentIslandService({
      getMainWindow: () => null,
      readSessionSidebarFacts,
      nativeHost: {
        failed: false,
        headless: false,
        publish: (display) => {
          published.push(display);
          return true;
        },
        playSound,
        suspend: () => undefined,
      },
    });
    service.setEnabled(true);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: { ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds, complete: customSound('complete.wav') },
    });
    service.setSidebarVisibility({
      hiddenSessionIds: [],
      knownSessionIds: [],
      fallbackRules: { hideAutomations: false, hideTaskCreated: true, hideTeammates: false },
    });

    service.handleAgentEvent({ sessionId: 'new-child', agentKind: 'codex' }, {
      type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' },
    });
    service.handleAgentEvent({ sessionId: 'new-pinned-child', agentKind: 'codex' }, {
      type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' },
    });
    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'new-child', agentKind: 'codex' }, doneEvent());
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).not.toContain('new-child');
    expect(playSound).not.toHaveBeenCalledWith(customSound('complete.wav'), 0.58);

    resolveChildFacts({
      source: 'desktop', title: 'Child task', pinnedAt: null, hasCreatedBySession: true,
      workingDir: '/repo', projectDir: '/repo', companionRole: null,
    });
    await Promise.resolve();
    await Promise.resolve();
    service.handleAgentEvent({ sessionId: 'new-pinned-child', agentKind: 'codex' }, doneEvent());

    expect(service.getTaskOverview().map((s) => s.sessionId)).toEqual(['new-pinned-child']);
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toEqual(['new-pinned-child']);
  }, 20_000);

  it('hides group bot and group-origin local tasks under hideGroupChat fallback rules', async () => {
    const { isLocalSessionHiddenByFallbackRules } = await import('../sidebarFacts.js');
    const rules = {
      hideAutomations: false,
      hideIm: false,
      hideTaskCreated: false,
      hideGroupChat: true,
      hideTeammates: false,
    };
    expect(isLocalSessionHiddenByFallbackRules({
      source: 'bot', title: 'Group lane', pinnedAt: null, hasCreatedBySession: false,
      workingDir: '/repo', projectDir: '/repo', companionRole: 'group',
    }, rules)).toBe(true);
    expect(isLocalSessionHiddenByFallbackRules({
      source: 'desktop', title: 'Group child', pinnedAt: null, hasCreatedBySession: true,
      createdByGroup: true, workingDir: '/repo', projectDir: '/repo', companionRole: null,
    }, rules)).toBe(true);
    expect(isLocalSessionHiddenByFallbackRules({
      source: 'desktop', title: 'Group Cindy root', pinnedAt: null, hasCreatedBySession: false,
      isGroupAssistant: true, workingDir: '/repo', projectDir: '/repo', companionRole: null,
    }, rules)).toBe(true);
    expect(isLocalSessionHiddenByFallbackRules({
      source: 'desktop', title: 'Pinned group Cindy root', pinnedAt: 1, hasCreatedBySession: false,
      isGroupAssistant: true, workingDir: '/repo', projectDir: '/repo', companionRole: null,
    }, rules)).toBe(false);
    expect(isLocalSessionHiddenByFallbackRules({
      source: 'desktop', title: 'Private buddy child', pinnedAt: null, hasCreatedBySession: true,
      createdByGroup: false, workingDir: '/repo', projectDir: '/repo', companionRole: null,
    }, rules)).toBe(false);
  });

  it('keeps brand-new task-created local tasks visible on the island when awaiting permission or errored under hideTaskCreated', async () => {
    const { AgentIslandService } = await import('../service.js');
    const published: AgentIslandDisplayState[] = [];
    const readSessionSidebarFacts = vi.fn(async () => ({
      source: 'desktop',
      title: 'Child task',
      pinnedAt: null,
      hasCreatedBySession: true,
      workingDir: '/repo',
      projectDir: '/repo',
      companionRole: null,
    }));

    const service = new AgentIslandService({
      getMainWindow: () => null,
      readSessionSidebarFacts,
      nativeHost: {
        failed: false,
        headless: false,
        publish: (display) => {
          published.push(display);
          return true;
        },
        playSound: () => true,
        suspend: () => undefined,
      },
    });
    service.setEnabled(true);
    service.setSidebarVisibility({
      hiddenSessionIds: [],
      knownSessionIds: [],
      fallbackRules: { hideAutomations: false, hideIm: false, hideTaskCreated: true, hideTeammates: false },
    });

    service.handleAgentEvent({ sessionId: 'child-perm', agentKind: 'codex' }, {
      type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' },
    });
    service.handleAgentEvent({ sessionId: 'child-err', agentKind: 'codex' }, {
      type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' },
    });
    service.handleAgentEvent({ sessionId: 'child-done', agentKind: 'codex' }, {
      type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' },
    });
    await Promise.resolve();
    await Promise.resolve();

    handleInteractionRequestForTest(service, { sessionId: 'child-perm', agentKind: 'codex' }, {
      requestId: 'req-perm-1',
      kind: 'permission',
      toolName: 'Bash',
      input: { command: 'rm -rf tmp' },
    });
    service.handleAgentEvent({ sessionId: 'child-err', agentKind: 'codex' }, {
      type: 'error',
      source: 'codex',
      data: { message: 'model unavailable' },
    });
    service.handleAgentEvent({ sessionId: 'child-done', agentKind: 'codex' }, doneEvent());

    expect(published.at(-1)?.sessions.map((s) => s.sessionId).sort()).toEqual([
      'child-err',
      'child-perm',
    ]);
    expect(service.getTaskOverview().map((s) => s.sessionId).sort()).toEqual([
      'child-err',
      'child-perm',
    ]);
  }, 20_000);

  it('reveals and plays sound immediately when an already-hidden task-created session enters permission, plugin_setup, input_handoff, or error even with main window closed', async () => {
    const { AgentIslandService } = await import('../service.js');
    const published: AgentIslandDisplayState[] = [];
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: {
        failed: false,
        headless: false,
        publish: (display) => {
          published.push(display);
          return true;
        },
        playSound,
        suspend: () => undefined,
      },
    });
    service.setEnabled(true);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        attention: customSound('attention.wav'),
        error: customSound('error.wav'),
        complete: customSound('complete.wav'),
      },
    });
    service.setSidebarVisibility({
      hiddenSessionIds: ['child-perm', 'child-plugin', 'child-handoff', 'child-err', 'auto-child'],
      knownSessionIds: ['child-perm', 'child-plugin', 'child-handoff', 'child-err', 'auto-child'],
      taskCreatedOnlyHiddenSessionIds: ['child-perm', 'child-plugin', 'child-handoff', 'child-err'],
      fallbackRules: { hideAutomations: true, hideIm: false, hideTaskCreated: true, hideTeammates: false },
    });

    for (const id of ['child-perm', 'child-plugin', 'child-handoff', 'child-err', 'auto-child']) {
      service.handleAgentEvent({ sessionId: id, agentKind: 'codex' }, {
        type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' },
      });
    }
    playSound.mockClear();

    handleInteractionRequestForTest(service, { sessionId: 'auto-child', agentKind: 'codex' }, {
      requestId: 'req-auto',
      kind: 'permission',
      toolName: 'Bash',
      input: { command: 'echo auto' },
    });
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).not.toContain('auto-child');
    expect(playSound).not.toHaveBeenCalled();

    handleInteractionRequestForTest(service, { sessionId: 'child-perm', agentKind: 'codex' }, {
      requestId: 'req-child-perm',
      kind: 'permission',
      toolName: 'Bash',
      input: { command: 'rm -rf tmp' },
    });
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toContain('child-perm');
    expect(playSound).toHaveBeenCalledWith(customSound('attention.wav'), 0.58);

    service.handlePluginSetupInteraction('child-plugin', 'req-plugin', 'Configure plugin', 'plugin_setup');
    service.handlePluginSetupInteraction('child-handoff', 'req-handoff', 'Need user input', 'input_handoff');
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toContain('child-plugin');
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toContain('child-handoff');

    playSound.mockClear();
    service.handleAgentEvent({ sessionId: 'child-err', agentKind: 'codex' }, {
      type: 'error',
      source: 'codex',
      data: { message: 'upstream failed' },
    });
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toContain('child-err');
    expect(playSound).toHaveBeenCalledWith(customSound('error.wav'), 0.58);

    playSound.mockClear();
    service.handleInteractionDismissed('child-perm', 'req-child-perm');
    service.handleAgentEvent({ sessionId: 'child-perm', agentKind: 'codex' }, doneEvent());
    expect(published.at(-1)?.sessions.map((s) => s.sessionId)).not.toContain('child-perm');
    expect(playSound).not.toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
  }, 20_000);

  it('re-hides a task-created session after approval and completion even if renderer pushed a snapshot during wait and main window stays open or closes', async () => {
    const { AgentIslandService } = await import('../service.js');
    for (const closeMainWindowBeforeApproval of [false, true]) {
      const published: AgentIslandDisplayState[] = [];
      const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
      let mainWindow: BrowserWindow | null = {
        webContents: { send: vi.fn() },
        isDestroyed: () => false,
        isFocused: () => false,
        isVisible: () => true,
      } as unknown as BrowserWindow;
      const service = new AgentIslandService({
        getMainWindow: () => mainWindow,
        nativeHost: {
          failed: false,
          headless: false,
          publish: (display) => {
            published.push(display);
            return true;
          },
          playSound,
          suspend: () => undefined,
        },
      });
      service.setEnabled(true);
      service.setSoundSettings({
        volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
        enabled: true,
        sounds: {
          ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
          attention: customSound('attention.wav'),
          complete: customSound('complete.wav'),
        },
      });
      service.setSidebarVisibility({
        hiddenSessionIds: ['child-perm'],
        knownSessionIds: ['child-perm'],
        taskCreatedOnlyHiddenSessionIds: ['child-perm'],
        fallbackRules: { hideAutomations: false, hideIm: false, hideTaskCreated: true, hideTeammates: false },
      });

      service.handleAgentEvent({ sessionId: 'child-perm', agentKind: 'codex' }, {
        type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' },
      });
      playSound.mockClear();

      handleInteractionRequestForTest(service, { sessionId: 'child-perm', agentKind: 'codex' }, {
        requestId: 'req-child-perm',
        kind: 'permission',
        toolName: 'Bash',
        input: { command: 'ls' },
      });
      expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toContain('child-perm');
      expect(playSound).toHaveBeenCalledWith(customSound('attention.wav'), 0.58);

      playSound.mockClear();
      service.setSidebarVisibility({
        hiddenSessionIds: ['child-perm', 'other-child'],
        knownSessionIds: ['child-perm', 'other-child'],
        taskCreatedOnlyHiddenSessionIds: ['child-perm', 'other-child'],
        fallbackRules: { hideAutomations: false, hideIm: false, hideTaskCreated: true, hideTeammates: false },
      });
      expect(published.at(-1)?.sessions.map((s) => s.sessionId)).toContain('child-perm');
      expect(playSound).not.toHaveBeenCalled();

      if (closeMainWindowBeforeApproval) {
        mainWindow = null;
      }

      service.handleInteractionDismissed('child-perm', 'req-child-perm');
      service.handleAgentEvent({ sessionId: 'child-perm', agentKind: 'codex' }, doneEvent());
      expect(published.at(-1)?.sessions.map((s) => s.sessionId)).not.toContain('child-perm');
      expect(published.at(-1)?.displaySurface).not.toBe('completionCard');
      expect(playSound).not.toHaveBeenCalledWith(customSound('complete.wav'), 0.58);

      playSound.mockClear();
      service.handleAgentEvent({ sessionId: 'child-perm', agentKind: 'codex' }, {
        type: 'status', source: 'codex', data: { isRunning: true, status: 'Running next turn' },
      });
      service.handleAgentEvent({ sessionId: 'child-perm', agentKind: 'codex' }, doneEvent());
      expect(published.at(-1)?.sessions.map((s) => s.sessionId)).not.toContain('child-perm');
      expect(published.at(-1)?.displaySurface).not.toBe('completionCard');
      expect(playSound).not.toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    }
  }, 20_000);

  it('invalidates pending local manual unread mark when cleared during DB lookup and preserves manual unread on native visibility refocus', async () => {
    const { AgentIslandService } = await import('../service.js');
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
      webContents: { id: 901 },
    } as unknown as BrowserWindow;
    const service = new AgentIslandService({
      getMainWindow: () => focusedWindow,
      nativeHost: { failed: false, publish: () => true, playSound: () => true },
    });
    service.setEnabled(true);
    service.registerIpc();

    const lookup = Promise.withResolvers<{ status: string; title: string; archivedAt: null }>();
    mocks.getSessionRowSnapshot.mockImplementationOnce(() => lookup.promise as never);

    const pendingMark = service.handleManualUnreadMarked('s-race-local');
    service.handleSessionAttentionCleared('s-race-local', 'explicit');
    lookup.resolve({ status: 'active', title: 'Race', archivedAt: null });

    expect(await pendingMark).toEqual({ marked: false });
    expect(service.listManualUnreadSessionIds()).not.toContain('s-race-local');

    const remoteOldTokenLookup = Promise.withResolvers<{ status: string; title: string; archivedAt: null }>();
    mocks.getSessionRowSnapshot.mockImplementationOnce(() => remoteOldTokenLookup.promise as never);
    const pendingMarkWithOldRemote = service.handleManualUnreadMarked('s-race-remote-old');
    service.handleSessionAttentionCleared('s-race-remote-old', 'explicit', 'turn-old-1', { fromRemote: true });
    remoteOldTokenLookup.resolve({ status: 'active', title: 'Remote Old', archivedAt: null });
    const markedOldRemote = await pendingMarkWithOldRemote;
    expect(markedOldRemote.marked).toBe(true);
    expect(service.listManualUnreadSessionIds()).toContain('s-race-remote-old');

    const remoteTokenlessLookup = Promise.withResolvers<{ status: string; title: string; archivedAt: null }>();
    mocks.getSessionRowSnapshot.mockImplementationOnce(() => remoteTokenlessLookup.promise as never);
    const pendingMarkWithTokenlessRemote = service.handleManualUnreadMarked('s-race-remote-tokenless');
    service.handleSessionAttentionCleared('s-race-remote-tokenless', 'explicit', undefined, { fromRemote: true });
    remoteTokenlessLookup.resolve({ status: 'active', title: 'Remote Tokenless', archivedAt: null });
    const markedTokenlessRemote = await pendingMarkWithTokenlessRemote;
    expect(markedTokenlessRemote.marked).toBe(true);
    expect(service.listManualUnreadSessionIds()).toContain('s-race-remote-tokenless');

    mocks.getSessionRowSnapshot.mockResolvedValueOnce({
      status: 'active',
      title: 'Split',
      archivedAt: null,
    } as never);
    const marked = await service.handleManualUnreadMarked('s-split-manual');
    expect(marked.marked).toBe(true);
    expect(marked.completionToken).toMatch(/^manual:/);

    mocks.browserWindowFromWebContents.mockReturnValue(focusedWindow);
    const setVisibleHandler = registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL);
    await setVisibleHandler({ sender: focusedWindow.webContents }, ['s-split-manual', 's-other']);

    expect(service.listManualUnreadSessionIds()).toContain('s-split-manual');
    const replayed: unknown[] = [];
    service.replaySessionActivity((payload) => replayed.push(payload));
    expect(replayed).toContainEqual(
      expect.objectContaining({
        sessionId: 's-split-manual',
        phase: 'completed',
        attention: true,
        completionToken: marked.completionToken,
      }),
    );
  });

  it('invokes onMarked before publishing manual unread session activity snapshots', async () => {
    const { AgentIslandService } = await import('../service.js');
    const order: string[] = [];
    const focusedWindow = {
      isDestroyed: () => false,
      isFocused: () => true,
      webContents: { id: 902 },
    } as unknown as BrowserWindow;
    const service = new AgentIslandService({
      getMainWindow: () => focusedWindow,
      nativeHost: { failed: false, publish: () => true, playSound: () => true },
      onSessionActivityChange: (activity) => {
        if (activity.some((item) => item.sessionId === 's-order' && item.attention)) {
          order.push('publish-activity');
        }
      },
    });
    service.setEnabled(true);
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({
      status: 'active',
      title: 'Order Test',
      archivedAt: null,
    } as never);

    const marked = await service.handleManualUnreadMarked('s-order', (result) => {
      order.push(`marked:${result.completionToken}`);
    });

    expect(marked.marked).toBe(true);
    expect(marked.completionToken).toMatch(/^manual:/);
    expect(order).toEqual([`marked:${marked.completionToken}`, 'publish-activity']);
  }, 20_000);
});

describe('restored unread results in the phone share', () => {
  const storageDirs: string[] = [];
  afterEach(() => {
    mocks.isSessionNotificationsMutedSync.mockReturnValue(false);
    for (const dir of storageDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function launch(dir: string) {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
      getManualUnreadStorageScope: () => ({ userDataDir: dir, ownerId: 'test-owner' }),
    });
    service.setEnabled(false);
    return service;
  }

  async function drainEventLoop() {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  async function persistUnreadResults(
    sessionIds: string[],
    expectedUnread = sessionIds.length,
    row: { title: string | null; source?: string } = { title: 'Weekly report' },
  ) {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-unread-'));
    storageDirs.push(dir);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', archivedAt: null, ...row } as never);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' });
    const before = await launch(dir);
    for (const sessionId of sessionIds) {
      before.handleUserPrompt({ sessionId, agentKind: 'codex' }, 'write the report');
      before.handleAgentEvent({ sessionId, agentKind: 'codex' }, textEvent('Report ready.', true));
      before.handleAgentEvent({ sessionId, agentKind: 'codex' }, doneEvent());
      expect((await before.handleManualUnreadMarked(sessionId)).marked).toBe(true);
    }
    expect(before.getForegroundTaskActivity()).toMatchObject({ unreadCount: expectedUnread });
    before.resetRuntimeState();
    return dir;
  }

  async function restartWithUnreadResults(
    sessionIds: string[],
    expectedUnread = sessionIds.length,
    row?: { title: string | null; source?: string },
  ) {
    const after = await launch(await persistUnreadResults(sessionIds, expectedUnread, row));
    after.subscribeTaskOverview(() => { after.getLocalTaskOverview(); });
    after.getForegroundTaskActivity();
    await vi.waitFor(() => expect(after.getForegroundTaskActivity()).toMatchObject({ unreadCount: expectedUnread }));
    return after;
  }

  it('keeps a completed task in phone snapshots across idle release until the matching read', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-unread-'));
    storageDirs.push(dir);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Report', archivedAt: null } as never);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' });
    const service = await launch(dir);
    const meta = { sessionId: 'idle', agentKind: 'codex' } as const;
    service.handleUserPrompt(meta, 'write the report');
    service.handleAgentEvent(meta, textEvent('Ready.', true));
    service.handleAgentEvent(meta, doneEvent());
    const token = service.getLocalTaskOverview()[0]?.completionToken;
    expect(token).toBeTruthy();
    service.handleSessionClosed(meta.sessionId, { reason: 'process-closed' });
    const expected = [expect.objectContaining({
      sessionId: 'idle', isTurnRunning: false, activityAttention: true,
      activityPhase: 'completed', activityCompletionToken: token,
    })];
    expect(service.listPublishableActiveSessions()).toEqual(expected);
    service.handleSessionAttentionCleared('idle', 'explicit', 'previous', { fromRemote: true });
    expect(service.listPublishableActiveSessions()).toEqual(expected);
    service.handleSessionAttentionCleared('idle', 'explicit', token, { fromRemote: true });
    expect(service.listPublishableActiveSessions()).toEqual([]);
  });

  it('keeps counting an unread result after the desktop restarts, under its real title', async () => {
    const service = await restartWithUnreadResults(['s1']);
    expect(service.getForegroundTaskActivity()).toMatchObject({
      waitingCount: 0, unreadCount: 1, runningCount: 0,
      selected: { sessionId: 's1', title: 'Weekly report', status: 'completed' },
    });
  });

  it('stops counting a restored result once it is read, archived or snoozed', async () => {
    const read = await restartWithUnreadResults(['read-1']);
    read.handleSessionAttentionCleared('read-1', 'explicit');
    expect(read.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });

    const archived = await restartWithUnreadResults(['archived-1']);
    archived.handleSessionStatusChanged('archived-1', 'archived');
    expect(archived.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });

    const snoozed = await restartWithUnreadResults(['snoozed-1']);
    mocks.readSessionInboxFacts.mockResolvedValue({
      status: 'active', kind: 'task', snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      snoozedAt: new Date().toISOString(), userSendAt: null,
    });
    snoozed.handleSessionInboxFactsChanged('snoozed-1');
    await vi.waitFor(() => expect(snoozed.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null }));
  });

  it('counts a restored result once and moves it to running when a new turn starts', async () => {
    const service = await restartWithUnreadResults(['s1']);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'add the charts');
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, runningCount: 1 });
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Charts added.', true));
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    expect(service.getLocalTaskOverview().filter((row) => row.sessionId === 's1')).toHaveLength(1);
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1, runningCount: 0 });
  });

  it.each([null, 'New maker'])('reads a restored result titled %s a bounded number of times', async (title) => {
    const service = await restartWithUnreadResults(['s1'], 1, { title });
    vi.useFakeTimers();
    let pending: ReturnType<typeof setTimeout> | undefined;
    try {
      service.subscribeTaskOverview(() => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = undefined;
          service.getForegroundTaskActivity();
        }, 80);
      });
      await vi.advanceTimersByTimeAsync(0);
      mocks.getSessionRowSnapshot.mockClear();
      service.getForegroundTaskActivity();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.getSessionRowSnapshot.mock.calls.length).toBeLessThanOrEqual(1);
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1, selected: { sessionId: 's1' } });
    } finally {
      clearTimeout(pending);
      vi.useRealTimers();
    }
  });

  it('reads a restored result again after its first lookup finds no row yet', async () => {
    const service = await launch(await persistUnreadResults(['s1']));
    mocks.getSessionRowSnapshot.mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ status: 'active', title: 'Weekly report', archivedAt: null } as never);
    const changed = vi.fn();
    service.subscribeTaskOverview(changed);
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    changed.mockClear();
    service.getForegroundTaskActivity();
    await vi.waitFor(() => expect(service.getForegroundTaskActivity()).toMatchObject({
      unreadCount: 1, selected: { sessionId: 's1', title: 'Weekly report' },
    }));
    expect(changed).toHaveBeenCalled();
  });

  it('keeps caching an empty lookup for a live task as before', async () => {
    mocks.getSessionRowSnapshot.mockReset().mockResolvedValue(null);
    const dir = mkdtempSync(path.join(tmpdir(), 'island-unread-'));
    storageDirs.push(dir);
    const service = await launch(dir);
    service.handleUserPrompt({ sessionId: 'live-1', agentKind: 'codex' }, 'write the report');
    await settleAsyncReads();
    const cache = (service as unknown as { metadataCache: Map<string, { title: unknown; companion?: unknown }> }).metadataCache;
    expect(mocks.getSessionRowSnapshot).toHaveBeenCalledWith('live-1');
    expect(cache.get('live-1')).toMatchObject({ title: null, companion: null });
  });

  it.each([
    ['is missing', () => Promise.resolve(null)],
    ['cannot be read', () => Promise.reject(new Error('locked'))],
  ])('stops looking up a restored result whose row %s', async (_label, lookup) => {
    const service = await launch(await persistUnreadResults(['s1']));
    mocks.getSessionRowSnapshot.mockReset().mockImplementation(lookup as never);
    vi.useFakeTimers();
    let pending: ReturnType<typeof setTimeout> | undefined;
    try {
      service.subscribeTaskOverview(() => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = undefined;
          service.getForegroundTaskActivity();
        }, 80);
      });
      service.getForegroundTaskActivity();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.getSessionRowSnapshot.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      clearTimeout(pending);
      vi.useRealTimers();
    }
  });

  it('waits for the companion lookup before counting a restored result that only has a title patch', async () => {
    const dir = await persistUnreadResults(['group-1']);
    const row = Promise.withResolvers<unknown>();
    mocks.getSessionRowSnapshot.mockImplementation(() => row.promise as never);
    mocks.readAgentIslandCompanion.mockResolvedValue({ botId: 'bot', groupId: 'group',
      companion: { name: 'Chris', groupName: 'Product', hue: 'blue', glyph: 'C', glyphIsInitial: true } });
    const service = await launch(dir);
    service.handleSessionMetadataPatch('group-1', { title: 'Product chat' });
    service.getForegroundTaskActivity();
    await vi.waitFor(() => expect(mocks.readSessionInboxFacts).toHaveBeenCalledWith('group-1'));
    await drainEventLoop();
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });

    row.resolve({ status: 'active', title: 'Product chat', archivedAt: null, source: 'bot' });
    await vi.waitFor(() => expect(mocks.readAgentIslandCompanion).toHaveBeenCalledWith('group-1'));
    await drainEventLoop();
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });
  });

  it('keeps unread plugin pages out of the phone share', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-unread-'));
    storageDirs.push(dir);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Sales board', archivedAt: null, source: 'plugin-page' } as never);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' });
    const service = await launch(dir);
    service.handlePageSessionUpdate('page-1', 'completed');
    service.getForegroundTaskActivity();
    await vi.waitFor(() => expect(mocks.getSessionRowSnapshot).toHaveBeenCalledWith('page-1'));
    await drainEventLoop();
    service.getForegroundTaskActivity();
    await drainEventLoop();
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });
  });

  it('keeps restored Orca Worker and muted results out of the phone share', async () => {
    markKnownOrcaWorkerSession('worker-1');
    mocks.isSessionNotificationsMutedSync.mockImplementation((id: string) => id === 'muted-1');
    const service = await restartWithUnreadResults(['s1', 'worker-1', 'muted-1'], 1);
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1, selected: { sessionId: 's1' } });
  });
});

describe('completed unread handed off across a restart', () => {
  const storageDirs: string[] = [];
  afterEach(() => {
    for (const dir of storageDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  type Internal = { state: { remoteUnreadTerminals: Map<string, { completionToken?: string; lastActivityAt: number; manual?: boolean; completionNotification?: string }> } };
  const terminal = (service: AgentIslandService, sessionId = 's1') =>
    (service as unknown as Internal).state.remoteUnreadTerminals.get(sessionId);
  const handoffLeft = (dir: string) => (readdirSync(dir, { recursive: true }) as string[])
    .some((name) => name.endsWith('completed-unread-handoff.json') || name.endsWith('completed-unread-handoff.json.bak'));

  async function launch(dir: string, sounds = { native: vi.fn(() => true), helper: vi.fn() }) {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined, playSound: sounds.native },
      playSoundWithoutHelper: sounds.helper,
      getManualUnreadStorageScope: () => ({ userDataDir: dir, ownerId: 'test-owner' }),
    });
    service.setEnabled(false);
    return service;
  }

  async function quitWithUnreadResult(agentKind?: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-handoff-'));
    storageDirs.push(dir);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Weekly report', archivedAt: null, ...(agentKind ? { agentKind } : {}) } as never);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' });
    const before = await launch(dir);
    before.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'write the report');
    before.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Report ready.', true));
    before.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    expect(before.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
    const token = before.getLocalTaskOverview()[0]?.completionToken;
    expect(token).toBeTruthy();
    handOffCompletedUnread();
    expect(handoffLeft(dir)).toBe(true);
    before.resetRuntimeState();
    return { dir, token };
  }

  async function restart(dir: string, sounds?: { native: ReturnType<typeof vi.fn>; helper: ReturnType<typeof vi.fn> }) {
    const service = await launch(dir, sounds);
    service.subscribeTaskOverview(() => { service.getLocalTaskOverview(); });
    service.getForegroundTaskActivity();
    await vi.waitFor(() => expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1, selected: { sessionId: 's1' } }));
    return service;
  }

  it('keeps an unread result through two restarts without renewing its token or deadline', async () => {
    const { dir, token } = await quitWithUnreadResult();
    const first = await restart(dir);
    const restored = terminal(first);
    expect(restored).toMatchObject({ completionToken: token, completionNotification: 'silent' });
    expect(restored?.manual).toBeUndefined();
    expect(handoffLeft(dir)).toBe(false);
    handOffCompletedUnread();
    first.resetRuntimeState();
    const second = await restart(dir);
    expect(terminal(second)).toMatchObject({ completionToken: token, lastActivityAt: restored?.lastActivityAt });
    expect(second.listManualUnreadSessionIds()).not.toContain('s1');
  });

  it('restores silently', async () => {
    const { dir } = await quitWithUnreadResult();
    const sounds = { native: vi.fn(() => true), helper: vi.fn() };
    mocks.tapWindowBroadcast.mockClear();
    await restart(dir, sounds);
    expect(sounds.native).not.toHaveBeenCalled();
    expect(sounds.helper).not.toHaveBeenCalled();
    const relayed = mocks.tapWindowBroadcast.mock.calls
      .filter(([channel, payload]) => channel === SESSION_ACTIVITY_CHANNEL && (payload as { sessionId?: string }).sessionId === 's1');
    for (const [, payload] of relayed) expect(payload).toMatchObject({ completionNotification: 'silent' });
  });

  it('clears a restored result read before or after it is restored, or archived', async () => {
    const early = await quitWithUnreadResult();
    const readFirst = await launch(early.dir);
    readFirst.handleSessionAttentionCleared('s1', 'explicit');
    expect(terminal(readFirst)).toBeUndefined();
    expect(readFirst.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0 });

    const late = await quitWithUnreadResult();
    const readLater = await restart(late.dir);
    readLater.handleSessionAttentionCleared('s1', 'explicit');
    expect(readLater.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });
    expect(readLater.getLocalTaskActivitySnapshots().some((row) => row.sessionId === 's1' && row.attention)).toBe(false);

    const archived = await quitWithUnreadResult();
    const archivedLater = await restart(archived.dir);
    archivedLater.handleSessionStatusChanged('s1', 'archived');
    expect(archivedLater.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, selected: null });
    expect(archivedLater.getTaskOverview().some((row) => row.sessionId === 's1' && row.attention)).toBe(false);
  });

  it('drops a restored result when a new round starts, even if that round is interrupted', async () => {
    const { dir, token } = await quitWithUnreadResult();
    const service = await restart(dir);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'add the charts');
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0, runningCount: 1 });
    service.handleSessionStopped('s1');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, {
      type: 'status', source: 'codex', data: { isRunning: false, status: 'Stopped' },
    } as AgentEvent);
    service.handleSessionClosed('s1', { reason: 'process-closed' });
    expect(terminal(service)?.completionToken).not.toBe(token);
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0 });
    expect(service.getLocalTaskActivitySnapshots().some((row) => row.completionToken === token)).toBe(false);
  });

  it.each([
    ['before its lookups finish', true],
    ['right after launch without reading anything', false],
  ])('hands off a restored result again when quitting %s', async (_label, startLookups) => {
    const { dir, token } = await quitWithUnreadResult();
    const firstRestored = await (async () => {
      const probe = await restart(dir);
      const restored = terminal(probe);
      handOffCompletedUnread();
      probe.resetRuntimeState();
      return restored;
    })();
    mocks.getSessionRowSnapshot.mockImplementation(() => new Promise(() => undefined) as never);
    mocks.readSessionInboxFacts.mockImplementation(() => new Promise(() => undefined));
    const early = await launch(dir);
    if (startLookups) early.getForegroundTaskActivity();
    handOffCompletedUnread();
    early.resetRuntimeState();
    mocks.getSessionRowSnapshot.mockReset().mockResolvedValue({ status: 'active', title: 'Weekly report', archivedAt: null } as never);
    mocks.readSessionInboxFacts.mockReset().mockResolvedValue({ status: 'active', kind: 'task' });
    const later = await restart(dir);
    expect(terminal(later)).toMatchObject({ completionToken: token, lastActivityAt: firstRestored?.lastActivityAt });
  });

  it('shows the real engine of a restored result in the desktop overview', async () => {
    const { dir } = await quitWithUnreadResult('codex');
    const service = await restart(dir);
    await vi.waitFor(() => expect(service.getTaskOverview().find((row) => row.sessionId === 's1')?.agentKind).toBe('codex'));
  });

  it('sorts a restored result among the other overview rows by recency', async () => {
    const { dir } = await quitWithUnreadResult();
    const service = await restart(dir);
    const restoredAt = terminal(service)?.lastActivityAt ?? 0;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(restoredAt - 60_000);
    try {
      service.handleUserPrompt({ sessionId: 's2', agentKind: 'codex' }, 'older task');
      service.handleAgentEvent({ sessionId: 's2', agentKind: 'codex' }, textEvent('Older result.', true));
      service.handleAgentEvent({ sessionId: 's2', agentKind: 'codex' }, doneEvent());
    } finally {
      clock.mockRestore();
    }
    expect(service.getTaskOverview().filter((row) => row.attention).map((row) => row.sessionId)).toEqual(['s1', 's2']);
  });

  it('keeps a restored result read when its window is already showing it at launch', async () => {
    const { dir } = await quitWithUnreadResult();
    const focused = { isDestroyed: () => false, isFocused: () => true, webContents: { id: 902 } } as unknown as BrowserWindow;
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => focused,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
      getManualUnreadStorageScope: () => ({ userDataDir: dir, ownerId: 'test-owner' }),
    });
    service.registerIpc();
    mocks.browserWindowFromWebContents.mockReturnValue(focused);
    await registeredIpcHandler(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL)({ sender: focused.webContents }, 's1');
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    expect(terminal(service)).toBeUndefined();
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0 });
  });

  it('does not let the old token clear the new round', async () => {
    const { dir, token } = await quitWithUnreadResult();
    const service = await restart(dir);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'add the charts');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Charts added.', true));
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    expect(service.handleSessionAttentionCleared('s1', 'explicit', token, { fromRemote: true })).toEqual({ cleared: false });
    expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
  });

  it('rewrites the handoff when a read arrives after it was written', async () => {
    const { dir } = await quitWithUnreadResult();
    const service = await restart(dir);
    handOffCompletedUnread();
    service.handleSessionAttentionCleared('s1', 'explicit');
    service.resetRuntimeState();
    const next = await launch(dir);
    next.getForegroundTaskActivity();
    await settleAsyncReads();
    expect(next.getForegroundTaskActivity()).toMatchObject({ unreadCount: 0 });
    expect(terminal(next)).toBeUndefined();
  });

  it('keeps quitting when the handoff cannot be written', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-handoff-'));
    storageDirs.push(dir);
    const blocked = path.join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const service = await launch(blocked);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'write the report');
    service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
    expect(() => handOffCompletedUnread()).not.toThrow();
  });

  it('shows the restored result in the desktop overview and the full active-session list once', async () => {
    const { dir, token } = await quitWithUnreadResult();
    const service = await restart(dir);
    expect(service.getTaskOverview().filter((row) => row.sessionId === 's1')).toHaveLength(1);
    expect(service.listPublishableActiveSessions()).toEqual([expect.objectContaining({
      sessionId: 's1', isTurnRunning: false, activityPhase: 'completed', activityAttention: true, activityCompletionToken: token,
    })]);
    service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'add the charts');
    expect(service.listPublishableActiveSessions()).toEqual([expect.objectContaining({
      sessionId: 's1', isTurnRunning: false, activityPhase: 'running', activityAttention: false,
    })]);
    expect(service.listPublishableActiveSessions()[0]).not.toHaveProperty('activityCompletionToken');
  });

  describe('when a scheduled follow-up runs on a restored result', () => {
    const followUp = { kind: 'scheduler', scheduleId: 'follow-up', runId: 'auto-1' } as unknown as AgentEvent['turnOrigin'];
    const view = (service: AgentIslandService) => {
      const { unreadCount, runningCount } = service.getForegroundTaskActivity();
      const row = service.getTaskOverview().find((entry) => entry.sessionId === 's1');
      return { unreadCount, runningCount, phase: row?.phase, attention: row?.attention ?? false };
    };

    async function withoutRestart() {
      const dir = mkdtempSync(path.join(tmpdir(), 'island-handoff-'));
      storageDirs.push(dir);
      const service = await launch(dir);
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'write the report');
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, textEvent('Report ready.', true));
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, doneEvent());
      expect(service.getForegroundTaskActivity()).toMatchObject({ unreadCount: 1 });
      return service;
    }

    function runSilentFollowUp(service: AgentIslandService) {
      service.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'scheduled check', { origin: followUp });
      service.handleScheduleEvent({ type: 'silenced', scheduleId: 'follow-up', runId: 'auto-1', sessionId: 's1' });
      const during = view(service);
      service.handleAgentEvent({ sessionId: 's1', agentKind: 'codex' }, { ...doneEvent(), turnOrigin: followUp });
      service.handleScheduleEvent({ type: 'completed', scheduleId: 'follow-up', runId: 'auto-1', sessionId: 's1', silenced: true });
      return { during, after: view(service) };
    }

    it('keeps the unread result through a silent run, the same as a task that never restarted', async () => {
      const baseline = runSilentFollowUp(await withoutRestart());
      const { dir } = await quitWithUnreadResult();
      const restored = runSilentFollowUp(await restart(dir));
      expect(restored).toEqual(baseline);
      expect(restored.after).toMatchObject({ unreadCount: 1, attention: true });
    });

    it('still clears the restored result when the user starts the next round', async () => {
      const baseline = await withoutRestart();
      baseline.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'add the charts');
      const { dir, token } = await quitWithUnreadResult();
      const restored = await restart(dir);
      restored.handleUserPrompt({ sessionId: 's1', agentKind: 'codex' }, 'add the charts');
      expect(view(restored)).toEqual(view(baseline));
      expect(view(restored)).toMatchObject({ unreadCount: 0, runningCount: 1 });
      expect(terminal(restored)?.completionToken).not.toBe(token);
    });
  });
});

describe('async questions handed off across a restart', () => {
  const storageDirs: string[] = [];
  const meta = { sessionId: 's1', agentKind: 'codex' as const };
  afterEach(() => {
    registerAwaitingQuestionSource(() => []);
    vi.useRealTimers();
    for (const dir of storageDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function launch(dir: string, sounds = { native: vi.fn(() => true), helper: vi.fn() }) {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined, playSound: sounds.native },
      playSoundWithoutHelper: sounds.helper,
      getManualUnreadStorageScope: () => ({ userDataDir: dir, ownerId: 'test-owner' }),
    });
    service.setEnabled(false);
    return service;
  }

  type QuestionSource = () => { sessionId: string; minutes: number; questions: { clientId: string; requestId: string }[] }[];
  const card = (requestId: string) => ({ clientId: `card-${requestId}`, requestId });
  async function quitAsking(options: { minutes?: number; unread?: boolean; asking?: boolean; source?: QuestionSource; quitAfterMs?: number } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-question-'));
    storageDirs.push(dir);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Weekly report', archivedAt: null } as never);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' });
    const before = await launch(dir);
    before.handleUserPrompt(meta, 'plan the report');
    if (options.asking !== false) {
      handleInteractionRequestForTest(before, meta, { kind: 'ask_user_question', requestId: 'q1', questions: [{ question: 'Which week?' }], delivery: 'async' } as InteractionRequest);
    }
    before.handleAgentEvent(meta, textEvent('Report outline ready.', true));
    before.handleAgentEvent(meta, doneEvent());
    if (!options.unread) before.handleSessionAttentionCleared('s1', 'explicit');
    registerAwaitingQuestionSource(options.source ?? (() => options.asking === false ? [] : [{ sessionId: 's1', minutes: options.minutes ?? 120, questions: [card('q1')] }]));
    const quitAt = Date.now() + (options.quitAfterMs ?? 0);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(quitAt);
    try { handOffCompletedUnread(); } finally { clock.mockRestore(); }
    registerAwaitingQuestionSource(() => []);
    before.resetRuntimeState();
    return dir;
  }

  async function restart(dir: string, sounds?: { native: ReturnType<typeof vi.fn>; helper: ReturnType<typeof vi.fn> }) {
    const service = await launch(dir, sounds);
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    return service;
  }

  const view = (service: AgentIslandService) => {
    const { waitingCount, unreadCount, runningCount } = service.getForegroundTaskActivity();
    return { waitingCount, unreadCount, runningCount, restored: service.listRestoredAwaitingQuestions() };
  };
  const until = (service: AgentIslandService) => {
    const restored = (service as unknown as { restoredAwaitingQuestions: Map<string, { cards: { until: number }[] }> }).restoredAwaitingQuestions.get('s1');
    return restored ? Math.max(...restored.cards.map((item) => item.until)) : undefined;
  };

  it('keeps an unanswered question waiting after a quit, and two restarts do not extend its deadline', async () => {
    const dir = await quitAsking();
    const first = await restart(dir);
    expect(view(first)).toEqual({ waitingCount: 1, unreadCount: 0, runningCount: 0, restored: ['s1'] });
    const deadline = until(first);
    expect(deadline).toBeGreaterThan(Date.now() + 119 * 60_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 120 * 60_000);
    handOffCompletedUnread();
    first.resetRuntimeState();
    const second = await restart(dir);
    expect(until(second)).toBe(deadline);
    expect(view(second).waitingCount).toBe(1);
  });

  it('expires on both sides at the deadline', async () => {
    const dir = await quitAsking({ minutes: 1 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const service = await restart(dir);
    const changed = vi.fn();
    service.subscribeTaskOverview(changed);
    expect(view(service).waitingCount).toBe(1);
    mocks.tapWindowBroadcast.mockClear();
    vi.advanceTimersByTime(61_000);
    expect(changed).toHaveBeenCalled();
    expect(view(service)).toEqual({ waitingCount: 0, unreadCount: 0, runningCount: 0, restored: [] });
    expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith(SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'completed', compactDetail: '', attention: false });
  });

  it('stays through viewing, automatic continuation and scheduled runs', async () => {
    const service = await restart(await quitAsking());
    service.handleSessionAttentionCleared('s1', 'explicit');
    service.handleUserPrompt(meta, 'continue', { source: 'auto-resume' });
    service.handleAgentEvent(meta, doneEvent());
    service.handleUserPrompt(meta, 'scheduled check', { origin: { kind: 'scheduler', scheduleId: 'follow-up', runId: 'r1' } as never });
    service.handleAgentEvent(meta, doneEvent());
    expect(service.listRestoredAwaitingQuestions()).toEqual(['s1']);
  });

  it('clears once the user\'s own input is accepted, also while the task is running', async () => {
    const idle = await restart(await quitAsking());
    idle.noteUserInput('s1', 'user-1');
    expect(view(idle)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    idle.noteInputAccepted('s1', 'user-1');
    expect(view(idle)).toMatchObject({ waitingCount: 0, restored: [] });
    const running = await restart(await quitAsking());
    running.handleUserPrompt(meta, 'keep going');
    running.noteUserInput('s1', 'user-2');
    running.noteInputAccepted('s1', 'user-2');
    expect(view(running)).toMatchObject({ waitingCount: 0, runningCount: 1, restored: [] });
  });

  it('keeps the dot when the input fails or its result is unknown, and clears on a later accepted one', async () => {
    const service = await restart(await quitAsking());
    service.noteUserInput('s1', 'failed-1');
    service.noteUserInput('s1', 'unknown-1');
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    service.noteUserInput('s1', 'user-3');
    service.noteInputAccepted('s1', 'user-3');
    expect(view(service)).toMatchObject({ waitingCount: 0, restored: [] });
  });

  it('does not clear for accepted input that was never the user\'s own', async () => {
    const service = await restart(await quitAsking());
    service.noteInputAccepted('s1', 'guest-1');
    service.noteInputAccepted('s1', 'scheduler-run-1');
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
  });

  it('clears on an accepted message from the owner over IM', async () => {
    const service = await restart(await quitAsking());
    service.noteAcceptedUserInput('s1');
    expect(view(service)).toMatchObject({ waitingCount: 0, restored: [] });
  });

  it('clears after the restart when an ordinary message is accepted, and the next restart does not bring it back', async () => {
    const dir = await quitAsking({ minutes: 0 });
    const service = await restart(dir);
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    service.noteUserInput('s1', 'user-1');
    service.handleUserPrompt(meta, 'I cannot see your question cards', { clientId: 'user-1' });
    service.noteInputAccepted('s1', 'user-1');
    service.handleAgentEvent(meta, textEvent('Asking again.', true));
    service.handleAgentEvent(meta, doneEvent());
    service.handleSessionAttentionCleared('s1', 'explicit');
    expect(view(service)).toEqual({ waitingCount: 0, unreadCount: 0, runningCount: 0, restored: [] });
    handOffCompletedUnread();
    service.resetRuntimeState();
    expect(view(await restart(dir))).toEqual({ waitingCount: 0, unreadCount: 0, runningCount: 0, restored: [] });
  });

  it('hands the dot to new cards asked after the restart and reaches zero once they are answered', async () => {
    const service = await restart(await quitAsking({ minutes: 0 }));
    handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q2', questions: [{ question: 'Which month?' }], delivery: 'async' } as InteractionRequest);
    service.handleAgentEvent(meta, doneEvent());
    service.handleSessionAttentionCleared('s1', 'explicit');
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    service.handleInteractionDismissed('s1', 'q2');
    service.noteUserInput('s1', 'question-reply:answered:q2:abc');
    service.noteInputAccepted('s1', 'question-reply:answered:q2:abc');
    service.handleUserPrompt(meta, 'Which month? -> March', { clientId: 'question-reply:answered:q2:abc' });
    service.handleAgentEvent(meta, doneEvent());
    service.handleSessionAttentionCleared('s1', 'explicit');
    expect(view(service)).toEqual({ waitingCount: 0, unreadCount: 0, runningCount: 0, restored: [] });
  });

  it('clears when the user answers a blocking card asked after the restart, and the next restart does not bring it back', async () => {
    const dir = await quitAsking({ minutes: 0 });
    const service = await restart(dir);
    service.handleUserPrompt(meta, 'continue', { source: 'auto-resume' });
    handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q3', questions: [{ question: 'Which quarter?' }] } as InteractionRequest);
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    service.handleInteractionDismissed('s1', 'q3');
    service.noteAcceptedUserInput('s1');
    service.handleAgentEvent(meta, doneEvent());
    service.handleSessionAttentionCleared('s1', 'explicit');
    expect(view(service)).toEqual({ waitingCount: 0, unreadCount: 0, runningCount: 0, restored: [] });
    handOffCompletedUnread();
    service.resetRuntimeState();
    expect(view(await restart(dir))).toEqual({ waitingCount: 0, unreadCount: 0, runningCount: 0, restored: [] });
  });

  it('keeps the restored dot while a new card is pending and nothing was answered', async () => {
    const service = await restart(await quitAsking());
    handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q2', questions: [{ question: 'Which month?' }], delivery: 'async' } as InteractionRequest);
    service.handleAgentEvent(meta, doneEvent());
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
  });

  it('clears when archived or deleted, and drops tasks that are no longer active at launch', async () => {
    for (const status of ['archived', 'deleted'] as const) {
      const service = await restart(await quitAsking());
      service.handleSessionStatusChanged('s1', status);
      expect(service.listRestoredAwaitingQuestions()).toEqual([]);
    }
    const dir = await quitAsking();
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'archived', kind: 'task' } as never);
    expect((await restart(dir)).listRestoredAwaitingQuestions()).toEqual([]);
  });

  it('counts a task with both an unread result and a question once', async () => {
    const service = await restart(await quitAsking({ unread: true }));
    expect(view(service)).toEqual({ waitingCount: 1, unreadCount: 0, runningCount: 0, restored: ['s1'] });
  });

  it('writes neither blocking questions nor Workers', async () => {
    const blocking = await restart(await quitAsking({ asking: false }));
    expect(view(blocking)).toEqual({ waitingCount: 0, unreadCount: 0, runningCount: 0, restored: [] });
    markKnownOrcaWorkerSession('s1');
    try {
      expect((await restart(await quitAsking())).listRestoredAwaitingQuestions()).toEqual([]);
    } finally {
      forgetKnownOrcaWorkerSession('s1');
    }
  });

  it('restores without a sound or a notification, tells phones the task is waiting, and clearing tells them the wait is over', async () => {
    const dir = await quitAsking();
    const sounds = { native: vi.fn(() => true), helper: vi.fn() };
    mocks.tapWindowBroadcast.mockClear();
    const service = await restart(dir, sounds);
    const relayed = () => mocks.tapWindowBroadcast.mock.calls.filter(([, payload]) => (payload as { sessionId?: string })?.sessionId === 's1')
      .map(([channel, payload]) => [channel, { ...(payload as object) }]);
    expect(relayed()).toEqual([[SESSION_ACTIVITY_CHANNEL, expect.objectContaining({ sessionId: 's1', phase: 'needs-interaction', attention: true })]]);
    service.noteUserInput('s1', 'user-1');
    service.noteInputAccepted('s1', 'user-1');
    expect(sounds.native).not.toHaveBeenCalled();
    expect(sounds.helper).not.toHaveBeenCalled();
    expect(relayed().at(-1)).toEqual([SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'completed', compactDetail: '', attention: false }]);
  });

  async function quitAgainAfterSessionsClose(service: AgentIslandService, dir: string, beforeSecondWrite = () => {}) {
    registerAwaitingQuestionSource(() => [{ sessionId: 's1', minutes: 120, questions: [card('q2')] }]);
    handOffCompletedUnread();
    registerAwaitingQuestionSource(() => []);
    beforeSecondWrite();
    service.handleSessionAttentionCleared('s1', 'passive');
    service.resetRuntimeState();
    return view(await restart(dir));
  }

  it('keeps a new card asked in this launch when the handoff is written again after the tasks close', async () => {
    const dir = await quitAsking({ asking: false, unread: true });
    const service = await restart(dir);
    handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q2', questions: [{ question: 'Which month?' }], delivery: 'async' } as InteractionRequest);
    service.handleAgentEvent(meta, doneEvent());
    expect(await quitAgainAfterSessionsClose(service, dir)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
  });

  it('keeps a new card asked after the restored dot was cleared when the handoff is written again after the tasks close', async () => {
    const dir = await quitAsking();
    const service = await restart(dir);
    service.noteUserInput('s1', 'user-1');
    service.noteInputAccepted('s1', 'user-1');
    expect(view(service).restored).toEqual([]);
    handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q2', questions: [{ question: 'Which month?' }], delivery: 'async' } as InteractionRequest);
    service.handleAgentEvent(meta, doneEvent());
    expect(await quitAgainAfterSessionsClose(service, dir)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
  });

  it('does not bring back a card answered or archived between the two handoff writes', async () => {
    for (const settle of [
      (service: AgentIslandService) => { service.noteUserInput('s1', 'question-reply:answered:q2:abc'); service.noteInputAccepted('s1', 'question-reply:answered:q2:abc'); },
      (service: AgentIslandService) => service.noteAcceptedUserInput('s1'),
      (service: AgentIslandService) => service.handleSessionStatusChanged('s1', 'archived'),
    ]) {
      const dir = await quitAsking({ asking: false, unread: true });
      const service = await restart(dir);
      handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q2', questions: [{ question: 'Which month?' }], delivery: 'async' } as InteractionRequest);
      service.handleAgentEvent(meta, doneEvent());
      expect(await quitAgainAfterSessionsClose(service, dir, () => settle(service))).toMatchObject({ waitingCount: 0, restored: [] });
    }
  });

  const handoffAwaiting = (dir: string) => (readdirSync(dir, { recursive: true }) as string[])
    .filter((name) => name.endsWith('completed-unread-handoff.json'))
    .flatMap((name) => (JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as { awaitingQuestions?: { sessionId: string }[] }).awaitingQuestions ?? [])
    .map((entry) => entry.sessionId);

  it('keeps the unanswered cards when the handoff is written twice in one account with a reload in between', async () => {
    const dir = await quitAsking({ asking: false, unread: true });
    const service = await restart(dir);
    handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q2', questions: [{ question: 'Which month?' }], delivery: 'async' } as InteractionRequest);
    service.handleAgentEvent(meta, doneEvent());
    registerAwaitingQuestionSource(() => [{ sessionId: 's1', minutes: 120, questions: [card('q2')] }]);
    handOffCompletedUnread();
    registerAwaitingQuestionSource(() => []);
    service.getForegroundTaskActivity();
    service.handleSessionAttentionCleared('s1', 'passive');
    handOffCompletedUnread();
    expect(handoffAwaiting(dir)).toEqual(['s1']);
  });

  it('builds the next account its own card list after an account switch and leaves the earlier account handoff to restore', async () => {
    const dirA = mkdtempSync(path.join(tmpdir(), 'island-question-a-'));
    const dirB = mkdtempSync(path.join(tmpdir(), 'island-question-b-'));
    storageDirs.push(dirA, dirB);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Weekly report', archivedAt: null } as never);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' });
    let scope = { userDataDir: dirA, ownerId: 'owner-a' };
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined, playSound: vi.fn(() => true) },
      playSoundWithoutHelper: vi.fn(),
      getManualUnreadStorageScope: () => scope,
    });
    service.setEnabled(false);
    service.getForegroundTaskActivity();
    service.handleUserPrompt(meta, 'plan the report');
    handleInteractionRequestForTest(service, meta, { kind: 'ask_user_question', requestId: 'q1', questions: [{ question: 'Which week?' }], delivery: 'async' } as InteractionRequest);
    service.handleAgentEvent(meta, doneEvent());
    registerAwaitingQuestionSource(() => [{ sessionId: 's1', minutes: 120, questions: [card('q1')] }]);
    handOffCompletedUnread();
    expect(handoffAwaiting(dirA)).toEqual(['s1']);

    service.resetRuntimeState();
    scope = { userDataDir: dirB, ownerId: 'owner-b' };
    service.getForegroundTaskActivity();
    const metaB = { sessionId: 's2', agentKind: 'codex' as const };
    service.handleUserPrompt(metaB, 'plan the budget');
    handleInteractionRequestForTest(service, metaB, { kind: 'ask_user_question', requestId: 'q2', questions: [{ question: 'Which quarter?' }], delivery: 'async' } as InteractionRequest);
    service.handleAgentEvent(metaB, doneEvent());
    registerAwaitingQuestionSource(() => [{ sessionId: 's2', minutes: 120, questions: [card('q2')] }]);
    service.handleSessionAttentionCleared('s2', 'passive');
    expect(handoffAwaiting(dirB)).toEqual([]);
    handOffCompletedUnread();
    registerAwaitingQuestionSource(() => []);
    expect(handoffAwaiting(dirB)).toEqual(['s2']);
    expect(handoffAwaiting(dirA)).toEqual(['s1']);

    service.resetRuntimeState();
    scope = { userDataDir: dirA, ownerId: 'owner-a' };
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    expect(service.listRestoredAwaitingQuestions()).toEqual(['s1']);
  });

  describe('what the phone is told about a task that still has restored cards', { timeout: 15_000 }, () => {
    const twoCards: QuestionSource = () => [{ sessionId: 's1', minutes: 120, questions: [card('q1'), card('q2')] }];
    const lastPush = () => mocks.tapWindowBroadcast.mock.calls
      .filter(([channel, payload]) => channel === SESSION_ACTIVITY_CHANNEL && (payload as { sessionId?: string }).sessionId === 's1')
      .map(([, payload]) => payload as { phase: string; attention: boolean; completionToken?: string; completionNotification?: string; isTurnRunning?: boolean }).at(-1);
    const answer = (service: AgentIslandService, requestId: string) => {
      const clientId = followUp(requestId);
      service.claimRestoredQuestionFollowUp('s1', clientId, () => false, true);
      service.noteUserInput('s1', clientId);
      service.noteInputAccepted('s1', clientId);
    };
    const pushedAfterReplay = (service: AgentIslandService) => {
      const replayed: Array<{ phase: string; attention: boolean }> = [];
      service.replaySessionActivity((payload) => { replayed.push(payload as never); }, 's1');
      return replayed.at(-1);
    };

    it('shows the run while it runs and goes back to waiting once the turn for one answered card ends', async () => {
      const service = await restart(await quitAsking({ source: twoCards }));
      answer(service, 'q1');
      expect(cardIds(service)).toEqual(['card-q2']);
      service.handleUserPrompt(meta, followUp('q1'));
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'running' }), { timeout: 3_000 });
      expect(lastPush()?.isTurnRunning).toBeUndefined();
      service.handleAgentEvent(meta, textEvent('Week 12 it is.', true));
      service.handleAgentEvent(meta, doneEvent());
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction', attention: true, isTurnRunning: false }), { timeout: 3_000 });
      expect(lastPush()?.completionToken).toBeUndefined();
      expect(pushedAfterReplay(service)).toMatchObject({ phase: 'needs-interaction', attention: true });
    });

    it('tells the phone the task is completed only once the last restored card is answered', async () => {
      const service = await restart(await quitAsking({ source: twoCards }));
      answer(service, 'q1');
      service.handleUserPrompt(meta, followUp('q1'));
      service.handleAgentEvent(meta, doneEvent());
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction' }), { timeout: 3_000 });
      answer(service, 'q2');
      expect(cardIds(service)).toEqual([]);
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'completed' }), { timeout: 3_000 });
      expect(pushedAfterReplay(service)).toMatchObject({ phase: 'completed' });
    });

    async function endTurnLeavingOneCard(sounds?: { native: ReturnType<typeof vi.fn>; helper: ReturnType<typeof vi.fn> }) {
      const service = await restart(await quitAsking({ source: twoCards }), sounds);
      answer(service, 'q1');
      service.handleUserPrompt(meta, followUp('q1'));
      service.handleAgentEvent(meta, textEvent('Week 12 it is.', true));
      service.handleAgentEvent(meta, doneEvent());
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction', attention: true }), { timeout: 3_000 });
      return service;
    }

    it('answers the last card of a task already read without a new unread dot, sound or notification', async () => {
      const sounds = { native: vi.fn(() => true), helper: vi.fn() };
      const service = await endTurnLeavingOneCard(sounds);
      service.handleSessionAttentionCleared('s1', 'explicit');
      sounds.native.mockClear();
      sounds.helper.mockClear();
      const pushesBefore = mocks.tapWindowBroadcast.mock.calls.length;
      answer(service, 'q2');
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'completed', attention: false }), { timeout: 3_000 });
      expect(mocks.tapWindowBroadcast.mock.calls.slice(pushesBefore).every(([channel]) => channel === SESSION_ACTIVITY_CHANNEL)).toBe(true);
      expect(sounds.native).not.toHaveBeenCalled();
      expect(sounds.helper).not.toHaveBeenCalled();
      expect(service.getForegroundTaskActivity()).toMatchObject({ waitingCount: 0, unreadCount: 0 });
    });

    it('keeps the unread result of the turn once the cards are answered without the task being read', async () => {
      const service = await endTurnLeavingOneCard();
      answer(service, 'q2');
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'completed', attention: true }), { timeout: 3_000 });
      expect(lastPush()?.completionToken).toEqual(expect.any(String));
      expect(service.getForegroundTaskActivity()).toMatchObject({ waitingCount: 0, unreadCount: 1 });
    });

    it.each(['dismissed', 'own message'] as const)('settles the phone on the real state once the cards are %s', async (how) => {
      const service = await endTurnLeavingOneCard();
      if (how === 'dismissed') {
        expect(service.dismissRestoredQuestions('s1', service.listRestoredQuestions('s1')!.batch)).toBe(true);
      } else {
        service.noteUserInput('s1', 'user-typed');
        service.noteInputAccepted('s1', 'user-typed');
      }
      expect(service.listRestoredAwaitingQuestions()).toEqual([]);
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'completed', attention: true }), { timeout: 3_000 });
      expect(pushedAfterReplay(service)).toMatchObject({ phase: 'completed', attention: true });
    });

    it('settles the phone on the real state once the remaining card expires', async () => {
      const dir = await quitAsking({ source: () => [{ sessionId: 's1', minutes: 1, questions: [card('q1'), card('q2')] }] });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const service = await restart(dir);
        answer(service, 'q1');
        service.handleUserPrompt(meta, followUp('q1'));
        service.handleAgentEvent(meta, doneEvent());
        vi.advanceTimersByTime(2_000);
        expect(lastPush()).toMatchObject({ phase: 'needs-interaction', attention: true });
        vi.advanceTimersByTime(61_000);
        expect(service.listRestoredAwaitingQuestions()).toEqual([]);
        expect(lastPush()).toMatchObject({ phase: 'completed', attention: true });
        expect(pushedAfterReplay(service)).toMatchObject({ phase: 'completed', attention: true });
      } finally {
        vi.useRealTimers();
      }
    });

    async function watchingComputer() {
      const { AgentIslandService } = await import('../service.js');
      const done: string[] = [];
      const replies: string[] = [];
      const controller = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined, playSound: vi.fn(() => true) },
        playSoundWithoutHelper: vi.fn(),
        onDeviceSessionEvent: (event) => {
          if (event.kind === 'done') done.push(event.sessionId);
          if (event.kind === 'needs-reply') replies.push(event.sessionId);
        },
      });
      controller.setEnabled(false);
      let seen = 0;
      const follow = () => {
        const pushes = mocks.tapWindowBroadcast.mock.calls.slice(seen);
        seen = mocks.tapWindowBroadcast.mock.calls.length;
        for (const [channel, raw] of pushes) {
          const payload = raw as { sessionId?: string; phase: AgentIslandSessionPhase; attention?: boolean; compactDetail?: string; completionToken?: string; completionNotification?: 'silent' };
          if (channel !== SESSION_ACTIVITY_CHANNEL || payload.sessionId !== 's1') continue;
          const kept = payload.phase !== 'completed' || payload.attention === true;
          controller.setDeviceSessions(kept ? [{
            sessionId: 's1', deviceId: 'host', deviceName: 'Host', title: 'Weekly report', workingDir: null, workspaceKind: null, agentKind: null,
            phase: payload.phase, detail: payload.compactDetail ?? '',
            ...(payload.completionToken ? { completionToken: payload.completionToken } : {}),
            ...(payload.completionNotification ? { completionNotification: payload.completionNotification } : {}),
          }] : []);
        }
      };
      const miss = () => { seen = mocks.tapWindowBroadcast.mock.calls.length; };
      const disconnect = () => controller.setDeviceSessions([]);
      return { done, replies, follow, miss, disconnect };
    }

    it.each(['dismissed', 'own message', 'expired'] as const)('does not tell another computer watching the task that it just finished when the cards are %s', async (how) => {
      const fake = how === 'expired';
      const dir = await quitAsking({ source: () => [{ sessionId: 's1', minutes: fake ? 1 : 120, questions: [card('q1'), card('q2')] }] });
      if (fake) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const host = await restart(dir);
        const watcher = await watchingComputer();
        answer(host, 'q1');
        host.handleUserPrompt(meta, followUp('q1'));
        host.handleAgentEvent(meta, doneEvent());
        if (fake) vi.advanceTimersByTime(2_000);
        else await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction' }), { timeout: 3_000 });
        watcher.follow();
        watcher.done.length = 0;
        if (how === 'dismissed') host.dismissRestoredQuestions('s1', host.listRestoredQuestions('s1')!.batch);
        else if (how === 'own message') {
          host.noteUserInput('s1', 'user-typed');
          host.noteInputAccepted('s1', 'user-typed');
        } else vi.advanceTimersByTime(61_000);
        expect(host.listRestoredAwaitingQuestions()).toEqual([]);
        watcher.follow();
        expect(watcher.done).toEqual([]);
        expect(lastPush()).toMatchObject({ phase: 'completed', attention: true, completionNotification: 'silent' });
        host.replaySessionActivity();
        watcher.follow();
        expect(watcher.done).toEqual([]);
      } finally {
        if (fake) vi.useRealTimers();
      }
    });

    it('does not tell a computer that missed the clearing push it just finished once it sees the reconnect snapshot', async () => {
      const host = await endTurnLeavingOneCard();
      const watcher = await watchingComputer();
      host.replaySessionActivity();
      watcher.follow();
      expect(lastPush()).toMatchObject({ phase: 'needs-interaction' });
      host.dismissRestoredQuestions('s1', host.listRestoredQuestions('s1')!.batch);
      watcher.miss();
      host.replaySessionActivity();
      watcher.follow();
      expect(watcher.done).toEqual([]);
    });

    it('still tells another computer when the run after the last answer really finishes', async () => {
      const host = await restart(await quitAsking({ source: twoCards }));
      const watcher = await watchingComputer();
      answer(host, 'q1');
      host.handleUserPrompt(meta, followUp('q1'));
      host.handleAgentEvent(meta, doneEvent());
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction' }), { timeout: 3_000 });
      watcher.follow();
      answer(host, 'q2');
      host.handleUserPrompt(meta, followUp('q2'));
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'running' }), { timeout: 3_000 });
      watcher.follow();
      watcher.done.length = 0;
      host.handleAgentEvent(meta, textEvent('Both answered.', true));
      host.handleAgentEvent(meta, doneEvent());
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'completed', attention: true }), { timeout: 3_000 });
      expect(lastPush()?.completionNotification).toBeUndefined();
      watcher.follow();
      expect(watcher.done).toEqual(['s1']);
    });

    const waitingStays = async (service: AgentIslandService) => {
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction', attention: true, isTurnRunning: false }), { timeout: 3_000 });
      const replayed: Array<{ sessionId: string; phase: string; attention: boolean }> = [];
      service.replaySessionActivity((payload) => { replayed.push(payload as never); });
      expect(replayed.filter((payload) => payload.sessionId === 's1').at(-1)).toMatchObject({ phase: 'needs-interaction', attention: true, isTurnRunning: false });
      expect(pushedAfterReplay(service)).toMatchObject({ phase: 'needs-interaction', attention: true, isTurnRunning: false });
      expect(service.listPublishableActiveSessions().find((row) => row.sessionId === 's1')).toMatchObject({ activityPhase: 'needs-interaction', activityAttention: true });
    };
    const silentSchedule = { kind: 'scheduler', scheduleId: 'follow-up', runId: 'auto-9' } as unknown as AgentEvent['turnOrigin'];

    it.each([
      ['it was restored and never ran', async () => restart(await quitAsking({ source: twoCards }))],
      ['a read receipt arrives for it before it ever runs', async () => {
        const service = await restart(await quitAsking({ source: twoCards }));
        service.handleSessionAttentionCleared('s1', 'explicit');
        return service;
      }],
      ['it is read after a turn ends and leaves the running state', async () => {
        const service = await endTurnLeavingOneCard();
        service.handleSessionAttentionCleared('s1', 'explicit');
        return service;
      }],
      ['the finished turn is put away quietly', async () => {
        const service = await endTurnLeavingOneCard();
        service.handleSessionAttentionCleared('s1', 'passive');
        return service;
      }],
      ['a silent scheduled run ends', async () => {
        const service = await restart(await quitAsking({ source: twoCards }));
        service.handleUserPrompt(meta, 'scheduled check', { origin: silentSchedule });
        service.handleScheduleEvent({ type: 'silenced', scheduleId: 'follow-up', runId: 'auto-9', sessionId: 's1' });
        service.handleAgentEvent(meta, { ...doneEvent(), turnOrigin: silentSchedule });
        service.handleScheduleEvent({ type: 'completed', scheduleId: 'follow-up', runId: 'auto-9', sessionId: 's1', silenced: true });
        return service;
      }],
      ['the run is stopped', async () => {
        const service = await restart(await quitAsking({ source: twoCards }));
        answer(service, 'q1');
        service.handleUserPrompt(meta, followUp('q1'));
        service.handleAgentEvent(meta, cancelledDoneEvent());
        return service;
      }],
    ] as const)('keeps telling the phone it is waiting when %s', async (_label, arrange) => {
      await waitingStays(await arrange());
    });

    it('settles a task that was read and left the running state on its real state once the cards are answered', async () => {
      const service = await endTurnLeavingOneCard();
      service.handleSessionAttentionCleared('s1', 'explicit');
      await waitingStays(service);
      answer(service, 'q2');
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'completed', attention: false }), { timeout: 3_000 });
      expect(service.getForegroundTaskActivity()).toMatchObject({ waitingCount: 0, unreadCount: 0 });
    });

    it('never shows an archived task', async () => {
      const dir = await quitAsking({ source: twoCards });
      mocks.readSessionInboxFacts.mockResolvedValue({ status: 'archived', kind: 'task' } as never);
      mocks.tapWindowBroadcast.mockClear();
      const service = await restart(dir);
      service.replaySessionActivity();
      expect(mocks.tapWindowBroadcast.mock.calls.some(([, payload]) => (payload as { sessionId?: string; phase?: string }).sessionId === 's1'
        && (payload as { phase?: string }).phase === 'needs-interaction')).toBe(false);
      expect(service.listPublishableActiveSessions()).toEqual([]);
    });

    it('waits for the task facts before telling the phone, then tells it once they arrive', async () => {
      const dir = await quitAsking({ source: twoCards });
      const waiting: Array<(facts: { status: string; kind: string }) => void> = [];
      mocks.readSessionInboxFacts.mockImplementation(() => new Promise((resolve) => { waiting.push(resolve as never); }));
      mocks.tapWindowBroadcast.mockClear();
      const service = await restart(dir);
      service.subscribeTaskOverview(() => { service.getForegroundTaskActivity(); });
      expect(lastPush()).toBeUndefined();
      expect(service.listPublishableActiveSessions()).toEqual([]);
      mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' } as never);
      for (const resolve of waiting.splice(0)) resolve({ status: 'active', kind: 'task' });
      await waitingStays(service);
    });

    it('does not tell another computer that a restored task just asked, across restore, reconnect and replay', async () => {
      const dir = await quitAsking({ source: twoCards });
      mocks.tapWindowBroadcast.mockClear();
      const host = await restart(dir);
      const watcher = await watchingComputer();
      watcher.follow();
      host.replaySessionActivity();
      watcher.follow();
      watcher.disconnect();
      host.replaySessionActivity();
      watcher.follow();
      expect(watcher.replies).toEqual([]);
      expect(lastPush()).toMatchObject({ phase: 'needs-interaction' });
    });

    it('still tells another computer when a task really asks a new question', async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'island-ask-'));
      storageDirs.push(dir);
      const host = await launch(dir);
      const watcher = await watchingComputer();
      host.handleUserPrompt(meta, 'plan the report');
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'running' }), { timeout: 3_000 });
      watcher.follow();
      handleInteractionRequestForTest(host, meta, { kind: 'ask_user_question', requestId: 'q9', questions: [{ question: 'Which week?' }], delivery: 'async' } as InteractionRequest);
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction' }), { timeout: 3_000 });
      expect(lastPush()?.isTurnRunning).toBeUndefined();
      watcher.follow();
      expect(watcher.replies).toEqual(['s1']);
    });

    it('keeps the waiting state after an automatic run ends on a task with restored cards', async () => {
      const service = await restart(await quitAsking({ source: twoCards }));
      const origin = { kind: 'scheduler', scheduleId: 'daily', runId: 'auto-1' } as unknown as AgentEvent['turnOrigin'];
      service.handleUserPrompt(meta, 'daily check', { origin });
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'running' }), { timeout: 3_000 });
      service.handleAgentEvent(meta, { ...doneEvent(), turnOrigin: origin });
      await vi.waitFor(() => expect(lastPush()).toMatchObject({ phase: 'needs-interaction', attention: true }), { timeout: 3_000 });
      expect(cardIds(service)).toEqual(['card-q1', 'card-q2']);
    });
  });

  it('changes nothing when no question was restored', async () => {
    const service = await restart(await quitAsking({ asking: false }));
    const changed = vi.fn();
    service.subscribeTaskOverview(changed);
    const before = service.getForegroundTaskActivity();
    service.noteUserInput('s1', 'user-1');
    service.noteInputAccepted('s1', 'user-1');
    service.noteAcceptedUserInput('s1');
    expect(changed).not.toHaveBeenCalled();
    expect(service.getForegroundTaskActivity()).toEqual(before);
  });

  it('still hands off unread results when the question list cannot be read', async () => {
    const dir = await quitAsking({ asking: false, unread: true, source: () => { throw new Error('No active question session'); } });
    const service = await restart(dir);
    await vi.waitFor(() => expect(view(service)).toEqual({ waitingCount: 0, unreadCount: 1, runningCount: 0, restored: [] }));
  });

  it('restores a question on a task whose model runs elsewhere, up to a day', async () => {
    const service = await restart(await quitAsking({ minutes: 0 }));
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    expect(until(service)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  });

  const twoCards: QuestionSource = () => [{ sessionId: 's1', minutes: 120, questions: [card('q1'), card('q2')] }];
  const cardIds = (service: AgentIslandService) => service.listRestoredQuestions('s1')?.cards.map((item) => item.clientId) ?? [];
  const followUp = (requestId: string, answer = 'a') => `question-reply:followup:${requestId}:${answer}`;

  it('records the exact cards at quit and lights the dot only after the original cards check out', async () => {
    const dir = await quitAsking({ source: twoCards });
    const raw = JSON.parse(readFileSync(ownerScopedPath(dir, 'test-owner', 'completed-unread-handoff.json'), 'utf8')) as {
      awaitingQuestions: { sessionId: string; questions: { clientId: string; requestId: string; until: number }[] }[];
    };
    expect(raw.awaitingQuestions).toEqual([expect.objectContaining({ sessionId: 's1', questions: [
      expect.objectContaining({ clientId: 'card-q1', requestId: 'q1' }), expect.objectContaining({ clientId: 'card-q2', requestId: 'q2' }),
    ] })]);
    expect(JSON.stringify(raw)).not.toContain('Which week?');
    let release!: (cards: { clientId: string; requestId: string; until: number }[]) => void;
    mocks.verifyRestoredAsyncQuestions.mockImplementationOnce((_sessionId, cards) => new Promise((resolve) => { release = () => resolve(cards.slice(1)); }));
    const service = await launch(dir);
    service.getForegroundTaskActivity();
    expect(service.listRestoredAwaitingQuestions()).toEqual([]);
    release([]);
    await settleAsyncReads();
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    expect(cardIds(service)).toEqual(['card-q2']);
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
  });

  it('does not light anything when none of the original cards check out', async () => {
    const dir = await quitAsking({ source: twoCards });
    mocks.verifyRestoredAsyncQuestions.mockResolvedValueOnce([]);
    expect(view(await restart(dir))).toMatchObject({ waitingCount: 0, restored: [] });
  });

  it('retries a failed card check instead of guessing', async () => {
    const dir = await quitAsking();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.verifyRestoredAsyncQuestions.mockRejectedValueOnce(new Error('database busy'));
    const service = await launch(dir);
    service.getForegroundTaskActivity();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.listRestoredAwaitingQuestions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(service.listRestoredAwaitingQuestions()).toEqual(['s1']);
    expect(mocks.verifyRestoredAsyncQuestions).toHaveBeenCalledTimes(2);
  });

  it('checks the cards again once the database is ready instead of giving up after the retries', async () => {
    const dir = await quitAsking();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.verifyRestoredAsyncQuestions.mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockRejectedValueOnce(new Error('DbClient not ready')).mockRejectedValueOnce(new Error('DbClient not ready'));
    const service = await launch(dir);
    service.getForegroundTaskActivity();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.verifyRestoredAsyncQuestions).toHaveBeenCalledTimes(3);
    expect(service.listRestoredAwaitingQuestions()).toEqual([]);
    const { setCurrentDbClient, clearCurrentDbClient } = await import('../../localDb/client/current.js');
    const client = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(client, 'test-owner');
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(service.listRestoredAwaitingQuestions()).toEqual(['s1']);
    } finally {
      clearCurrentDbClient(client);
    }
  });

  it('ignores an old handoff entry without card ids', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-question-'));
    storageDirs.push(dir);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' });
    writeCompletedUnreadHandoff(dir, 'test-owner', [], [{ sessionId: 's1', until: Date.now() + 3_600_000 }]);
    const service = await restart(dir);
    expect(view(service)).toMatchObject({ waitingCount: 0, restored: [] });
    expect(mocks.verifyRestoredAsyncQuestions).not.toHaveBeenCalled();
  });

  it('clears only the card that was answered as a follow-up, and keeps it gone after another restart without extending the rest', async () => {
    const dir = await quitAsking({ source: twoCards });
    const service = await restart(dir);
    const deadline = until(service);
    service.claimRestoredQuestionFollowUp('s1', followUp('q1'), () => false);
    service.noteUserInput('s1', followUp('q1'));
    service.noteInputAccepted('s1', followUp('q1'));
    expect(cardIds(service)).toEqual(['card-q2']);
    expect(view(service)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    handOffCompletedUnread();
    service.resetRuntimeState();
    const next = await restart(dir);
    expect(cardIds(next)).toEqual(['card-q2']);
    expect(until(next)).toBe(deadline);
  });

  it('clears the whole batch for an ordinary message and for the user closing it, without sending anything', async () => {
    const ordinary = await restart(await quitAsking({ source: twoCards }));
    ordinary.noteUserInput('s1', 'user-1');
    ordinary.noteInputAccepted('s1', 'user-1');
    expect(cardIds(ordinary)).toEqual([]);
    const closed = await restart(await quitAsking({ source: twoCards }));
    const batch = closed.listRestoredQuestions('s1')!.batch;
    expect(closed.dismissRestoredQuestions('s1', 'stale-batch')).toBe(false);
    expect(cardIds(closed)).toEqual(['card-q1', 'card-q2']);
    expect(closed.dismissRestoredQuestions('s1', batch)).toBe(true);
    expect(view(closed)).toMatchObject({ waitingCount: 0, restored: [] });
  });

  it('accepts only one answer per restored card across devices, releases a failed one, and lets the timeline add more once the card is gone', async () => {
    const service = await restart(await quitAsking({ source: twoCards }));
    service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'phone'), () => false);
    expect(() => service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'desktop'), () => false)).toThrow(/\[PRECONDITION_FAILED\] RESTORED_QUESTION_ALREADY_ANSWERED/);
    expect(() => service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'phone'), () => false)).not.toThrow();
    service.releaseRestoredQuestionFollowUp('s1', followUp('q1', 'phone'));
    service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'desktop'), () => false);
    service.noteInputAccepted('s1', followUp('q1', 'desktop'));
    expect(() => service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'phone'), () => false)).not.toThrow();
    expect(cardIds(service)).toEqual(['card-q2']);
    expect(() => service.claimRestoredQuestionFollowUp('s1', followUp('other'), () => false)).not.toThrow();
  });

  describe('two devices answering restored cards at almost the same time', () => {
    const fiveCards: QuestionSource = () => [{ sessionId: 's1', minutes: 120, questions: ['q1', 'q2', 'q3', 'q4', 'q5'].map(card) }];
    async function world() {
      const service = await restart(await quitAsking({ source: fiveCards }));
      const received = new Set<string>();
      const queued = new Set<string>();
      const submit = (clientId: string, fromRestoredBar: boolean) => {
        try {
          service.claimRestoredQuestionFollowUp('s1', clientId, (other) => queued.has(other), fromRestoredBar);
        } catch (error) {
          if (isRestoredQuestionAlreadyAnswered(error)) return 'refused' as const;
          throw error;
        }
        service.noteUserInput('s1', clientId);
        queued.add(clientId);
        service.settleRestoredQuestionFollowUp?.('s1', clientId, (other) => queued.has(other));
        return 'sent' as const;
      };
      const prepare = (clientId: string, fromRestoredBar: boolean) => {
        service.claimRestoredQuestionFollowUp('s1', clientId, (other) => queued.has(other), fromRestoredBar);
        service.noteUserInput('s1', clientId);
      };
      const settle = (clientId: string) => service.settleRestoredQuestionFollowUp('s1', clientId, (other) => queued.has(other));
      const withdraw = (clientId: string) => {
        queued.delete(clientId);
      };
      const accept = (clientId: string) => {
        queued.delete(clientId);
        received.add(clientId);
        service.noteInputAccepted('s1', clientId);
      };
      const fail = (clientId: string) => {
        queued.delete(clientId);
        service.releaseRestoredQuestionFollowUp('s1', clientId);
      };
      const state = () => ({ received: received.size, cards: cardIds(service).length, dot: view(service).restored.includes('s1') });
      return { service, submit, prepare, settle, withdraw, accept, fail, state };
    }
    const phoneOrDesktop = (outcome: 'sent' | 'refused', accept: (id: string) => void, id: string) => {
      if (outcome === 'sent') accept(id);
    };

    it('forgets answers still being prepared under the previous storage scope once the scope changes', async () => {
      const dirA = await quitAsking();
      const dirB = await quitAsking();
      let scope = { userDataDir: dirA, ownerId: 'test-owner' };
      const { AgentIslandService } = await import('../service.js');
      const service = new AgentIslandService({
        getMainWindow: () => null,
        nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined, playSound: vi.fn(() => true) },
        playSoundWithoutHelper: vi.fn(),
        getManualUnreadStorageScope: () => scope,
      });
      service.setEnabled(false);
      const hydrate = async () => {
        service.getForegroundTaskActivity();
        await settleAsyncReads();
        service.getForegroundTaskActivity();
        await settleAsyncReads();
      };
      await hydrate();
      expect(cardIds(service)).toEqual(['card-q1']);
      service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'earlier'), () => false, true);

      scope = { userDataDir: dirB, ownerId: 'test-owner' };
      await hydrate();
      expect(cardIds(service)).toEqual(['card-q1']);
      expect(() => service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'later'), () => false, true)).not.toThrow();
    });

    it('refuses the later answer while the earlier one is still being sent', async () => {
      const w = await world();
      expect(w.submit(followUp('q1', 'good'), true)).toBe('sent');
      expect(w.submit(followUp('q1', 'bad'), true)).toBe('refused');
      expect(w.state()).toEqual({ received: 0, cards: 5, dot: true });
      w.accept(followUp('q1', 'good'));
      expect(w.state()).toEqual({ received: 1, cards: 4, dot: true });
    });

    it('refuses the later answer right after the earlier one was accepted, and keeps the other cards', async () => {
      const w = await world();
      w.submit(followUp('q1', 'good'), true);
      w.accept(followUp('q1', 'good'));
      const later = w.submit(followUp('q1', 'bad'), true);
      phoneOrDesktop(later, w.accept, followUp('q1', 'bad'));
      expect(later).toBe('refused');
      expect(w.state()).toEqual({ received: 1, cards: 4, dot: true });
    });

    it('refuses the later answer once the card already left the list, and keeps the other cards', async () => {
      const w = await world();
      mocks.verifyRestoredAsyncQuestions.mockResolvedValueOnce(['q2', 'q3', 'q4', 'q5'].map((id) => ({ ...card(id), until: until(w.service)! })));
      await w.service.refreshRestoredQuestions('s1');
      const later = w.submit(followUp('q1', 'bad'), true);
      phoneOrDesktop(later, w.accept, followUp('q1', 'bad'));
      expect(later).toBe('refused');
      expect(w.state()).toEqual({ received: 0, cards: 4, dot: true });
    });

    it('refuses the later answer while the earlier one is still being prepared, even after 16 seconds', async () => {
      const w = await world();
      const clock = vi.spyOn(Date, 'now');
      try {
        const start = Date.now();
        clock.mockReturnValue(start);
        w.prepare(followUp('q1', 'good'), true);
        clock.mockReturnValue(start + 16_000);
        expect(w.submit(followUp('q1', 'bad'), true)).toBe('refused');
        expect(w.state()).toEqual({ received: 0, cards: 5, dot: true });
      } finally {
        clock.mockRestore();
      }
      expect(w.submit(followUp('q1', 'good'), true)).toBe('sent');
      w.accept(followUp('q1', 'good'));
      expect(w.state()).toEqual({ received: 1, cards: 4, dot: true });
    });

    it('lets the later answer through when preparing the earlier one threw before it was queued', async () => {
      const w = await world();
      w.prepare(followUp('q1', 'good'), true);
      w.settle(followUp('q1', 'good'));
      expect(w.submit(followUp('q1', 'bad'), true)).toBe('sent');
      w.accept(followUp('q1', 'bad'));
      expect(w.state()).toEqual({ received: 1, cards: 4, dot: true });
    });

    it('lets the card be answered again after the queued answer was withdrawn', async () => {
      const w = await world();
      expect(w.submit(followUp('q1', 'good'), true)).toBe('sent');
      expect(w.submit(followUp('q1', 'bad'), true)).toBe('refused');
      w.withdraw(followUp('q1', 'good'));
      expect(w.submit(followUp('q1', 'bad'), true)).toBe('sent');
      w.accept(followUp('q1', 'bad'));
      expect(w.state()).toEqual({ received: 1, cards: 4, dot: true });
    });

    it('lets the later answer through when the earlier one failed, and the card is still there', async () => {
      const w = await world();
      w.submit(followUp('q1', 'good'), true);
      w.fail(followUp('q1', 'good'));
      expect(w.state()).toEqual({ received: 0, cards: 5, dot: true });
      expect(w.submit(followUp('q1', 'bad'), true)).toBe('sent');
      w.accept(followUp('q1', 'bad'));
      expect(w.state()).toEqual({ received: 1, cards: 4, dot: true });
    });

    it('still lets the user add more from the history after the card was answered, touching no other card', async () => {
      const w = await world();
      w.submit(followUp('q1', 'good'), true);
      w.accept(followUp('q1', 'good'));
      expect(w.submit(followUp('q1', 'more'), false)).toBe('sent');
      w.accept(followUp('q1', 'more'));
      expect(w.state()).toEqual({ received: 2, cards: 4, dot: true });
    });

    it('keeps every card when an answer matches none of them', async () => {
      const w = await world();
      expect(w.submit(followUp('other', 'more'), false)).toBe('sent');
      w.accept(followUp('other', 'more'));
      expect(w.submit(followUp('gone', 'bad'), true)).toBe('refused');
      expect(w.state()).toEqual({ received: 1, cards: 5, dot: true });
    });

    it('does not send twice when the same device retries the same answer', async () => {
      const w = await world();
      w.submit(followUp('q1', 'good'), true);
      w.accept(followUp('q1', 'good'));
      expect(w.submit(followUp('q1', 'good'), true)).toBe('sent');
      w.accept(followUp('q1', 'good'));
      expect(w.state()).toEqual({ received: 1, cards: 4, dot: true });
    });
  });

  it('marks a refused restored answer so the phone can tell it apart from other refusals', async () => {
    const service = await restart(await quitAsking({ source: twoCards }));
    service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'phone'), () => false);
    let refused: unknown;
    try { service.claimRestoredQuestionFollowUp('s1', followUp('q1', 'desktop'), () => false); } catch (error) { refused = error; }
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(isRestoredQuestionAlreadyAnswered(refused)).toBe(true);
    expect(isRestoredQuestionAlreadyAnswered(new Error('[PRECONDITION_FAILED] Account is changing'))).toBe(false);
  });

  it('keeps an answer that is still being prepared authoritative however long it takes, until it settles without being queued', async () => {
    const service = await restart(await quitAsking({ source: twoCards }));
    const clock = vi.spyOn(Date, 'now');
    try {
      const start = Date.now();
      clock.mockReturnValue(start);
      service.claimRestoredQuestionFollowUp('s1', followUp('q2', 'first'), () => false);
      clock.mockReturnValue(start + 20_000);
      expect(() => service.claimRestoredQuestionFollowUp('s1', followUp('q2', 'second'), () => false)).toThrow(/\[PRECONDITION_FAILED\] RESTORED_QUESTION_ALREADY_ANSWERED/);
      service.settleRestoredQuestionFollowUp('s1', followUp('q2', 'first'), () => false);
      expect(() => service.claimRestoredQuestionFollowUp('s1', followUp('q2', 'second'), () => false)).not.toThrow();
    } finally {
      clock.mockRestore();
    }
  });

  it('looks the cards up in the database again only when asked to verify before sending', async () => {
    const service = await restart(await quitAsking({ source: twoCards }));
    service.registerDeviceSessionIpc();
    const handler = mocks.ipcHandle.mock.calls.findLast(([channel]) => channel === 'agent-island:restored-question-cards')![1] as
      (event: unknown, sessionId: string, options?: unknown) => Promise<{ cards: { clientId: string }[] } | null>;
    mocks.verifyRestoredAsyncQuestions.mockClear();
    expect((await handler({}, 's1'))?.cards.map((item) => item.clientId)).toEqual(['card-q1', 'card-q2']);
    expect(mocks.verifyRestoredAsyncQuestions).not.toHaveBeenCalled();
    mocks.verifyRestoredAsyncQuestions.mockResolvedValueOnce([{ clientId: 'card-q2', requestId: 'q2', until: until(service)! }]);
    expect((await handler({}, 's1', { verify: true }))?.cards.map((item) => item.clientId)).toEqual(['card-q2']);
  });

  it('drops a card that no longer checks out when the list is refreshed', async () => {
    const service = await restart(await quitAsking({ source: twoCards }));
    mocks.verifyRestoredAsyncQuestions.mockResolvedValueOnce([{ clientId: 'card-q2', requestId: 'q2', until: until(service)! }]);
    await service.refreshRestoredQuestions('s1');
    expect(cardIds(service)).toEqual(['card-q2']);
    mocks.verifyRestoredAsyncQuestions.mockResolvedValueOnce([]);
    await service.refreshRestoredQuestions('s1');
    expect(view(service)).toMatchObject({ waitingCount: 0, restored: [] });
  });

  it('expires each card at its own original deadline', async () => {
    const dir = await quitAsking({ minutes: 1, source: () => [{ sessionId: 's1', minutes: 1, questions: [card('q1')] }] });
    const later = await quitAsking({ source: () => [{ sessionId: 's1', minutes: 5, questions: [card('q2')] }] });
    const merged = JSON.parse(readFileSync(ownerScopedPath(dir, 'test-owner', 'completed-unread-handoff.json'), 'utf8'));
    const extra = JSON.parse(readFileSync(ownerScopedPath(later, 'test-owner', 'completed-unread-handoff.json'), 'utf8'));
    merged.awaitingQuestions[0].questions.push(...extra.awaitingQuestions[0].questions);
    writeFileSync(ownerScopedPath(dir, 'test-owner', 'completed-unread-handoff.json'), JSON.stringify(merged));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const service = await restart(dir);
    expect(cardIds(service)).toEqual(['card-q1', 'card-q2']);
    vi.advanceTimersByTime(61_000);
    expect(cardIds(service)).toEqual(['card-q2']);
    vi.advanceTimersByTime(5 * 60_000);
    expect(view(service)).toMatchObject({ waitingCount: 0, restored: [] });
  });

  it('reports a restored question as waiting in the full active-session list used by phones', async () => {
    const service = await restart(await quitAsking());
    expect(service.listPublishableActiveSessions()).toEqual([expect.objectContaining({
      sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction', activityAttention: true,
    })]);
    service.noteAcceptedUserInput('s1');
    expect(service.listPublishableActiveSessions().some((row) => row.sessionId === 's1')).toBe(false);

    const both = await restart(await quitAsking({ unread: true }));
    expect(both.listPublishableActiveSessions().filter((row) => row.sessionId === 's1')).toEqual([expect.objectContaining({
      sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction', activityAttention: true,
    })]);
  });

  it('does not stamp a restored question with fresh activity times on every list read', async () => {
    const service = await restart(await quitAsking());
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(base);
      const first = service.listPublishableActiveSessions();
      clock.mockReturnValue(base + 60_000);
      const second = service.listPublishableActiveSessions();
      expect(first).toEqual([expect.objectContaining({
        sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction', activityAttention: true,
      })]);
      expect(first).toEqual(second);
      expect(first[0]).not.toHaveProperty('activityStartedAtMs');
      expect(first[0]).not.toHaveProperty('activityLastActivityAtMs');
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the restored unread timestamps when the same task is waiting for an answer', async () => {
    const service = await restart(await quitAsking({
      asking: false, unread: true, source: () => [{ sessionId: 's1', minutes: 120, questions: [card('q1')] }],
    }));
    const rows = service.listPublishableActiveSessions().filter((row) => row.sessionId === 's1');
    expect(rows).toEqual([expect.objectContaining({
      sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction', activityAttention: true,
    })]);
    expect(rows[0]?.activityStartedAtMs).toEqual(expect.any(Number));
    expect(rows[0]?.activityStartedAtMs).toBeGreaterThan(0);
    expect(rows[0]?.activityLastActivityAtMs).toEqual(rows[0]?.activityStartedAtMs);
  });

  it('keeps reporting a restored question after an ordinary message in the same task', async () => {
    const service = await restart(await quitAsking());
    service.handleUserPrompt(meta, 'also add charts', { clientId: 'user-1' });
    service.handleAgentEvent(meta, doneEvent());
    expect(service.getForegroundTaskActivity().waitingCount).toBe(1);
    expect(service.listPublishableActiveSessions().filter((row) => row.sessionId === 's1')).toEqual([expect.objectContaining({
      sessionId: 's1', activityPhase: 'needs-interaction', activityAttention: true,
    })]);
  });

  it('does not extend the deadline when the result was viewed long before quitting', async () => {
    const service = await restart(await quitAsking({
      quitAfterMs: 30 * 60_000, source: () => [{ sessionId: 's1', minutes: 120, questions: [card('q1')] }, { sessionId: 'unknown', minutes: 120, questions: [card('qx')] }],
    }));
    expect(service.listRestoredAwaitingQuestions()).toEqual(['s1']);
    expect(until(service)).toBeLessThanOrEqual(Date.now() + 120 * 60_000);
  });

  it('leaves muted, hidden and snoozed tasks out of the phone count but keeps the sidebar list', async () => {
    const muted = await restart(await quitAsking());
    mocks.isSessionNotificationsMutedSync.mockImplementation((id: string) => id === 's1');
    try {
      expect(view(muted)).toMatchObject({ waitingCount: 0, restored: ['s1'] });
    } finally {
      mocks.isSessionNotificationsMutedSync.mockReturnValue(false);
    }
    const sidebarHidden = await restart(await quitAsking());
    sidebarHidden.setSidebarVisibility({ hiddenSessionIds: ['s1'], knownSessionIds: ['s1'], fallbackRules: { hideAutomations: false, hideTaskCreated: false, hideTeammates: false } });
    expect(view(sidebarHidden)).toMatchObject({ waitingCount: 1, restored: ['s1'] });
    const hidden = await restart(await quitAsking());
    mocks.isSessionHiddenSync.mockImplementation((id: string) => id === 's1');
    try {
      expect(view(hidden)).toMatchObject({ waitingCount: 0, restored: ['s1'] });
    } finally {
      mocks.isSessionHiddenSync.mockReturnValue(false);
    }
    const dir = await quitAsking();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task', snoozedUntil: later, snoozedAt: new Date().toISOString() } as never);
    expect(view(await restart(dir))).toMatchObject({ waitingCount: 0, restored: ['s1'] });
  });

  it('refreshes the phone once the restored task title is known', async () => {
    const dir = await quitAsking();
    let release!: () => void;
    mocks.getSessionRowSnapshot.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ status: 'active', title: 'Weekly report', archivedAt: null } as never);
    }) as never);
    const service = await restart(dir);
    service.getForegroundTaskActivity();
    const changed = vi.fn();
    service.subscribeTaskOverview(changed);
    release();
    await settleAsyncReads();
    expect(changed).toHaveBeenCalled();
    expect(service.getForegroundTaskActivity().selected).toMatchObject({ sessionId: 's1', title: 'Weekly report' });
  });

  it('reads inbox facts a bounded number of times when the restored task runs again', async () => {
    const service = await restart(await quitAsking());
    service.handleUserPrompt(meta, 'pick up again');
    await settleAsyncReads();
    const before = mocks.readSessionInboxFacts.mock.calls.length;
    for (let read = 0; read < 10; read += 1) {
      service.getForegroundTaskActivity();
      await settleAsyncReads();
    }
    expect(mocks.readSessionInboxFacts.mock.calls.length - before).toBeLessThanOrEqual(1);
  });
});

describe('Leads with running Workers on the phone', () => {
  const workerLeads = new Map<string, string>();
  let remoteLeads: string[] = [];
  const running = (): AgentEvent => ({ type: 'status', data: { isRunning: true, status: 'Running' } } as AgentEvent);
  const silentDone = (): AgentEvent => ({ ...doneEvent(), agentMeta: { silentCompletion: true } } as AgentEvent);
  const registerSource = (module: object, source: unknown) => {
    if ('registerAgentIslandOrcaWorkerSource' in module) {
      (module as { registerAgentIslandOrcaWorkerSource(source: unknown): void }).registerAgentIslandOrcaWorkerSource(source);
    }
  };
  const counts = (service: AgentIslandService) => {
    const { waitingCount, unreadCount, runningCount, selected } = service.getForegroundTaskActivity();
    return { waitingCount, unreadCount, runningCount, selected: selected ? { sessionId: selected.sessionId, title: selected.title, status: selected.status } : null };
  };

  async function launch() {
    const module = await import('../service.js');
    registerSource(module, {
      leadOf: async (workerSessionId: string) => workerLeads.get(workerSessionId) ?? null,
      runningRemoteLeads: () => remoteLeads,
    });
    const service = new module.AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    service.setEnabled(false);
    return service;
  }

  async function startWorker(service: AgentIslandService, workerSessionId: string, leadSessionId = 'lead') {
    workerLeads.set(workerSessionId, leadSessionId);
    markKnownOrcaWorkerSession(workerSessionId);
    service.handleAgentEvent({ sessionId: workerSessionId, agentKind: 'codex' }, running());
    service.getForegroundTaskActivity();
    await settleAsyncReads();
  }

  beforeEach(() => {
    workerLeads.clear();
    remoteLeads = [];
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' } as never);
    mocks.getSessionRowSnapshot.mockImplementation(async (...args: unknown[]) => ({ status: 'active', title: args[0] === 'lead' ? 'Plan the release' : String(args[0]), archivedAt: null }) as never);
  });

  afterEach(async () => {
    registerSource(await import('../service.js'), null);
  });

  it('keeps counting a Lead as running after its own turn ended silently while a Worker still runs', async () => {
    const service = await launch();
    service.setCompletionDeferResolver(() => true);
    service.handleUserPrompt({ sessionId: 'lead', agentKind: 'codex' }, 'split the work');
    await startWorker(service, 'w1');
    service.handleAgentEvent({ sessionId: 'lead', agentKind: 'codex' }, silentDone());
    await settleAsyncReads();
    expect(counts(service)).toMatchObject({ waitingCount: 0, unreadCount: 0, runningCount: 1, selected: { sessionId: 'lead', status: 'running' } });
  });

  it('counts a Lead whose Worker was woken by its own schedule, and after a restart when the Lead has no row', async () => {
    const service = await launch();
    await startWorker(service, 'w1');
    await vi.waitFor(() => expect(counts(service)).toEqual({
      waitingCount: 0, unreadCount: 0, runningCount: 1,
      selected: { sessionId: 'lead', title: 'Plan the release', status: 'running' },
    }));
  });

  it('counts one Lead once for several Workers, and returns to zero when the last Worker ends', async () => {
    const service = await launch();
    const changed = vi.fn();
    service.subscribeTaskOverview(changed);
    await startWorker(service, 'w1');
    await startWorker(service, 'w2');
    expect(changed).toHaveBeenCalled();
    expect(counts(service).runningCount).toBe(1);
    changed.mockClear();
    service.handleAgentEvent({ sessionId: 'w1', agentKind: 'codex' }, doneEvent());
    expect(counts(service).runningCount).toBe(1);
    service.handleAgentEvent({ sessionId: 'w2', agentKind: 'codex' }, doneEvent());
    expect(changed).toHaveBeenCalled();
    expect(counts(service)).toMatchObject({ waitingCount: 0, unreadCount: 0, runningCount: 0 });
  });

  it('does not count a running Lead twice when its Worker also runs', async () => {
    const service = await launch();
    service.handleUserPrompt({ sessionId: 'lead', agentKind: 'codex' }, 'keep going');
    await startWorker(service, 'w1');
    expect(counts(service)).toMatchObject({ waitingCount: 0, unreadCount: 0, runningCount: 1 });
  });

  it('keeps an unanswered question blue while the Lead or only its Worker runs, and turns orange again once answered', async () => {
    const service = await launch();
    service.handleUserPrompt({ sessionId: 'lead', agentKind: 'codex' }, 'ask me');
    handleInteractionRequestForTest(service, { sessionId: 'lead' }, { kind: 'ask_user_question', requestId: 'q1', questions: [{ question: 'Which week?' }], delivery: 'async' } as InteractionRequest);
    expect(counts(service)).toMatchObject({ waitingCount: 1, runningCount: 0 });
    await startWorker(service, 'w1');
    expect(counts(service)).toMatchObject({ waitingCount: 1, runningCount: 0 });
    service.handleAgentEvent({ sessionId: 'lead', agentKind: 'codex' }, doneEvent());
    expect(counts(service)).toMatchObject({ waitingCount: 1, runningCount: 0 });
    service.handleInteractionDismissed('lead', 'q1');
    service.handleSessionAttentionCleared('lead', 'explicit');
    await settleAsyncReads();
    expect(counts(service)).toMatchObject({ waitingCount: 0, unreadCount: 0, runningCount: 1 });
  });

  it('keeps an unread Lead green while its Worker runs, and turns it orange once viewed', async () => {
    const service = await launch();
    service.handleUserPrompt({ sessionId: 'lead', agentKind: 'codex' }, 'write the plan');
    service.handleAgentEvent({ sessionId: 'lead', agentKind: 'codex' }, doneEvent());
    await startWorker(service, 'w1');
    expect(counts(service)).toMatchObject({ waitingCount: 0, unreadCount: 1, runningCount: 0 });
    service.handleSessionAttentionCleared('lead', 'explicit');
    await settleAsyncReads();
    expect(counts(service)).toMatchObject({ waitingCount: 0, unreadCount: 0, runningCount: 1 });
  });

  it.each([
    ['archived', { status: 'archived', kind: 'task' }],
    ['snoozed', { status: 'active', kind: 'task', snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(), snoozedAt: new Date().toISOString() }],
  ])('leaves out a %s Lead', async (_label, facts) => {
    mocks.readSessionInboxFacts.mockImplementation(async (id: string) => (id === 'lead' ? facts : { status: 'active', kind: 'task' }) as never);
    const service = await launch();
    await startWorker(service, 'w1');
    await settleAsyncReads();
    expect(counts(service).runningCount).toBe(0);
  });

  it('leaves out a Lead with notifications muted, as for its own runs', async () => {
    mocks.isSessionNotificationsMutedSync.mockImplementation((id: string) => id === 'lead');
    try {
      const service = await launch();
      await startWorker(service, 'w1');
      await settleAsyncReads();
      expect(counts(service).runningCount).toBe(0);
    } finally {
      mocks.isSessionNotificationsMutedSync.mockImplementation(() => false);
    }
  });

  it('counts a Lead whose Worker runs on another computer and refreshes when that Worker changes', async () => {
    const service = await launch();
    const changed = vi.fn();
    service.subscribeTaskOverview(changed);
    remoteLeads = ['lead'];
    if ('handleOrcaWorkerChanged' in service) (service as { handleOrcaWorkerChanged(leadSessionId: string): void }).handleOrcaWorkerChanged('lead');
    expect(changed).toHaveBeenCalled();
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    expect(counts(service).runningCount).toBe(1);
    remoteLeads = [];
    expect(counts(service).runningCount).toBe(0);
  });

  it('reads the inbox facts of a Lead with a restored question and a running Worker a bounded number of times', async () => {
    const service = await launch();
    (service as unknown as { restoredAwaitingQuestions: Map<string, unknown> }).restoredAwaitingQuestions.set('lead',
      { batch: 'b', cards: [{ clientId: 'card-lead', requestId: 'q-lead', until: Date.now() + 3_600_000 }] });
    await startWorker(service, 'w1');
    for (let i = 0; i < 3; i += 1) {
      service.getForegroundTaskActivity();
      await settleAsyncReads();
    }
    mocks.readSessionInboxFacts.mockClear();
    for (let i = 0; i < 10; i += 1) {
      service.getForegroundTaskActivity();
      await settleAsyncReads();
    }
    expect(mocks.readSessionInboxFacts.mock.calls.filter(([id]) => id === 'lead')).toHaveLength(0);
    expect(counts(service)).toMatchObject({ waitingCount: 1, runningCount: 0 });
  });

  it('keeps the Lead out of the unread handoff and other overview readers', async () => {
    const service = await launch();
    await startWorker(service, 'w1');
    service.getForegroundTaskActivity();
    await settleAsyncReads();
    expect(service.getLocalTaskOverview().map((row) => row.sessionId)).not.toContain('lead');
    expect('getPhoneTaskOverview' in service ? (service as { getPhoneTaskOverview(): { sessionId: string }[] }).getPhoneTaskOverview().map((row) => row.sessionId) : []).toContain('lead');
  });
});

describe('publishable active sessions match replaySessionActivity', () => {
  const storageDirs: string[] = [];
  afterEach(() => {
    for (const dir of storageDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  async function launch(dir: string) {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
      getManualUnreadStorageScope: () => ({ userDataDir: dir, ownerId: 'test-owner' }),
    });
    service.setEnabled(false);
    return service;
  }

  function replayedPublishableIds(service: AgentIslandService): string[] {
    const replayed: Array<{ sessionId: string; phase: string; attention?: boolean }> = [];
    service.replaySessionActivity((payload) => { replayed.push(payload as never); });
    return replayed
      .filter((p) => p.phase === 'running' || p.phase === 'needs-interaction' || p.attention === true)
      .map((p) => p.sessionId);
  }

  it('includes idle-released <24h unread, >24h ledger unread, teammate-task unread, and silenced relay holds', async () => {
    vi.useFakeTimers();
    const base = new Date('2026-06-01T00:00:00Z').getTime();
    vi.setSystemTime(base);
    const dir = mkdtempSync(path.join(tmpdir(), 'island-publishable-'));
    storageDirs.push(dir);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Task', archivedAt: null } as never);
    mocks.readSessionInboxFacts.mockImplementation(async (id: string) => (
      id === 'teammate-unread'
        ? { status: 'active', kind: 'teammate-task', teammate: true }
        : { status: 'active', kind: 'task' }
    ) as never);
    const service = await launch(dir);
    try {
      service.handleUserPrompt({ sessionId: 'ledger-old', agentKind: 'codex' }, 'old work');
      service.handleAgentEvent({ sessionId: 'ledger-old', agentKind: 'codex' }, doneEvent());
      service.handleSessionClosed('ledger-old', { reason: 'process-closed' });

      vi.setSystemTime(base + 25 * 60 * 60 * 1_000);
      service.handleSessionClosed('ledger-old', { reason: 'process-closed' });

      service.handleUserPrompt({ sessionId: 'idle-unread', agentKind: 'pi' }, 'fresh work');
      service.handleAgentEvent({ sessionId: 'idle-unread', agentKind: 'pi' }, doneEvent());
      service.handleSessionClosed('idle-unread', { reason: 'process-closed' });

      service.handleUserPrompt({ sessionId: 'teammate-unread', agentKind: 'claude-code' }, 'partner work');
      service.handleAgentEvent({ sessionId: 'teammate-unread', agentKind: 'claude-code' }, doneEvent());
      service.handleSessionClosed('teammate-unread', { reason: 'process-closed' });

      service.handleScheduleEvent({ type: 'silenced', scheduleId: 'sched-hold', runId: 'run-hold', sessionId: 'held-quiet' });
      service.handleUserPrompt({ sessionId: 'held-quiet', agentKind: 'codex' }, 'quiet run');
      service.handleAgentEvent({ sessionId: 'held-quiet', agentKind: 'codex' }, doneEvent());
      service.handleSessionClosed('held-quiet', { reason: 'process-closed' });

      const rows = service.listPublishableActiveSessions();
      const byId = new Map(rows.map((row) => [row.sessionId, row]));
      expect([...byId.keys()].sort()).toEqual(replayedPublishableIds(service).sort());
      expect(byId.get('idle-unread')).toMatchObject({ activityPhase: 'completed', activityAttention: true, isTurnRunning: false });
      expect(byId.get('ledger-old')).toMatchObject({ activityPhase: 'completed', activityAttention: true, isTurnRunning: false });
      expect(byId.get('teammate-unread')).toMatchObject({ activityPhase: 'completed', activityAttention: true, isTurnRunning: false });
      expect(byId.get('held-quiet')).toMatchObject({ activityPhase: 'running', activityAttention: false, isTurnRunning: false });
    } finally {
      service.resetRuntimeState();
    }
  });

  it('excludes archived sessions, expired errors, group chats, and completed orca workers', async () => {
    vi.useFakeTimers();
    const base = new Date('2026-06-01T00:00:00Z').getTime();
    vi.setSystemTime(base);
    const dir = mkdtempSync(path.join(tmpdir(), 'island-publishable-filter-'));
    storageDirs.push(dir);
    const service = await launch(dir);
    try {
      service.handleUserPrompt({ sessionId: 'archived-1', agentKind: 'codex' }, 'archive me');
      service.handleAgentEvent({ sessionId: 'archived-1', agentKind: 'codex' }, doneEvent());
      service.handleSessionStatusChanged('archived-1', 'archived');

      service.handleUserPrompt({ sessionId: 'expired-err', agentKind: 'codex' }, 'fail');
      service.handleAgentEvent({ sessionId: 'expired-err', agentKind: 'codex' }, { type: 'error', data: { message: 'boom', isTerminal: true } } as AgentEvent);
      service.handleSessionClosed('expired-err', { reason: 'process-closed' });

      markKnownOrcaWorkerSession('worker-done');
      service.handleUserPrompt({ sessionId: 'worker-done', agentKind: 'codex' }, 'worker task');
      service.handleAgentEvent({ sessionId: 'worker-done', agentKind: 'codex' }, doneEvent());

      service.handleUserPrompt({ sessionId: 'read-done', agentKind: 'codex' }, 'read task');
      service.handleAgentEvent({ sessionId: 'read-done', agentKind: 'codex' }, doneEvent());
      service.handleSessionAttentionCleared('read-done', 'explicit');

      const internalState = (service as unknown as { state: AgentIslandState }).state;
      syncAgentIslandGroupChat(internalState, 'grp-1', {
        groupId: 'grp-1',
        name: 'Team',
        messageId: 'm-1',
        preview: 'hello',
        mentioned: true,
        lastMessageAt: base,
        members: [],
      }, [], '@you', base);

      vi.setSystemTime(base + 5 * 60 * 60 * 1_000);

      expect(service.listPublishableActiveSessions()).toEqual([]);
      expect(replayedPublishableIds(service)).toEqual([]);
    } finally {
      forgetKnownOrcaWorkerSession('worker-done');
      service.resetRuntimeState();
    }
  });

  it('validates cold-restored unread entries before publishing and excludes archived or group rows', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-publishable-restore-'));
    storageDirs.push(dir);
    const now = Date.now();
    writeCompletedUnreadHandoff(dir, 'test-owner', [
      { sessionId: 'restored-teammate', completionToken: 'tok-tm', completedAt: now - 60_000 },
      { sessionId: 'restored-archived', completionToken: 'tok-arch', completedAt: now - 60_000 },
      { sessionId: 'restored-group', completionToken: 'tok-grp', completedAt: now - 60_000 },
    ], []);
    const pendingRows = new Map<string, PromiseWithResolvers<unknown>>();
    mocks.getSessionRowSnapshot.mockImplementation(((id?: string) => {
      const deferred = Promise.withResolvers<unknown>();
      if (id) pendingRows.set(id, deferred);
      return deferred.promise;
    }) as never);
    const pendingFacts = Promise.withResolvers<Record<string, unknown>>();
    mocks.readSessionInboxFacts.mockImplementation(async (id: string) => {
      const map = await pendingFacts.promise;
      return (map[id] ?? null) as never;
    });
    mocks.readAgentIslandCompanion.mockImplementation(async (id: string) => (
      id === 'restored-group'
        ? { botId: 'b1', groupId: 'g1', companion: { name: 'Group', groupName: 'Team', hue: 'blue', glyph: 'G', glyphIsInitial: true } }
        : null
    ));
    const service = await launch(dir);
    try {
      expect(service.listPublishableActiveSessions()).toEqual([]);
      expect(replayedPublishableIds(service)).toEqual([]);

      pendingRows.get('restored-teammate')?.resolve({ status: 'active', title: 'Partner Task', archivedAt: null, agentKind: 'pi' });
      pendingRows.get('restored-archived')?.resolve({ status: 'archived', title: 'Old Task', archivedAt: now });
      pendingRows.get('restored-group')?.resolve({ status: 'active', title: 'Group Chat', archivedAt: null, source: 'bot' });
      pendingFacts.resolve({
        'restored-teammate': { status: 'active', kind: 'teammate-task', teammate: true },
        'restored-archived': { status: 'archived', kind: 'task' },
        'restored-group': { status: 'active', kind: 'task' },
      });

      await vi.waitFor(() => {
        expect(service.listPublishableActiveSessions().map((row) => row.sessionId)).toEqual(['restored-teammate']);
      });
      expect(replayedPublishableIds(service)).toEqual(['restored-teammate']);
      expect(service.listPublishableActiveSessions()[0]).toMatchObject({
        sessionId: 'restored-teammate',
        agentKind: 'pi',
        activityPhase: 'completed',
        activityAttention: true,
        activityCompletionToken: 'tok-tm',
      });
    } finally {
      service.resetRuntimeState();
    }
  });

  it('loads inbox facts for question-only cold restores after verification without repeated polling', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-publishable-qonly-'));
    storageDirs.push(dir);
    const now = Date.now();
    writeCompletedUnreadHandoff(dir, 'test-owner', [], [
      {
        sessionId: 'q-only',
        until: now + 3_600_000,
        questions: [{ clientId: 'card-q1', requestId: 'q1', until: now + 3_600_000 }],
      },
    ]);
    mocks.verifyRestoredAsyncQuestions.mockResolvedValue([
      { clientId: 'card-q1', requestId: 'q1', until: now + 3_600_000 },
    ]);
    mocks.readSessionInboxFacts.mockResolvedValue({ status: 'active', kind: 'task' } as never);
    mocks.tapWindowBroadcast.mockClear();
    const service = await launch(dir);
    try {
      expect(service.listPublishableActiveSessions()).toEqual([]);
      await vi.waitFor(() => {
        expect(mocks.tapWindowBroadcast.mock.calls.some(([channel, payload]) =>
          channel === SESSION_ACTIVITY_CHANNEL
          && (payload as { sessionId?: string; phase?: string }).sessionId === 'q-only'
          && (payload as { phase?: string }).phase === 'needs-interaction')).toBe(true);
      });
      expect(service.listPublishableActiveSessions()).toEqual([expect.objectContaining({
        sessionId: 'q-only',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        activityAttention: true,
      })]);
      expect(replayedPublishableIds(service)).toEqual(['q-only']);
    } finally {
      service.resetRuntimeState();
    }
  });

  it('omits success action summary for manual unread entries and excludes hidden sessions', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'island-publishable-manual-'));
    storageDirs.push(dir);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', title: 'Task', archivedAt: null } as never);
    const service = await launch(dir);
    try {
      const marked = await service.handleManualUnreadMarked('manual-1');
      expect(marked.marked).toBe(true);
      const row = service.listPublishableActiveSessions().find((item) => item.sessionId === 'manual-1');
      expect(row).toMatchObject({
        sessionId: 'manual-1',
        activityPhase: 'completed',
        activityAttention: true,
        activityCompletionToken: marked.completionToken,
      });
      expect(row).not.toHaveProperty('activityCurrentActionSummary');

      mocks.isSessionHiddenSync.mockImplementation((id: string) => id === 'manual-1');
      expect(service.listPublishableActiveSessions().some((item) => item.sessionId === 'manual-1')).toBe(false);

      service.handlePageSessionUpdate('page-unread', 'running');
      expect(service.listPublishableActiveSessions().some((item) => item.sessionId === 'page-unread')).toBe(false);
    } finally {
      mocks.isSessionHiddenSync.mockReturnValue(false);
      service.resetRuntimeState();
    }
  });
});

describe('AgentIslandService.reconcileSessionIdle', () => {
  it('clears a stale running local session without suppressing future turns', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    const meta = { sessionId: 'stale-run', agentKind: 'claude-code' as const };
    service.handleUserPrompt(meta, 'first prompt');
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 1 });

    expect(service.reconcileSessionIdle('stale-run')).toBe(true);
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 0, unreadCount: 0 });
    expect(service.getLocalTaskActivitySnapshots().find((row) => row.sessionId === 'stale-run')).toBeUndefined();

    service.handleUserPrompt(meta, 'second prompt');
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 1 });
    service.handleAgentEvent(meta, textEvent('Finished cleanly.', true));
    service.handleAgentEvent(meta, doneEvent());
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 0, unreadCount: 1 });
  });

  it('preserves terminal error, completed, and background-work sessions during idle reconciliation', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    const errMeta = { sessionId: 'err-task', agentKind: 'claude-code' as const };
    service.handleUserPrompt(errMeta, 'will fail');
    service.handleAgentEvent(errMeta, {
      type: 'error',
      source: 'claude-code',
      data: { message: 'boom', isTerminal: true },
    } as AgentEvent);
    expect(service.reconcileSessionIdle('err-task')).toBe(false);
    expect(service.getLocalTaskActivitySnapshots().find((row) => row.sessionId === 'err-task')?.phase).toBe('error');

    const bgMeta = { sessionId: 'bg-task', agentKind: 'claude-code' as const };
    service.setSessionBackgroundWork(bgMeta, true);
    expect(service.reconcileSessionIdle('bg-task')).toBe(false);
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 1 });
  });

  it('preserves pending deferred completions during idle reconciliation until queue empties', async () => {
    const { AgentIslandService } = await import('../service.js');
    let deferCompletion = true;
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void frameOrFrames;
      return state.visible;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const onSessionActivityChange = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      onSessionActivityChange,
    });
    service.setCompletionDeferResolver(() => deferCompletion);
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        complete: customSound('complete.wav'),
      },
    });

    const pendingMeta = { sessionId: 'deferred-pending', agentKind: 'codex' as const };
    service.handleUserPrompt(pendingMeta, 'finish first turn');
    service.handleAgentEvent(pendingMeta, doneEvent());
    playSound.mockClear();

    expect(service.reconcileSessionIdle('deferred-pending')).toBe(false);
    expect(playSound).not.toHaveBeenCalled();
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'deferred-pending', phase: 'running', attention: false }),
    ]);

    deferCompletion = false;
    service.notifyQueueEmptied('deferred-pending');
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'deferred-pending', phase: 'completed', attention: true }),
    ]);
  });

  it('replays a ready deferred completion during idle reconciliation instead of deleting it', async () => {
    const { AgentIslandService } = await import('../service.js');
    let deferCompletion = true;
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void frameOrFrames;
      return state.visible;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const onSessionActivityChange = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      onSessionActivityChange,
    });
    service.setCompletionDeferResolver(() => deferCompletion);
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        complete: customSound('complete.wav'),
      },
    });

    const readyMeta = { sessionId: 'deferred-ready', agentKind: 'codex' as const };
    service.handleUserPrompt(readyMeta, 'finish second turn');
    service.handleAgentEvent(readyMeta, doneEvent());
    playSound.mockClear();

    deferCompletion = false;
    expect(service.reconcileSessionIdle('deferred-ready')).toBe(true);
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: 'deferred-ready', phase: 'completed', attention: true }),
    ]);
  });

  it('promotes active backgroundWorkSignal to background work during idle reconciliation and clears when it ends', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    const meta = { sessionId: 'bg-signal-task', agentKind: 'claude-code' as const };
    service.handleUserPrompt(meta, 'foreground work');
    service.setSessionBackgroundWork(meta, true);

    expect(service.reconcileSessionIdle('bg-signal-task')).toBe(true);
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 1, unreadCount: 0 });
    expect(service.getLocalTaskActivitySnapshots().find((row) => row.sessionId === 'bg-signal-task')).toMatchObject({
      sessionId: 'bg-signal-task',
      phase: 'running',
    });

    expect(service.reconcileSessionIdle('bg-signal-task')).toBe(false);

    service.setSessionBackgroundWork(meta, false);
    expect(service.getForegroundTaskActivity()).toMatchObject({ runningCount: 0, unreadCount: 0 });
    expect(service.getLocalTaskActivitySnapshots().find((row) => row.sessionId === 'bg-signal-task')).toBeUndefined();
  });

  it('preserves deferred completions across synthesized background task updates until queue empties', async () => {
    const { AgentIslandService } = await import('../service.js');
    let deferCompletion = true;
    const publish = vi.fn((state: AgentIslandDisplayState, frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[]) => {
      void frameOrFrames;
      return state.visible;
    });
    const playSound = vi.fn<(sound: AgentIslandSoundChoice) => boolean>(() => true);
    const onSessionActivityChange = vi.fn();
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, publish, playSound },
      onSessionActivityChange,
    });
    service.setCompletionDeferResolver(() => deferCompletion);
    syncEnabledForTest(service, publish);
    service.setSoundSettings({
      volume: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.volume,
      enabled: true,
      sounds: {
        ...DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds,
        complete: customSound('complete.wav'),
      },
    });

    const meta = { sessionId: 'deferred-task-update', agentKind: 'claude-code' as const };
    service.handleUserPrompt(meta, 'finish remote turn with background shell');
    service.handleAgentEvent(meta, doneEvent());
    playSound.mockClear();

    service.handleAgentEvent(meta, {
      type: 'agent_task_update',
      source: 'claude-code',
      turnScope: 'background',
      data: {
        taskId: 'bash-1',
        taskType: 'local_bash',
        status: 'failed',
        provider: 'claude-code',
        summary: 'Remote run ended (access-revoked)',
      },
    });
    service.handleAgentEvent(meta, {
      type: 'agent_task_update',
      source: 'claude-code',
      data: {
        taskId: 'bash-2',
        taskType: 'local_bash',
        status: 'failed',
        provider: 'claude-code',
        summary: 'Remote run ended (access-revoked)',
      },
    });

    expect(service.reconcileSessionIdle(meta.sessionId)).toBe(false);
    expect(playSound).not.toHaveBeenCalled();

    deferCompletion = false;
    service.notifyQueueEmptied(meta.sessionId);
    expect(playSound).toHaveBeenCalledWith(customSound('complete.wav'), 0.58);
    expect(onSessionActivityChange.mock.calls.at(-1)?.[0]).toEqual([
      expect.objectContaining({ sessionId: meta.sessionId, phase: 'completed', attention: true }),
    ]);
  });

  it('retains earlier unread completed and error results when reconciling a stale follow-up running row', async () => {
    const { AgentIslandService } = await import('../service.js');
    const service = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });

    const completedMeta = { sessionId: 'unread-completed-followup', agentKind: 'claude-code' as const };
    service.handleUserPrompt(completedMeta, 'initial turn');
    service.handleAgentEvent(completedMeta, textEvent('First result ready.', true));
    service.handleAgentEvent(completedMeta, doneEvent());
    expect(service.getLocalTaskActivitySnapshots()).toContainEqual(
      expect.objectContaining({ sessionId: completedMeta.sessionId, phase: 'completed', attention: true }),
    );

    service.handleAgentEvent(completedMeta, {
      type: 'status',
      source: 'claude-code',
      turnOrigin: { kind: 'scheduler', runId: 'sched-1' },
      data: { isRunning: true, status: 'Scheduled follow-up' },
    });
    expect(service.getLocalTaskActivitySnapshots()).toContainEqual(
      expect.objectContaining({ sessionId: completedMeta.sessionId, phase: 'running' }),
    );

    expect(service.reconcileSessionIdle(completedMeta.sessionId)).toBe(true);
    expect(service.getLocalTaskActivitySnapshots()).toContainEqual(
      expect.objectContaining({ sessionId: completedMeta.sessionId, phase: 'completed', attention: true }),
    );

    const errorMeta = { sessionId: 'unread-error-followup', agentKind: 'claude-code' as const };
    service.handleUserPrompt(errorMeta, 'initial failing turn');
    service.handleAgentEvent(errorMeta, {
      type: 'error',
      source: 'claude-code',
      data: { message: 'earlier error', isTerminal: true },
    } as AgentEvent);
    service.handleAgentEvent(errorMeta, {
      type: 'status',
      source: 'claude-code',
      turnOrigin: { kind: 'scheduler', runId: 'sched-2' },
      data: { isRunning: true, status: 'Scheduled retry' },
    });

    expect(service.reconcileSessionIdle(errorMeta.sessionId)).toBe(true);
    expect(service.getLocalTaskActivitySnapshots()).toContainEqual(
      expect.objectContaining({ sessionId: errorMeta.sessionId, phase: 'error', attention: true }),
    );
  });
});

describe('same-account issue confirmation', () => {
  async function setup(isCurrentOwner = () => true) {
    const { AgentIslandService } = await import('../service.js');
    const { IssueConfirmBridge } = await import('../../github-issue/issueConfirmBridge.js');
    const service = new AgentIslandService({ getMainWindow: () => null });
    const send = vi.fn();
    const muted = vi.fn(() => false);
    const bridge = new IssueConfirmBridge({
      broadcast: vi.fn(), timeoutMs: 100,
      activity: {
        service: () => service, muted, send,
        generation: () => 7, detail: () => 'Needs reply', title: () => 'Task',
      },
    });
    const sessionId = 'ordinary';
    const draft = { title: 'private title', body: 'private body', type: 'bug' as const };
    const request = () => {
      const result = bridge.request(sessionId, draft, {
        appVersion: '1', platform: 'darwin', arch: 'arm64', osVersion: '1',
        harness: 'Claude Code', modelId: 'private', region: 'cn',
      }, { platform: { kind: 'platform', login: 'private' } }, undefined, isCurrentOwner);
      return { result, id: bridge.pendingSnapshots(sessionId).at(-1)!.request.requestId };
    };
    return { service, sessionId, send, muted, bridge, draft, request };
  }

  it.each(['queued follow-up preview', 'image-only dispatch after stop'] as const)(
    'shows one card and submits once for a live turn with %s',
    async (scenario) => {
      const { submitGithubIssueWithConfirm } = await import('../../github-issue/githubIssueSubmitService.js');
      const { service, sessionId, send, bridge, draft } = await setup();
      const meta = { sessionId, agentKind: 'claude-code' as const };
      service.handleUserPrompt(meta, 'first turn');
      if (scenario === 'image-only dispatch after stop') {
        service.handleSessionStopped(sessionId);
        bridge.cleanupForSession(sessionId, 'session_aborted');
        service.handleUserPromptDispatching(sessionId);
      }
      const interaction = bridge.captureInteraction(sessionId);
      const postIssue = vi.fn(async () => ({ githubIssue: { number: 1, url: 'https://example.org/1' } }));
      const result = await submitGithubIssueWithConfirm({
        getAppVersion: () => '1',
        getOsInfo: () => ({ platform: 'darwin', arch: 'arm64', osVersion: '1' }),
        getTurnModelId: async () => 'private',
        getRegion: () => 'cn',
        getFallbackLocale: () => 'en',
        getSubmitterName: () => 'Tester',
        resolveSubmissionChoices: async () => {
          if (scenario === 'queued follow-up preview') service.handleUserPrompt(meta, 'follow-up');
          return { platform: { kind: 'platform', login: 'private' } };
        },
        confirm: async (id, prepared, env, choices, name) => {
          const decision = bridge.request(id, prepared, env, choices, name, () => true, interaction);
          await Promise.resolve();
          const cards = bridge.pendingSnapshots(id);
          expect(cards).toHaveLength(1);
          const { requestId } = cards[0].request;
          expect(service.getNotificationRequestIds(id)).toEqual([requestId]);
          expect(send).toHaveBeenCalledTimes(1);
          bridge.resolve(requestId, { confirmed: true, ...prepared, publicName: name });
          return decision;
        },
        postIssue,
      }, { ...meta, ...draft, workingDir: '/repo' });
      expect(result.ok).toBe(true);
      expect(postIssue).toHaveBeenCalledTimes(1);
      expect(bridge.pendingSnapshots(sessionId)).toEqual([]);
    },
  );

  it.each(['stop before cleanup', 'cleanup alone', 'stop and cleanup'] as const)(
    'rejects a late issue confirmation after %s',
    async (boundary) => {
      const { service, sessionId, send, bridge, draft } = await setup();
      const meta = { sessionId, agentKind: 'claude-code' as const };
      service.handleUserPrompt(meta, 'first turn');
      const interaction = bridge.captureInteraction(sessionId);
      if (boundary !== 'cleanup alone') service.handleSessionStopped(sessionId);
      if (boundary !== 'stop before cleanup') bridge.cleanupForSession(sessionId, 'session_aborted');
      if (boundary !== 'cleanup alone') {
        service.handleUserPrompt(meta, 'replacement turn');
        service.handleUserPromptDispatching(sessionId);
      }

      const result = bridge.request(sessionId, draft, {
        appVersion: '1', platform: 'darwin', arch: 'arm64', osVersion: '1',
        harness: 'Claude Code', modelId: 'private', region: 'cn',
      }, { platform: { kind: 'platform', login: 'private' } }, undefined, () => true, interaction);
      await Promise.resolve();
      expect(service.getNotificationRequestIds(sessionId)).toEqual([]);
      expect(send).not.toHaveBeenCalled();
      expect(bridge.pendingSnapshots(sessionId)).toEqual([]);
      expect(await result).toEqual({ confirmed: false, reason: 'session_aborted' });
    },
  );

  it('skips a queued phone alert when stop precedes bridge cleanup', async () => {
    const { service, sessionId, send, bridge, request } = await setup();
    const pending = request();
    service.handleSessionStopped(sessionId);
    await Promise.resolve();
    bridge.cleanupForSession(sessionId, 'session_aborted');
    expect(await pending.result).toEqual({ confirmed: false, reason: 'session_aborted' });
    expect(send).not.toHaveBeenCalled();
  });

  it('clears expired local activity without retiring notifications under a different owner', async () => {
    let owned = true;
    const { service, sessionId, send, request } = await setup(() => owned);
    vi.useFakeTimers();
    try {
      const pending = request();
      await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(1);
      expect(service.getNotificationRequestIds(sessionId)).toEqual([pending.id]);
      owned = false;
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending.result).toEqual({ confirmed: false, reason: 'timeout' });
      expect(service.getNotificationRequestIds(sessionId)).toEqual([]);
      expect(service.getSessionActivitySnapshot(sessionId)?.phase).not.toBe('needs-interaction');
      expect(retireAnsweredMobileNotifications).not.toHaveBeenCalledWith(sessionId, pending.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks each request independently and sends only generic text', async () => {
    const { service, sessionId, send, bridge, draft, request } = await setup();
    const first = request();
    const second = request();
    await Promise.resolve();
    expect(service.getSessionActivitySnapshot(sessionId)).toMatchObject({
      phase: 'needs-interaction', interactionKind: 'issue_confirm',
    });
    expect(send.mock.calls).toEqual([first, second].map(({ id }) => [{
      sessionId, eventId: id, requestId: id, title: 'Task', kind: 'needs-reply',
      fallbackBody: 'Needs reply', generation: 7,
    }]));
    bridge.resolve(first.id, { confirmed: true, ...draft, publicName: 'Tester' });
    expect(await first.result).toMatchObject({ confirmed: true });
    expect(retireAnsweredMobileNotifications).toHaveBeenCalledWith(sessionId, first.id);
    expect(service.getNotificationRequestIds(sessionId)).toEqual([second.id]);
    expect(service.getSessionActivitySnapshot(sessionId)?.phase).toBe('needs-interaction');
    bridge.resolve(second.id, { confirmed: false });
    expect(retireAnsweredMobileNotifications).toHaveBeenCalledWith(sessionId, second.id);
    expect(service.getSessionActivitySnapshot(sessionId)?.phase).not.toBe('needs-interaction');
  });

  it('skips a delayed alert after confirmation and clears a muted request on timeout', async () => {
    const { service, sessionId, send, muted, bridge, draft, request } = await setup();
    vi.useFakeTimers();
    try {
      const first = request();
      bridge.resolve(first.id, { confirmed: true, ...draft, publicName: 'Tester' });
      await first.result;
      expect(send).not.toHaveBeenCalled();
      muted.mockReturnValue(true);
      const second = request();
      await Promise.resolve();
      expect(service.getNotificationRequestIds(sessionId)).toEqual([second.id]);
      await vi.advanceTimersByTimeAsync(100);
      expect(await second.result).toEqual({ confirmed: false, reason: 'timeout' });
      expect(service.getNotificationRequestIds(sessionId)).toEqual([]);
      expect(retireAnsweredMobileNotifications).toHaveBeenCalledWith(sessionId, second.id);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
