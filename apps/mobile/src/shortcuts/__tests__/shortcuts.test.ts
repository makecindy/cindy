import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceView } from '@cindy/device-link';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import type { ChatActor } from '@/chat/chatServerClient';
import type { RemoteSerializedAttachment, RemoteSession } from '@/session/types';
import type { UsageWidgetStore } from '@/widgets/usageWidgetSync';
import {
  buildShortcutCatalogSnapshot,
  selectTopPriorityTask,
  shortcutCatalogSignature,
} from '../shortcutCatalog';
import {
  armShortcutAutoVoice,
  consumeShortcutAutoVoice,
  parseNativeForegroundAction,
  parseShortcutDeepLink,
  peekShortcutAutoVoice,
  resetShortcutIntentStateForTests,
} from '../shortcutIntent';
import {
  executeShortcutBackgroundRequest,
  executeShortcutForegroundAction,
  type ShortcutBackgroundDeps,
  type ShortcutForegroundDeps,
  type ShortcutMakerClient,
} from '../shortcutExecution';

function makeDevice(overrides: Partial<DeviceView> & { deviceId: string }): DeviceView {
  return {
    name: overrides.deviceId,
    platform: 'darwin',
    online: true,
    isSelf: false,
    remoteControlEnabled: true,
    ...overrides,
  } as DeviceView;
}

function makeActor(overrides: Partial<ChatActor> & { id: string; externalId: string }): ChatActor {
  return {
    kind: 'bot',
    name: 'Cindy',
    homeDeviceId: 'mac-1',
    ...overrides,
  } as ChatActor;
}

function makeSession(overrides: Partial<RemoteSession> & { id: string }): RemoteSession {
  return {
    userId: '',
    title: `Task ${overrides.id}`,
    workingDir: '/tmp',
    workspaceKind: 'dialogue',
    model: 'claude-sonnet-4-6',
    effort: '',
    permissionMode: 'auto',
    fastMode: false,
    agentKind: 'cc',
    status: 'active',
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    userSendAt: null,
    deviceLinkDeviceId: 'mac-1',
    ...overrides,
  };
}

function makeActivity(
  sessionId: string,
  phase: RemoteSessionLiveActivity['phase'],
  attention: boolean,
): RemoteSessionLiveActivity {
  return { sessionId, phase, attention, compactDetail: '' };
}

function makeMaker(overrides: Partial<ShortcutMakerClient> = {}): ShortcutMakerClient {
  return {
    createSession: vi.fn(async (opts) => ({ sessionId: opts.id ?? 'sess-new', workDir: '/tmp/dialogue' })),
    getSession: vi.fn(async (id) => makeSession({ id })),
    getNewMakerDefaults: vi.fn(async () => ({ model: 'claude-sonnet-4-6', effort: 'high' })),
    listAvailableAgents: vi.fn(async () => ['claude-code', 'codex'] as ('claude-code' | 'codex' | 'pi')[]),
    listProviders: vi.fn(async () => ({ providers: [], modelVisibilityOverrides: {} })),
    input: {
      enqueue: vi.fn(async () => undefined as never),
    },
    ...overrides,
  };
}

beforeEach(() => {
  resetShortcutIntentStateForTests();
});

afterEach(() => {
  resetShortcutIntentStateForTests();
  vi.useRealTimers();
});

describe('iOS Shortcuts & Action Button', () => {
  describe('shortcutIntent parsing & auto-voice lifecycle', () => {
    it.each([
      [
        'cindycn://shortcut/voice-new-task?deviceId=mac-1&deviceName=Mac%20Studio&initialText=Check%20PR%20%2342%20%26%20tests&nonce=n-1',
        { id: 'url:voice-new-task:n-1', kind: 'voice_new_task', deviceId: 'mac-1', deviceName: 'Mac Studio', initialText: 'Check PR #42 & tests' },
      ],
      [
        'cindycn://shortcut/voice-call?companionId=actor-1&botId=bot-cindy&nonce=n2',
        { id: 'url:voice-call:n2', kind: 'voice_call', companionId: 'actor-1', botId: 'bot-cindy' },
      ],
      [
        'cindydev://shortcut/new-task?device=win-2&text=Deploy&nonce=n3',
        { id: 'url:new-task:n3', kind: 'new_task', deviceId: 'win-2', initialText: 'Deploy' },
      ],
      [
        'cindy://shortcut/open?destination=remote-desktop&deviceId=mac-1&nonce=n4',
        { id: 'url:open:n4', kind: 'open_destination', destination: 'remote-desktop', deviceId: 'mac-1' },
      ],
      [
        'cindy://shortcut/open?destination=invalid-dest&nonce=n5',
        { id: 'url:open:n5', kind: 'open_destination', destination: 'pending-tasks' },
      ],
    ])('parses %s into canonical foreground action', (url, expected) => {
      expect(parseShortcutDeepLink(url)).toMatchObject(expected);
    });

    it('rejects unsupported schemes, unknown actions, and malformed native payloads', () => {
      expect(parseShortcutDeepLink('https://evil.example/shortcut/voice-new-task')).toBeNull();
      expect(parseShortcutDeepLink('cindy://shortcut/unknown-action')).toBeNull();
      expect(parseNativeForegroundAction({ kind: 'open_session', sessionId: 's1' })).toBeNull();
      expect(parseNativeForegroundAction({ kind: 'bogus' })).toBeNull();
    });

    it('arms one-shot auto-voice token and expires it deterministically', () => {
      const armed = armShortcutAutoVoice({ id: 'v1', deviceId: 'mac-1', now: 1_000 });
      expect(peekShortcutAutoVoice(5_000)).toEqual(armed);
      expect(consumeShortcutAutoVoice(5_000)).toEqual(armed);
      expect(peekShortcutAutoVoice(5_001)).toBeNull();

      armShortcutAutoVoice({ id: 'v2', now: 10_000 });
      expect(peekShortcutAutoVoice(30_000)).toBeNull();
    });
  });

  describe('shortcutCatalog snapshot & task priority', () => {
    it('ranks waiting > unread > running, excludes archived/seeded/local-pending, and keeps signature timestamp-invariant', () => {
      const sessions: RemoteSession[] = [
        makeSession({ id: 's-running', title: 'Build app', updatedAt: '2026-12-04T02:00:00.000Z' }),
        makeSession({ id: 's-unread', title: 'Audit logs', updatedAt: '2026-12-04T01:00:00.000Z' }),
        makeSession({ id: 's-waiting', title: 'Approve deploy', updatedAt: '2026-12-04T00:30:00.000Z' }),
        makeSession({ id: 's-archived', title: 'Old', status: 'archived' }),
        makeSession({ id: 's-seeded', title: 'Seeded', cacheSeeded: true }),
      ];
      const activities: Record<string, RemoteSessionLiveActivity> = {
        's-running': makeActivity('s-running', 'running', false),
        's-unread': makeActivity('s-unread', 'completed', true),
        's-waiting': makeActivity('s-waiting', 'needs-interaction', true),
        's-archived': makeActivity('s-archived', 'needs-interaction', true),
        's-seeded': makeActivity('s-seeded', 'running', false),
      };

      const top = selectTopPriorityTask(
        sessions,
        (s) => activities[s.id] ?? null,
        (deviceId, id) => `cindy://sessions/${id}?deviceId=${deviceId}`,
        new Map([['mac-1', 'Mac Studio']]),
      );
      expect(top).toEqual({
        waitingCount: 1,
        unreadCount: 1,
        runningCount: 1,
        topTask: {
          sessionId: 's-waiting',
          deviceId: 'mac-1',
          title: 'Approve deploy',
          deviceName: 'Mac Studio',
          kind: 'waiting',
          deepLink: 'cindy://sessions/s-waiting?deviceId=mac-1',
        },
      });

      const devices = [
        makeDevice({ deviceId: 'self-ios', platform: 'ios', isSelf: true }),
        makeDevice({ deviceId: 'win-1', name: 'Work PC', platform: 'win32', online: true }),
        makeDevice({ deviceId: 'mac-1', name: 'Mac Studio', platform: 'darwin', online: true }),
        makeDevice({ deviceId: 'mac-off', name: 'Old Mac', platform: 'darwin', online: false }),
      ];
      const actors = [
        makeActor({ id: 'a-other', externalId: 'bot-helper', name: 'Helper', homeDeviceId: 'win-1' }),
        makeActor({ id: 'a-cindy', externalId: 'bot-cindy', name: 'Cindy', homeDeviceId: 'mac-1' }),
      ];
      const snap1 = buildShortcutCatalogSnapshot({
        accountId: 'user-1',
        devices,
        actors,
        cindyPresetIds: ['bot-cindy'],
        preferredDeviceId: 'win-1',
        sessions,
        getActivity: (s) => activities[s.id] ?? null,
        buildSessionLink: (deviceId, id) => `cindy://sessions/${id}?deviceId=${deviceId}`,
        now: 1_000,
      });
      const snap2 = buildShortcutCatalogSnapshot({
        accountId: 'user-1',
        devices,
        actors,
        cindyPresetIds: ['bot-cindy'],
        preferredDeviceId: 'win-1',
        sessions,
        getActivity: (s) => activities[s.id] ?? null,
        buildSessionLink: (deviceId, id) => `cindy://sessions/${id}?deviceId=${deviceId}`,
        now: 9_999,
      });

      expect(snap1.computers.map((c) => c.id)).toEqual(['win-1', 'mac-1', 'mac-off']);
      expect(snap1.defaultDeviceId).toBe('win-1');
      expect(snap1.companions[0]).toMatchObject({ id: 'a-cindy', isDefault: true, hostName: 'Mac Studio' });
      expect(shortcutCatalogSignature(snap1)).toBe(shortcutCatalogSignature(snap2));
    });
  });

  describe('executeShortcutBackgroundRequest', () => {
    function makeDeps(overrides: Partial<ShortcutBackgroundDeps> = {}): ShortcutBackgroundDeps {
      const maker = makeMaker();
      return {
        isAuthenticated: () => true,
        readDeviceList: async () => [
          makeDevice({ deviceId: 'mac-1', name: 'Mac Studio', platform: 'darwin', online: true }),
          makeDevice({ deviceId: 'mac-off', name: 'MacBook Air', platform: 'darwin', online: false }),
        ],
        openLink: vi.fn(async () => undefined),
        makerFor: vi.fn(() => maker),
        invokeBotGet: vi.fn(async () => ({ status: 'active', canonicalSessionId: 'sess-cindy' })),
        listActors: async () => [
          makeActor({ id: 'a-cindy', externalId: 'bot-cindy', name: 'Cindy', homeDeviceId: 'mac-1' }),
        ],
        cindyPresetIds: async () => ['bot-cindy'],
        getPreferredDeviceId: () => 'mac-1',
        uploadAttachment: vi.fn(async (file): Promise<RemoteSerializedAttachment> => ({
          id: `up-${file.name}`,
          name: file.name,
          path: `oss://${file.name}`,
          ext: '.png',
          size: file.size,
          category: 'image',
          mimeType: file.mimeType,
          url: `oss://${file.name}`,
          originalName: file.name,
        })),
        cleanupAttachments: vi.fn(),
        buildSessionLink: (deviceId, sessionId) => `cindy://sessions/${sessionId}?deviceId=${deviceId}`,
        readHomeSessions: () => [],
        getSessionActivity: () => null,
        readUsageWidgetStore: () => null,
        createSessionId: () => '123e4567-e89b-42d3-a456-426614174000',
        now: () => 1_700_000_000_000,
        sleep: async () => undefined,
        ...overrides,
      };
    }

    it.each(['send_task', 'message_companion'] as const)(
      'does not write %s when the native request is cancelled during connection setup',
      async (kind) => {
        const maker = makeMaker();
        let nativePending = true;
        const cleanupAttachments = vi.fn();
        const deps = makeDeps({
          makerFor: () => maker,
          openLink: async () => { nativePending = false; },
          cleanupAttachments,
        });
        const result = await executeShortcutBackgroundRequest(
          { id: 'req-cancelled', kind, prompt: 'task', message: 'message' },
          deps,
          { untilMs: 1_700_000_020_000, isRequestPending: () => nativePending },
        );

        expect(result.ok).toBe(false);
        expect(maker.createSession).not.toHaveBeenCalled();
        expect(maker.input.enqueue).not.toHaveBeenCalled();
        expect(cleanupAttachments).toHaveBeenCalledExactlyOnceWith('req-cancelled');
      },
    );

    it('does not enqueue the first message if the task was already created when cancellation arrived', async () => {
      const maker = makeMaker();
      let nativePending = true;
      vi.mocked(maker.createSession).mockImplementationOnce(async () => {
        nativePending = false;
        return { sessionId: 'created-before-cancel' };
      });
      const result = await executeShortcutBackgroundRequest(
        { id: 'req-cancelled-after-create', kind: 'send_task', prompt: 'task' },
        makeDeps({ makerFor: () => maker }),
        { untilMs: 1_700_000_020_000, isRequestPending: () => nativePending },
      );

      expect(result.ok).toBe(false);
      expect(maker.createSession).toHaveBeenCalledTimes(1);
      expect(maker.input.enqueue).not.toHaveBeenCalled();
    });

    it('creates a task with attachments, enqueues idempotent shortcut message, and cleans staged files', async () => {
      const maker = makeMaker();
      const cleanupAttachments = vi.fn();
      const sessionId = 'a348284d-f366-4bc3-8c92-b0919f87c18d';
      const deps = makeDeps({ makerFor: () => maker, cleanupAttachments, createSessionId: () => sessionId });

      const result = await executeShortcutBackgroundRequest(
        {
          id: 'req-1',
          kind: 'send_task',
          prompt: 'Summarize this screenshot',
          attachments: [
            { uri: 'file:///tmp/shot.png', name: 'shot.png', mimeType: 'image/png', size: 1200, kind: 'image' },
          ],
        },
        deps,
        { untilMs: 1_700_000_020_000 },
      );

      expect(result).toMatchObject({
        ok: true,
        sessionId,
        deviceId: 'mac-1',
        deviceName: 'Mac Studio',
      });
      expect(result.deepLink).toContain('cindy://sessions/');
      expect(maker.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          id: sessionId,
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          workspaceKind: 'dialogue',
        }),
      );
      expect(maker.input.enqueue).toHaveBeenCalledWith(
        result.sessionId,
        expect.objectContaining({
          clientId: 'shortcut:req-1',
          text: 'Summarize this screenshot',
          files: [expect.objectContaining({ name: 'shot.png', category: 'image' })],
        }),
        { sendAtMs: 1_700_000_000_000 },
      );
      expect(cleanupAttachments).toHaveBeenCalledWith('req-1');
    });

    it.each([
      ['the fixed default', async () => 'bypassPermissions' as const, 'bypassPermissions'],
      ['auto without a fixed default', async () => null, 'auto'],
      ['auto when the setting cannot be read', async () => { throw new Error('storage'); }, 'auto'],
    ])('starts a shortcut task with %s', async (_label, readDefaultPermission, permissionMode) => {
      const maker = makeMaker();
      await executeShortcutBackgroundRequest(
        { id: 'req-permission', kind: 'send_task', prompt: 'task' },
        makeDeps({ makerFor: () => maker, readDefaultPermission }),
        { untilMs: 1_700_000_020_000 },
      );
      expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode }));
    });

    it('cleans up attachments and fails closed on signed-out, empty, offline, and timeout errors', async () => {
      const cleanup = vi.fn();
      expect(
        await executeShortcutBackgroundRequest(
          { id: 'r-auth', kind: 'send_task', prompt: 'hi' },
          makeDeps({ isAuthenticated: () => false, cleanupAttachments: cleanup }),
          { untilMs: 1_700_000_020_000 },
        ),
      ).toEqual({ ok: false, errorCode: 'not_signed_in' });
      expect(cleanup).toHaveBeenCalledWith('r-auth');

      expect(
        await executeShortcutBackgroundRequest(
          { id: 'r-empty', kind: 'send_task', prompt: '   ', attachments: [] },
          makeDeps({ cleanupAttachments: cleanup }),
          { untilMs: 1_700_000_020_000 },
        ),
      ).toEqual({ ok: false, errorCode: 'empty_input' });

      expect(
        await executeShortcutBackgroundRequest(
          { id: 'r-off', kind: 'send_task', prompt: 'run tests', deviceId: 'mac-off' },
          makeDeps({ cleanupAttachments: cleanup }),
          { untilMs: 1_700_000_020_000 },
        ),
      ).toEqual({ ok: false, errorCode: 'computer_offline', deviceName: 'MacBook Air' });

      expect(
        await executeShortcutBackgroundRequest(
          { id: 'r-none', kind: 'send_task', prompt: 'run tests' },
          makeDeps({
            readDeviceList: async () => [makeDevice({ deviceId: 'mac-off', online: false })],
            cleanupAttachments: cleanup,
          }),
          { untilMs: 1_700_000_020_000 },
        ),
      ).toEqual({ ok: false, errorCode: 'no_online_computer' });

      expect(
        await executeShortcutBackgroundRequest(
          { id: 'r-timeout', kind: 'send_task', prompt: 'run tests' },
          makeDeps({ cleanupAttachments: cleanup }),
          { untilMs: 1_699_999_999_000 },
        ),
      ).toEqual({ ok: false, errorCode: 'timed_out' });
      expect(cleanup).toHaveBeenCalledWith('r-timeout');
    });

    it('messages default Buddy canonical session and returns conversation deep link', async () => {
      const maker = makeMaker();
      const cleanupAttachments = vi.fn();
      const cindy = makeActor({ id: 'a-cindy', externalId: 'bot-cindy', name: 'Cindy', homeDeviceId: 'mac-1' });
      const actors = [makeActor({ id: 'other', externalId: 'bot-other', homeDeviceId: 'mac-1' }), cindy];
      const cindyPresetIds = vi.fn(async () => [cindy.externalId]);
      const result = await executeShortcutBackgroundRequest(
        { id: 'msg-1', kind: 'message_companion', message: 'Check my inbox' },
        makeDeps({ makerFor: () => maker, cleanupAttachments, listActors: async () => actors, cindyPresetIds }),
        { untilMs: 1_700_000_020_000 },
      );

      expect(result).toEqual({
        ok: true,
        sessionId: 'sess-cindy',
        deviceId: 'mac-1',
        deviceName: 'Mac Studio',
        companionName: 'Cindy',
        deepLink: 'cindy://sessions/sess-cindy?deviceId=mac-1',
      });
      expect(maker.input.enqueue).toHaveBeenCalledWith(
        'sess-cindy',
        expect.objectContaining({ clientId: 'shortcut:msg-1', text: 'Check my inbox' }),
        { sendAtMs: 1_700_000_000_000 },
      );
      expect(cleanupAttachments).toHaveBeenCalledWith('msg-1');
      expect(cindyPresetIds).toHaveBeenCalledWith(actors);
    });

    it.each([
      { companionId: 'deleted', botId: 'bot-cindy' },
      { botId: 'deleted' },
      {},
    ])('never sends to a different Buddy when there is no verified target (%j)', async (target) => {
      const deps = makeDeps({ cindyPresetIds: async () => [] });
      const result = await executeShortcutBackgroundRequest(
        { id: 'msg-missing', kind: 'message_companion', message: 'For my Buddy only', ...target },
        deps,
        { untilMs: 1_700_000_020_000 },
      );
      expect(result).toEqual({ ok: false, errorCode: 'companion_unavailable' });
      expect(deps.openLink).not.toHaveBeenCalled();
      expect(deps.makerFor).not.toHaveBeenCalled();
    });

    it.each(['get_task_status', 'get_quota_summary'] as const)(
      'rejects %s when its owner changes during live refresh',
      async (kind) => {
        let current = true;
        const widgetStore: UsageWidgetStore = {
          version: 2,
          accountId: 'user-1',
          autoDeviceId: 'mac-1',
          computers: [{ id: 'mac-1', name: 'Mac Studio' }],
          states: {
            'mac-1': {
              kind: 'snapshot',
              receivedAtMs: 1_700_000_000_000,
              deviceName: 'Mac Studio',
              snapshot: {
                version: 1,
                generatedAtMs: 1_700_000_000_000,
                updatedAtMs: 1_700_000_000_000,
                locale: 'en',
                moneySymbol: '$',
                sources: [],
                usage: { scope: 'all', days: [], daily: [] },
                strings: {},
              },
            },
          },
        };
        const readUsageWidgetStore = vi.fn(() => widgetStore);
        const deps = makeDeps({
          isAuthenticated: () => current,
          fetchTaskActivityCounts: async () => {
            current = false;
            return { waitingCount: 1, unreadCount: 0, runningCount: 0 };
          },
          refreshUsageWidgets: async () => {
            current = false;
            return true;
          },
          readUsageWidgetStore,
        });
        expect(
          await executeShortcutBackgroundRequest(
            { id: 'query-owner', kind, refreshLive: true },
            deps,
            { untilMs: 1_700_000_020_000 },
          ),
        ).toEqual({ ok: false, errorCode: 'not_signed_in' });
        expect(readUsageWidgetStore).not.toHaveBeenCalled();
      },
    );

    it.each(['get_task_status', 'get_quota_summary'] as const)(
      'rejects %s when the deadline expires during live refresh',
      async (kind) => {
        let currentMs = 1_700_000_000_000;
        const widgetStore: UsageWidgetStore = {
          version: 2,
          accountId: 'user-1',
          autoDeviceId: 'mac-1',
          computers: [{ id: 'mac-1', name: 'Mac Studio' }],
          states: {
            'mac-1': {
              kind: 'snapshot',
              receivedAtMs: 1_700_000_000_000,
              deviceName: 'Mac Studio',
              snapshot: {
                version: 1,
                generatedAtMs: 1_700_000_000_000,
                updatedAtMs: 1_700_000_000_000,
                locale: 'en',
                moneySymbol: '$',
                sources: [],
                usage: { scope: 'all', days: [], daily: [] },
                strings: {},
              },
            },
          },
        };
        const readUsageWidgetStore = vi.fn(() => widgetStore);
        const deps = makeDeps({
          now: () => currentMs,
          fetchTaskActivityCounts: async () => {
            currentMs = 1_700_000_025_000;
            return { waitingCount: 1, unreadCount: 0, runningCount: 0 };
          },
          refreshUsageWidgets: async () => {
            currentMs = 1_700_000_025_000;
            return true;
          },
          readUsageWidgetStore,
        });
        expect(
          await executeShortcutBackgroundRequest(
            { id: 'query-timeout', kind, refreshLive: true },
            deps,
            { untilMs: 1_700_000_020_000 },
          ),
        ).toEqual({ ok: false, errorCode: 'timed_out' });
        expect(readUsageWidgetStore).not.toHaveBeenCalled();
      },
    );

    it('combines live server task counts with local top task and formats quota summary', async () => {
      const topSession = makeSession({ id: 's-top', title: 'Fix CI', deviceLinkDeviceId: 'mac-1' });
      const statusResult = await executeShortcutBackgroundRequest(
        { id: 'st-1', kind: 'get_task_status', refreshLive: true },
        makeDeps({
          fetchTaskActivityCounts: async () => ({ waitingCount: 2, unreadCount: 1, runningCount: 3 }),
          readHomeSessions: () => [topSession],
          getSessionActivity: (s) => makeActivity(s.id, 'needs-interaction', true),
        }),
        { untilMs: 1_700_000_020_000 },
      );
      expect(statusResult).toEqual({
        ok: true,
        waitingCount: 2,
        unreadCount: 1,
        runningCount: 3,
        topTaskTitle: 'Fix CI',
        topTaskDeviceName: 'Mac Studio',
        topTaskLink: 'cindy://sessions/s-top?deviceId=mac-1',
      });

      const store: UsageWidgetStore = {
        version: 2,
        accountId: 'user-1',
        autoDeviceId: 'mac-1',
        computers: [{ id: 'mac-1', name: 'Mac Studio' }],
        states: {
          'mac-1': {
            kind: 'snapshot',
            receivedAtMs: 1_700_000_000_000,
            deviceName: 'Mac Studio',
            snapshot: {
              version: 1,
              generatedAtMs: 1_700_000_000_000,
              updatedAtMs: 1_700_000_000_000,
              locale: 'en',
              moneySymbol: '$',
              sources: [
                {
                  id: 'claude',
                  kind: 'subscription',
                  name: 'Claude',
                  logo: 'claude',
                  monogram: 'C',
                  value: '62',
                  unit: '%',
                  label: null,
                  level: 'normal',
                  fill: 0.62,
                  reserve: false,
                  emphasized: false,
                  when: '',
                  resetsAtMs: null,
                },
                {
                  id: 'codex',
                  kind: 'subscription',
                  name: 'Codex',
                  logo: 'codex',
                  monogram: 'C',
                  value: '18',
                  unit: '%',
                  label: null,
                  level: 'warn',
                  fill: 0.18,
                  reserve: false,
                  emphasized: false,
                  when: '',
                  resetsAtMs: null,
                },
              ],
              usage: {
                scope: 'all',
                days: ['2026-12-03', '2026-12-04'],
                daily: [
                  { money: [1, 0, 0], paid: 0, tokens: [500_000, 0, 0] },
                  { money: [2, 0, 0], paid: 0, tokens: [2_400_000, 0, 0] },
                ],
              },
              strings: {},
            },
          },
        },
      };
      const refreshUsageWidgets = vi.fn(async () => true);
      const now = () => new Date(2026, 11, 4, 12).getTime();
      const quotaResult = await executeShortcutBackgroundRequest(
        { id: 'q-1', kind: 'get_quota_summary', refreshLive: true },
        makeDeps({ refreshUsageWidgets, readUsageWidgetStore: () => store, now }),
        { untilMs: now() + 20_000 },
      );
      expect(refreshUsageWidgets).toHaveBeenCalledTimes(1);
      expect(quotaResult).toEqual({
        ok: true,
        computerName: 'Mac Studio',
        lowestRemainingPercent: 18,
        todayTokens: '2.4M',
        summary: 'Mac Studio: Claude 62%, Codex 18% · 2.4M tokens',
      });
      const dailyTokens = store.states['mac-1'];
      if (dailyTokens?.kind !== 'snapshot') throw new Error('Missing usage snapshot');
      const todayUsage = dailyTokens.snapshot.usage?.daily[1];
      if (!todayUsage) throw new Error('Missing synthetic daily usage');
      const tokenCases: Array<[typeof todayUsage.tokens, string]> = [
        [[0, 0, 0], '0'],
        [[999, 0, 0], '999'],
        [[999.4, 0, 0], '999'],
        [[999.5, 0, 0], '1000'],
        [[999_949.9, 0, 0], '999.9K'],
        [[1000, 0, 0], '1.0K'],
        [[999_949, 0, 0], '999.9K'],
        [[500_000, 499_950, 0], '1.0M'],
        [[2_400_000, 0, 0], '2.4M'],
        [[999_949_999, 0, 0], '999.9M'],
        [[500_000_000, 499_950_000, 0], '1.0B'],
        [[1_000_000_000_000, 0, 0], '1000.0B'],
      ];
      for (const [counts, expectedTodayTokens] of tokenCases) {
        todayUsage.tokens = counts;
        const formatted = await executeShortcutBackgroundRequest(
          { id: `q-token-${counts.join('-')}`, kind: 'get_quota_summary' },
          makeDeps({ readUsageWidgetStore: () => store, now }),
          { untilMs: now() + 20_000 },
        );
        expect(formatted).toMatchObject({
          ok: true,
          todayTokens: expectedTodayTokens,
          summary: `Mac Studio: Claude 62%, Codex 18% · ${expectedTodayTokens} tokens`,
        });
      }
      todayUsage.tokens = [2_400_000, 0, 0];
      const nextDay = () => new Date(2026, 11, 5, 0, 1).getTime();
      expect(await executeShortcutBackgroundRequest(
        { id: 'q-next-day', kind: 'get_quota_summary' },
        makeDeps({ readUsageWidgetStore: () => store, now: nextDay }),
        { untilMs: nextDay() + 20_000 },
      )).toEqual({
        ok: true,
        computerName: 'Mac Studio',
        lowestRemainingPercent: 18,
        summary: 'Mac Studio: Claude 62%, Codex 18%',
      });

      const state = store.states['mac-1'];
      if (state?.kind !== 'snapshot') throw new Error('Missing usage snapshot');
      state.snapshot.routing = {
        defaultScope: 'routes',
        scopes: [{ id: 'routes', label: 'Smart routing', sources: [
          { ...state.snapshot.sources[0]!, id: 'r:daily', name: 'Daily', value: '40', fill: 0.4, accountCount: 2 },
        ] }],
      };
      expect(await executeShortcutBackgroundRequest(
        { id: 'q-route', kind: 'get_quota_summary' },
        makeDeps({ readUsageWidgetStore: () => store, now }),
        { untilMs: now() + 20_000 },
      )).toMatchObject({
        lowestRemainingPercent: 40,
        summary: 'Mac Studio: Daily 40% · 2.4M tokens',
      });
    });
  });

  describe('executeShortcutForegroundAction', () => {
    function makeForegroundDeps(
      overrides: Partial<ShortcutForegroundDeps> = {},
    ) {
      const navigate = vi.fn<ShortcutForegroundDeps['navigate']>();
      const cancelColdStartRestore = vi.fn<ShortcutForegroundDeps['cancelColdStartRestore']>();
      const startVoiceCall = vi.fn<ShortcutForegroundDeps['startVoiceCall']>(() => true);
      const deps: ShortcutForegroundDeps = {
        navigate,
        cancelColdStartRestore,
        readDeviceList: async () => [
          makeDevice({ deviceId: 'mac-1', name: 'Mac Studio', platform: 'darwin', online: true }),
        ],
        getPreferredDeviceId: () => 'mac-1',
        readHomeSessions: () => [],
        getSessionActivity: () => null,
        buildSessionLink: (deviceId, id) => `cindy://sessions/${id}?deviceId=${deviceId}`,
        listActors: async () => [
          makeActor({ id: 'a-cindy', externalId: 'bot-cindy', name: 'Cindy', homeDeviceId: 'mac-1' }),
        ],
        cindyPresetIds: async () => ['bot-cindy'],
        openLink: vi.fn(async () => undefined),
        invokeBotGet: vi.fn(async () => ({ status: 'active', canonicalSessionId: 'sess-cindy' })),
        startVoiceCall,
        ...overrides,
      };
      return { deps, navigate, cancelColdStartRestore, startVoiceCall };
    }

    it('waits for device options, then routes the voice request with its own ID', async () => {
      const { deps, navigate, cancelColdStartRestore } = makeForegroundDeps();
      const opening = executeShortcutForegroundAction(
        { id: 'fg-1', kind: 'voice_new_task', deviceId: 'mac-1', deviceName: 'Mac Studio', initialText: 'Bug:' },
        deps,
      );
      expect(navigate).not.toHaveBeenCalled();
      expect(peekShortcutAutoVoice()).toBeNull();
      await opening;
      expect(cancelColdStartRestore).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith({
        pathname: '/sessions/new',
        params: {
          shortcutVoiceId: 'fg-1',
          deviceId: 'mac-1',
          deviceExplicit: '1',
          deviceName: 'Mac Studio',
          deviceOptions: JSON.stringify([{ deviceId: 'mac-1', name: 'Mac Studio' }]),
          draft: 'Bug:',
        },
      });

      await executeShortcutForegroundAction({ id: 'fg-1b', kind: 'voice_new_task' }, deps);
      expect(navigate).toHaveBeenLastCalledWith({
        pathname: '/sessions/new',
        params: {
          shortcutVoiceId: 'fg-1b',
          deviceId: 'mac-1',
          deviceName: 'Mac Studio',
          deviceOptions: JSON.stringify([{ deviceId: 'mac-1', name: 'Mac Studio' }]),
        },
      });
    });

    it('opens Buddy session and starts voice call for voice_call', async () => {
      const { deps, navigate, startVoiceCall } = makeForegroundDeps();
      await executeShortcutForegroundAction({ id: 'fg-2', kind: 'voice_call' }, deps);
      expect(navigate).toHaveBeenCalledWith({
        pathname: '/sessions/sess-cindy',
        params: { deviceId: 'mac-1', deviceName: 'Mac Studio' },
      });
      expect(startVoiceCall).toHaveBeenCalledWith({
        deviceId: 'mac-1',
        deviceName: 'Mac Studio',
        botId: 'bot-cindy',
        botName: 'Cindy',
        sessionId: 'sess-cindy',
        origin: 'phone',
      });
    });

    it('does not dial a different Buddy when a saved target has been deleted', async () => {
      const { deps, startVoiceCall } = makeForegroundDeps();
      await executeShortcutForegroundAction({ id: 'fg-missing', kind: 'voice_call', companionId: 'deleted' }, deps);
      expect(deps.openLink).not.toHaveBeenCalled();
      expect(startVoiceCall).not.toHaveBeenCalled();
    });

    it('routes pending-tasks to highest priority session and remote-desktop to primary online computer', async () => {
      const waiting = makeSession({ id: 's-wait', title: 'Approve PR', deviceLinkDeviceId: 'mac-1' });
      const { deps, navigate } = makeForegroundDeps({
        readHomeSessions: () => [waiting],
        getSessionActivity: (s) => makeActivity(s.id, 'needs-interaction', true),
      });

      await executeShortcutForegroundAction(
        { id: 'fg-3', kind: 'open_destination', destination: 'pending-tasks' },
        deps,
      );
      expect(navigate).toHaveBeenLastCalledWith({
        pathname: '/sessions/s-wait',
        params: { deviceId: 'mac-1', deviceName: 'Mac Studio' },
      });

      await executeShortcutForegroundAction(
        { id: 'fg-4', kind: 'open_destination', destination: 'remote-desktop' },
        deps,
      );
      expect(navigate).toHaveBeenLastCalledWith({
        pathname: '/devices/desktop/mac-1',
        params: { deviceName: 'Mac Studio' },
      });

      await executeShortcutForegroundAction(
        { id: 'fg-5', kind: 'open_destination', destination: 'usage' },
        deps,
      );
      expect(navigate).toHaveBeenLastCalledWith({ pathname: '/usage' });
    });
  });
});
