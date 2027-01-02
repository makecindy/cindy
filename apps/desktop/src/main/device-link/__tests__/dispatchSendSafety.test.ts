import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ipcMain } from 'electron';
import {
  DeviceLinkClient,
  DeviceLinkError,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DL_SESSION_HANDOFF_CHANNEL,
  DL_VOICE_CALL_CHANNEL,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  SESSION_ACTIVITY_CHANNEL,
  MAX_FRAME_BYTES,
  ORCA_WORKER_PERMISSION_PREFERENCE,
  ORCA_WORKER_ROLES_GET,
  ORCA_WORKER_ROLES_APPLY,
  providerShareGuestPeer,
  providerShareHostPeer,
  sharedTaskGuestPeer,
  sharedTaskHostPeer,
  PROTOCOL_VERSION,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  type InvokeResultPayload,
  SessionMessageReuse,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1,
  CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1,
} from '@cindy/device-link';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import { isAgentSelectableModel, unifiedModelEntries, type ProviderView } from '@cindy/model-providers';
import { mergeTruncatedToolPresentation, readAcpToolPresentation } from '@cindy/maker-shared/message-normalize';
import { providerGroupImageModelId } from '../../provider-group/router';
import { setControllerPlatform } from '../controllerPlatform';
import * as appSession from '../../appSessionState.js';
import { setSharedTaskDispatchHost } from '../sharedTaskDispatch.js';
import type { SharedTaskHost } from '../sharedTaskHost.js';
import { versionMessageBody } from '../sessionMessageReuse';
import { createIpcError } from '../../../shared/ipc-errors';
import { encodeHistoryViewDelta } from '../historyViewDelta';
import { GITHUB_PLUGIN_ORIGIN_CAPABILITY, GITHUB_READ_CHANNEL } from '../../../shared/githubReadInvoke';
import { handleGithubReadInvoke } from '../../git-context/githubToolRouting';
import { setGithubReadRuntime } from '../../git-context/githubReadRuntime';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  app: {
    getAppPath: () => '/tmp/xdt-maker-test/app',
    getPath: () => '/tmp/xdt-maker-test',
    getVersion: () => '0.0.0-test',
  },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
const deviceLinkSettings = vi.hoisted(() => ({
  value: {
    remoteControlEnabled: true,
    revokedControllers: [] as string[],
  },
}));

vi.mock('../settings-store.desktop', () => ({
  readDeviceLinkSettings: () => deviceLinkSettings.value,
}));

import { __testing, dropAllControllers, getActiveControllers, getUpdateRelaunchControllers, runInvoke, setRemoteDesktopSessionActivity, wireInboundDispatch, pushSessionActivityToController, setHistoryToolNameReader, setRemoteTurnChangeAction } from '../dispatch.desktop';
import { __testing as registry, installInvokeCapture } from '../invoke-registry';
import { registerRetiredBotDelegationIpc } from '../../maker-ipc/retiredBotDelegationIpc.js';
import { setRemoteBotSessionLookup, type RemoteSessionLookupKind } from '../remoteBotSessionBoundary';
import { botDeleteResponse } from '../../localDb/ipc/botRemoteSettingsResource';
import { currentDbRpcAdmissionClass } from '../../localDb/client/rpcAdmission';
import { readRecentMainLoopOperations, resetMainLoopOperationsForTest } from '../../diagnostics/eventLoopLagMonitorCore.js';
import { getDeviceLinkInvokeContext } from '../invoke-context';
import { HistoryViewController, type HistoryViewPage, type HistoryMessageSource } from '@cindy/maker-shared/message-window';
import * as subscriptions from '../subscriptions';
import { SessionActivityRelay } from '../../agent-island/sessionActivityRelay';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import { setHistoryWorkPageReader } from '../historyViewPush';
import * as voiceConversation from '../../voice-conversation/index.js';
import type { RemoteVoiceCallBridge } from '../../voice-conversation/remoteBridge.js';

function mkClient(
  over: Partial<{
    getStatus: ReturnType<typeof vi.fn>;
    sendInvokeResult: ReturnType<typeof vi.fn>;
    sendPush: ReturnType<typeof vi.fn>;
  }> = {},
) {
  return {
    getStatus: over.getStatus ?? vi.fn(() => 'online'),
    sendInvokeResult: over.sendInvokeResult ?? vi.fn(),
    sendLinkAccept: vi.fn(),
    closeLink: vi.fn(),
    onFrame: vi.fn(),
    onInboundPeerReleased: vi.fn(() => () => {}),
    sendPush: over.sendPush ?? vi.fn(),
  };
}

function readSession(payload: unknown): unknown {
  return (payload as { sessionId?: unknown } | null)?.sessionId;
}

const tooLarge = () => new DeviceLinkError('PAYLOAD_TOO_LARGE', 'frame exceeds 2097152 bytes');
const encodedByteLength = (value: string) => new TextEncoder().encode(value).byteLength;
const invokeResultFrameBytes = (dst: string, requestId: string, payload: InvokeResultPayload) =>
  encodedByteLength(
    JSON.stringify({ v: PROTOCOL_VERSION, kind: 'invoke-result', id: requestId, dst, payload }),
  );

beforeEach(() => {
  deviceLinkSettings.value = {
    remoteControlEnabled: true,
    revokedControllers: [],
  };
  __testing.reset();
});

it('records sanitized device-link operation tags for inbound handler dispatch', async () => {
  registry.register('local-db:sessions:list', () => []);
  resetMainLoopOperationsForTest();
  try {
    await expect(runInvoke('ctrl-1', { channel: 'local-db:sessions:list', args: [] }))
      .resolves.toEqual({ ok: true, result: [] });
    expect(readRecentMainLoopOperations()).toContain('device-link:local-db:sessions:list');

    for (const channel of [
      'has space',
      'slash/channel',
      'back\\slash',
      '/tmp/secret',
      'C:\\Users\\secret\\file.txt',
      '../secret',
      'a'.repeat(40),
    ]) {
      resetMainLoopOperationsForTest();
      await runInvoke('ctrl-1', { channel, args: [] });
      expect(readRecentMainLoopOperations()).toEqual([]);
    }
  } finally {
    resetMainLoopOperationsForTest();
  }
});

it('records tags for long allowlisted channels and skips unlisted, revoked or disabled invokes', async () => {
  const longChannels = [
    'local-db:messages:estimatedSessionValue',
    'local-db:orca-workflows:get-by-worker-session',
    'maker:schedule:list-sidebar-index-runs',
    'sidebar-settings:list-project-imports',
  ];
  for (const channel of longChannels) registry.register(channel, () => 'ok');
  try {
    const seen = new Set<string>();
    for (const channel of longChannels) {
      resetMainLoopOperationsForTest();
      await expect(runInvoke('ctrl-1', { channel, args: [] })).resolves.toEqual({ ok: true, result: 'ok' });
      const tags = readRecentMainLoopOperations();
      expect(tags).toHaveLength(1);
      expect(tags[0]).toMatch(/^device-link:[a-zA-Z0-9._:-]+$/);
      expect(tags[0]!.length).toBeLessThanOrEqual(48);
      seen.add(tags[0]!);
    }
    expect(seen.size).toBe(longChannels.length);

    resetMainLoopOperationsForTest();
    await expect(runInvoke('ctrl-1', { channel: 'arbitrary-unlisted-channel', args: [] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    expect(readRecentMainLoopOperations()).toEqual([]);

    resetMainLoopOperationsForTest();
    deviceLinkSettings.value.revokedControllers = ['ctrl-revoked'];
    await expect(runInvoke('ctrl-revoked', { channel: 'local-db:sessions:list', args: [] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(readRecentMainLoopOperations()).toEqual([]);
    deviceLinkSettings.value.revokedControllers = [];

    resetMainLoopOperationsForTest();
    deviceLinkSettings.value.remoteControlEnabled = false;
    await expect(runInvoke('ctrl-1', { channel: 'local-db:sessions:list', args: [] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
    expect(readRecentMainLoopOperations()).toEqual([]);
    deviceLinkSettings.value.remoteControlEnabled = true;
  } finally {
    resetMainLoopOperationsForTest();
  }
});

it('only records subscription tags after subscription admission succeeds', () => {
  resetMainLoopOperationsForTest();
  try {
    const result = __testing.handleSubscriptionFrame('ctrl-sub', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['sessions'] }],
    });
    expect(result).toEqual({ ok: true, result: { ok: true } });
    expect(readRecentMainLoopOperations()).toContain(`device-link:${DL_SUBSCRIBE_CHANNEL}`);

    resetMainLoopOperationsForTest();
    deviceLinkSettings.value.revokedControllers = ['ctrl-sub'];
    const denied = __testing.handleSubscriptionFrame('ctrl-sub', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['sessions'] }],
    });
    expect(denied).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(readRecentMainLoopOperations()).toEqual([]);
    deviceLinkSettings.value.revokedControllers = [];
  } finally {
    resetMainLoopOperationsForTest();
  }
});

it.each([
  { name: 'current same-account device can opt into provider-share realtime', peer: 'phone', open: true, allowed: true },
  { name: 'unknown device without an accepted link cannot opt into provider-share realtime', peer: 'unknown' },
  { name: 'device with a stale accepted link cannot opt into provider-share realtime', peer: 'phone', open: true, stale: true },
  { name: 'shared-task guest cannot invoke provider-share realtime', peer: sharedTaskGuestPeer('task', 'viewer', 'phone'), scoped: true },
  { name: 'shared-task collaborator cannot invoke provider-share realtime', peer: sharedTaskGuestPeer('task', 'editor', 'phone'), scoped: true },
  { name: 'shared-task host cannot invoke provider-share realtime', peer: sharedTaskHostPeer('task', 'phone'), scoped: true },
  { name: 'model sharing host cannot invoke provider-share realtime', peer: providerShareHostPeer('share', 'phone'), scoped: true },
  { name: 'model sharing guest cannot invoke provider-share realtime', peer: providerShareGuestPeer('share', 'viewer', 'phone'), scoped: true },
])('$name', async ({ peer, open, stale, allowed = false, scoped }) => {
  let generation = 1;
  const client = { ...mkClient(), getConnectionEpoch: () => 1, getPeerLinkGeneration: () => generation };
  __testing.setActiveClient(client as never);
  if (open) {
    __testing.handleLinkOpen(client as never, peer, 'open', {
      controllerName: 'Phone', protocolVersion: 1, appVersion: '1.0.0', capabilities: [],
    });
    expect(client.sendLinkAccept).toHaveBeenCalled();
  }
  if (stale) generation++;
  setSharedTaskDispatchHost({
    capturePeer: () => ({
      author: { sharedTaskId: 'task', sessionId: 'session', memberId: 'guest', accountId: 'other', displayName: 'Guest' },
      isCurrent: () => true, authorize: () => true,
    }),
    peerStatus: () => 'available',
  } as Pick<SharedTaskHost, 'capturePeer' | 'peerStatus'> as SharedTaskHost);
  const handleInvoke = vi.fn<RemoteVoiceCallBridge['handleInvoke']>(
    async (_peer, _request, _push, verifyController) => ({ allowed: verifyController?.() === true }),
  );
  const bridge = vi.spyOn(voiceConversation, 'getRemoteVoiceCallBridge')
    .mockReturnValue({ handleInvoke } as unknown as RemoteVoiceCallBridge);
  try {
    const result = await runInvoke(peer, {
      channel: DL_VOICE_CALL_CHANNEL,
      args: [{ op: 'probe', sessionId: 'session', allowProviderShare: true }],
    });
    if (scoped) {
      expect(result.ok).toBe(false);
      expect(handleInvoke).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ ok: true, result: { allowed } });
    }
  } finally {
    bridge.mockRestore();
    setSharedTaskDispatchHost(null);
  }
});

it.each(['completed', 'error'] as const)('only sends minimal Worker activity to capable controllers (%s)', async phase => {
  const client = mkClient();
  __testing.setActiveClient(client as never);
  const peers = ['legacy', 'modern'];
  for (const peer of peers) {
    const capabilities = peer === 'modern' ? [CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1] : [];
    __testing.handleLinkOpen(client as never, peer, 'open', {
      controllerName: peer, protocolVersion: 1, appVersion: '1.0.0', capabilities,
    });
    __testing.handleSubscriptionFrame(peer, {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['sessions'], capabilities }],
    });
  }
  let knownWorker = true;
  const relay = new SessionActivityRelay(
    payload => __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, payload),
    { isOrcaWorker: id => id === 'worker' && knownWorker },
  );
  const running = {
    sessionId: 'worker', phase: 'running', compactDetail: 'Starting', recordStatus: 'active',
    startedAtMs: 1, lastActivityAtMs: 1, currentActionSummary: 'Starting', attention: true,
    workflow: null, turnGeneration: null, gracefulStopState: 'none', source: 'live',
    completionToken: 'secret-progress', completionNotification: 'silent', summaryFormat: 'plain-text',
  } satisfies AgentIslandSessionActivity;
  const start = { sessionId: 'worker', phase: 'running', compactDetail: '', attention: false };
  const end = { ...start, phase: 'completed' };
  const frames = () => client.sendPush.mock.calls
    .filter(([, channel]) => channel === SESSION_ACTIVITY_CHANNEL)
    .map(([peer, , payload]) => [peer, payload]);
  try {
    relay.publish([running]);
    for (let i = 0; i < 5; i++) relay.publish([{ ...running, compactDetail: String(i) }]);
    await vi.waitFor(() => expect(frames()).toEqual([['modern', start]]));
    client.sendPush.mockClear();
    for (const peer of peers) relay.replay([running], payload => pushSessionActivityToController(peer, payload));
    await vi.waitFor(() => expect(frames()).toEqual([['modern', start]]));
    client.sendPush.mockClear();
    relay.publish([{ ...running, phase }]);
    await vi.waitFor(() => expect(frames()).toEqual([['modern', end]]));
    knownWorker = false;
    client.sendPush.mockClear();
    for (const peer of peers) relay.replay([], payload => pushSessionActivityToController(peer, payload));
    await vi.waitFor(() => expect(frames()).toEqual([['modern', end]]));

    client.sendPush.mockImplementation(() => { throw new DeviceLinkError('BACKPRESSURE', 'busy'); });
    relay.replay([], payload => pushSessionActivityToController('modern', payload));
    await vi.waitFor(() => expect(__testing.sessionActivityStageSize('modern')).toBe(1));
    subscriptions.updateControllerMetadata('modern', 'modern', []);
    client.sendPush.mockReset();
    await vi.waitFor(() => expect(__testing.sessionActivityStageSize('modern')).toBe(0));
    expect(client.sendPush).not.toHaveBeenCalled();
  } finally {
    relay.dispose();
  }
});

it.each([ORCA_WORKER_ROLES_GET, ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_PERMISSION_PREFERENCE])(
  'binds %s Worker preference access to the original inbound phone link and owner', async channel => {
    let generation = 0;
    const client = { ...mkClient(), getConnectionEpoch: () => 1, getPeerLinkGeneration: () => generation };
    __testing.setActiveClient(client as never);
    const open = () => __testing.handleLinkOpen(client as never, 'phone', String(++generation), {
      controllerName: 'Phone', protocolVersion: 1, appVersion: '1.0.0', capabilities: [],
    });
    const guards: (() => void)[] = [];
    let reconnectDuringInvoke = false;
    registry.register(channel, () => {
      const guard = getDeviceLinkInvokeContext()?.assertWorkerPreferenceAccess;
      if (!guard) throw Error('Missing Worker access guard');
      guard();
      if (reconnectDuringInvoke) { open(); guard(); }
      guards.push(guard);
      return 'accepted';
    });
    const invoke = (src = 'phone') => runInvoke(src, { channel, args: [] });
    const owner = vi.spyOn(appSession, 'activeOwnerScopeKey').mockReturnValue('cloud:A:1');
    try {
      setControllerPlatform('phone', 'ios');
      for (let round = 0; round < 20; round++) {
        owner.mockReturnValue(`cloud:A:${2 * round + 1}`);
        open();
        await expect(invoke()).resolves.toEqual({ ok: true, result: 'accepted' });
        const old = guards.at(-1)!;
        open();
        await expect(invoke()).resolves.toEqual({ ok: true, result: 'accepted' });
        const current = guards.at(-1)!;
        expect(old).toThrow('PERMISSION_DENIED');
        expect(current).not.toThrow();
        deviceLinkSettings.value.revokedControllers = ['phone'];
        expect(current).toThrow('PERMISSION_DENIED');
        deviceLinkSettings.value.revokedControllers = [];
        deviceLinkSettings.value.remoteControlEnabled = false;
        expect(current).toThrow('PERMISSION_DENIED');
        deviceLinkSettings.value.remoteControlEnabled = true;
        owner.mockReturnValue(`cloud:B:${2 * round + 2}`);
        expect(current).toThrow('PERMISSION_DENIED');
      }

      reconnectDuringInvoke = true;
      await expect(invoke()).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('PERMISSION_DENIED') } });
      reconnectDuringInvoke = false;
      setSharedTaskDispatchHost({
        capturePeer: () => ({
          author: { sharedTaskId: 'task', sessionId: 'session', memberId: 'guest', accountId: 'other', displayName: 'Guest' },
          isCurrent: () => true, authorize: () => true,
        }),
        peerStatus: () => 'available',
      } as Pick<SharedTaskHost, 'capturePeer' | 'peerStatus'> as SharedTaskHost);
      await expect(invoke(sharedTaskGuestPeer('task', 'guest', 'phone'))).resolves.toMatchObject({
        ok: false, error: { message: expect.stringContaining('PERMISSION_DENIED') },
      });
      expect(guards).toHaveLength(40);
    } finally {
      owner.mockRestore();
      setControllerPlatform('phone', null);
      setSharedTaskDispatchHost(null);
    }
  },
);

it('admits attributed GitHub writes only on the originating Host link', async () => {
  const client = { ...mkClient(), getConnectionEpoch: () => 1, getPeerLinkGeneration: () => 1 };
  __testing.setActiveClient(client as never);
  registry.register(GITHUB_READ_CHANNEL, (_event, payload) => handleGithubReadInvoke(
    payload, 'same-account', () => {}, getDeviceLinkInvokeContext()?.assertGithubPluginWriteAccess,
  ));
  const controller = 'github-peer';
  const open = (capabilities: string[]) => __testing.handleLinkOpen(client as never, controller, 'open', {
    controllerName: 'Desktop', protocolVersion: 1, appVersion: '1.0.0', capabilities,
  });
  let replaceLink = false;
  const manage = vi.fn<Parameters<typeof setGithubReadRuntime>[0]['manage']>(async (_sessionId, _args, origin, assertCurrent) => {
    if (replaceLink) open([]);
    assertCurrent?.();
    return { ok: true, associationOrigin: origin };
  });
  setGithubReadRuntime({ read: vi.fn(), find: vi.fn(), manage });
  const write = () => runInvoke(controller, { channel: GITHUB_READ_CHANNEL, args: [
    { method: 'manage_plugin_session_prs', args: { session_id: 's1', action: 'detach' }, pluginId: 'dashboard' },
  ] });

  open([]);
  __testing.handleSubscriptionFrame(controller, {
    channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['sessions'], capabilities: [GITHUB_PLUGIN_ORIGIN_CAPABILITY] }],
  });
  await expect(write()).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('PERMISSION_DENIED') } });
  expect(manage).not.toHaveBeenCalled();

  open([GITHUB_PLUGIN_ORIGIN_CAPABILITY]);
  await expect(write()).resolves.toMatchObject({ ok: true, result: { associationOrigin: 'plugin:dashboard' } });
  replaceLink = true;
  await expect(write()).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining('access changed') } });
});

it('forwards project alias invalidations through the production bot authorization queue to every subscriber', async () => {
  const client = mkClient();
  __testing.setActiveClient(client as never);
  subscriptions.subscribe('mobile', ['sessions'], 'mobile', []);
  subscriptions.subscribe('desktop', ['sessions'], 'desktop', []);
  setRemoteBotSessionLookup(async () => 'ordinary');
  try {
    __testing.forwardPush('local-db:project-aliases:changed', {});
    await vi.waitFor(() => expect(client.sendPush).toHaveBeenCalledTimes(2));
    expect(client.sendPush).toHaveBeenCalledWith('mobile', 'local-db:project-aliases:changed', {});
    expect(client.sendPush).toHaveBeenCalledWith('desktop', 'local-db:project-aliases:changed', {});
  } finally {
    setRemoteBotSessionLookup(null);
  }
});

it('strips Desktop credential links from authorization history and live metadata pushes', () => {
  const card = { v: 1, sessionId: 's1', createdAt: 1, target: { kind: 'plugin', id: 'p' },
    snapshot: { kind: 'plugin_setup', requestId: 'r', revision: 1, ghost: { id: 'p', name: 'Plugin' },
      steps: [{ id: 'step', groupId: 'group', groupMode: 'any_of', title: 'Key', description: '', phase: 'pending',
        action: { id: 'inline', kind: 'inline_form', form: { fields: [{ id: 'value', type: 'secret', label: 'Key',
          required: true, maxLength: 4096, externalLink: { url: 'https://example.com/keys' } }] } } }] } };
  const row = { id: 'm', clientId: 'm', sessionId: 's1', role: 'assistant', content: 'Configure key', agentMeta: { botAuthorization: card } };
  subscriptions.subscribe('mobile', ['session:s1'], 'mobile', []);
  const client = mkClient();
  __testing.setActiveClient(client as never);
  __testing.forwardPush('local-db:messages:created', { sessionId: 's1', message: row });
  const push = client.sendPush.mock.calls.find((c) => c[1] === 'local-db:messages:created')![2];
  expect(push.message.agentMeta.botAuthorization.snapshot.steps[0].action.kind).toBe('inline_form');
  expect(JSON.stringify(push)).not.toContain('externalLink');
  for (const channel of ['local-db:messages:list', 'local-db:messages:around']) {
    __testing.sendInvokeResultSafe(client as never, 'mobile', channel, { ok: true, result: [row] }, channel);
  }
  for (const call of client.sendInvokeResult.mock.calls) {
    expect(call[2].result[0].agentMeta.botAuthorization).toBeDefined();
    expect(JSON.stringify(call[2])).not.toContain('externalLink');
  }
  for (const channel of ['local-db:messages:view', 'local-db:messages:work-details']) {
    __testing.sendInvokeResultSafe(client as never, 'mobile', channel, { ok: true,
      result: { messages: [row], items: [{ type: 'messages', key: 'auth', messages: [row] }] } }, channel);
    const result = client.sendInvokeResult.mock.calls.at(-1)![2].result;
    expect(result.messages[0].agentMeta.botAuthorization).toBeDefined();
    expect(JSON.stringify(result)).not.toContain('externalLink');
  }
  expect(row.agentMeta.botAuthorization.snapshot.steps[0].action.form.fields[0].externalLink.url).toBe('https://example.com/keys');
});

describe('negotiated mobile tool projection', () => {
  const input = { command: 'echo ' + 'x'.repeat(40_000) };
  const row = { id: 'row', clientId: 'persist', sessionId: 's1', role: 'tool_use',
    content: { toolUseId: 'use', toolName: 'Bash', input } };
  function subscribe() {
    subscriptions.subscribe('mobile', ['session:s1'], 'mobile', [DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1]);
    subscriptions.subscribe('legacy', ['session:s1'], 'legacy', []);
  }

  it('projects new Mobile list reads but leaves old clients and radius-0 details intact', () => {
    subscribe();
    const client = mkClient();
    for (const [dst, channel] of [['mobile', 'local-db:messages:list'], ['legacy', 'local-db:messages:list'],
      ['mobile', 'local-db:messages:around']]) {
      __testing.sendInvokeResultSafe(client as never, dst, channel, { ok: true, result: [row] }, channel);
    }
    expect(client.sendInvokeResult.mock.calls[0][2].result[0]).toHaveProperty('mobileToolInputProjection');
    expect(client.sendInvokeResult.mock.calls[1][2].result[0]).toEqual(row);
    expect(client.sendInvokeResult.mock.calls[2][2].result[0]).toEqual(row);
  });

  it('projects single live/created pushes per peer without changing the host broadcast', () => {
    subscribe();
    const client = mkClient();
    __testing.setActiveClient(client as never);
    const text = 'result'.repeat(30_000);
    const payload = { sessionId: 's1', persistId: 'p', resolvedContent: text,
      event: { type: 'tool_result_full', data: { toolUseId: 'use', fullText: text, isError: false } } };
    __testing.forwardPush('maker:event', payload);
    const calls = client.sendPush.mock.calls;
    expect(calls.find((c) => c[0] === 'mobile')![2]).not.toHaveProperty('resolvedContent');
    expect(calls.find((c) => c[0] === 'legacy')![2]).toEqual(payload);
    __testing.forwardPush('local-db:messages:created', { sessionId: 's1', message: row });
    expect(client.sendPush.mock.calls.find((c) => c[0] === 'mobile' && c[1] === 'local-db:messages:created')![2].message)
      .toHaveProperty('mobileToolInputProjection');
    expect(payload.resolvedContent).toBe(text);
    expect(row.content.input).toBe(input);
  });
  it('drops tool event text and inputs only for controllers that declared it', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('old', ['session:s1'], 'old', []);
    subscriptions.subscribe('desktop', ['session:s1'], 'desktop', [CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1]);
    subscriptions.subscribe('mobile', ['session:s1'], 'mobile', [DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
      CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1, CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1]);
    const output = 'ok line\n'.repeat(1_000);
    const plan = { toolUseId: 'plan', toolName: 'update_plan', input: { plan: [{ step: 'Measure', status: 'in_progress' }] } };
    const pushes: [string, Record<string, unknown>][] = [
      ['maker:event', { sessionId: 's1', persistId: 'u', event: { type: 'tool_use', data: { toolUseId: 'use', toolName: 'Bash', input: { command: 'pnpm test' } } } }],
      ['maker:event', { sessionId: 's1', persistId: 'r', resolvedContent: output, event: { type: 'tool_result_full', data: { toolUseId: 'use', fullText: output } } }],
      ['maker:event', { sessionId: 's1', persistId: 'p', event: { type: 'tool_use', data: plan } }],
    ];
    for (const [channel, payload] of pushes) __testing.forwardPush(channel, payload);
    const to = (dst: string) => client.sendPush.mock.calls.filter((call) => call[0] === dst).map((call) => call[2]);

    expect(to('old')).toEqual(pushes.map(([, payload]) => payload));
    expect(to('desktop')).toEqual([pushes[0][1],
      { ...pushes[1][1], event: { type: 'tool_result_full', data: { toolUseId: 'use' } } }, pushes[2][1]]);
    const [mobileUse, mobileResult, mobilePlan] = to('mobile');
    expect(mobileUse.event.data).toEqual({ toolUseId: 'use', toolName: 'Bash', input: null });
    expect(mobileResult).toEqual({ sessionId: 's1', persistId: 'r', event: { type: 'tool_result_full', data: { toolUseId: 'use' } } });
    expect(mobilePlan.event.data).toEqual(plan);
  });

  it('limits large ordinary live results only for controllers that declared it', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    const names: Record<string, string> = { bash: 'Bash', failed: 'Bash', card: 'mcp__docs__search', media: 'Bash', agent: 'Agent' };
    setHistoryToolNameReader((_sessionId, toolUseId) => names[toolUseId] ?? '');
    try {
      subscriptions.subscribe('old', ['session:s1'], 'old', []);
      subscriptions.subscribe('limited', ['session:s1'], 'limited', [CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
        CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1]);
      subscriptions.subscribe('limit-only', ['session:s1'], 'limit-only', [CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1]);
      const log = '编译输出 line\n'.repeat(30_000);
      const card = JSON.stringify({ xdt_card_id: 'card-1', ok: true, rows: 'r'.repeat(300_000) });
      const media = JSON.stringify({ text: 'x'.repeat(300_000), cindy_process_media: [{ kind: 'image', url: 'https://example.com/a.png' }] });
      const result = (toolUseId: string, body: string) => ({ sessionId: 's1', persistId: `p-${toolUseId}`, resolvedContent: body,
        event: { type: 'tool_result_full', data: { toolUseId, fullText: body } } });
      const failure = `<tool_use_error>${log}</tool_use_error>`;
      const pushes = [result('bash', log), result('card', card), result('media', media), result('agent', log), result('failed', failure)];
      for (const payload of pushes) __testing.forwardPush('maker:event', payload);
      const to = (dst: string) => client.sendPush.mock.calls.filter((call) => call[0] === dst).map((call) => call[2]);

      expect(to('old')).toEqual(pushes);
      const [bash, cardPush, mediaPush, agentPush, failed] = to('limited');
      const whole = [cardPush, mediaPush, agentPush];
      const marker = '\n\n[remote content truncated: live result shows first 256KB]';
      expect(bash.resolvedContent.endsWith(marker)).toBe(true);
      expect(Buffer.byteLength(bash.resolvedContent)).toBeLessThanOrEqual(256 * 1024);
      expect(log.startsWith(bash.resolvedContent.slice(0, -marker.length))).toBe(true);
      expect(bash.event.data).toEqual({ toolUseId: 'bash' });
      expect(whole.map((push) => push.resolvedContent)).toEqual([card, media, log]);
      expect(failed.resolvedContent.startsWith('<tool_use_error>')).toBe(true);
      expect(failed.resolvedContent).toContain('[tool result diagnostics: {"isError":true}]');
      const [onlyLimited] = to('limit-only');
      expect(onlyLimited.event.data.fullText).toBe(bash.resolvedContent);
    } finally {
      setHistoryToolNameReader(() => '');
    }
  });
});

describe('history detail interest', () => {
  it('sanitizes and bounds nested history prose without mutating the Host rows', () => {
    const message = { id: 'prose', clientId: 'prose', role: 'assistant', createdAt: '2026-09-08T00:00:00Z',
      content: 'x'.repeat(MAX_FRAME_BYTES * 2), agentMeta: { recoveryCheckpoint: { secret: 'local-only' }, turnCompleted: false } };
    const page = { version: 1, items: [{ type: 'work', key: 'outer', summary: {}, children: [
      { type: 'messages', key: 'prose', messages: [message] },
    ] }], hasMore: false, nextCursor: null };
    const client = mkClient();
    client.sendInvokeResult.mockImplementation((dst, requestId, payload) => {
      if (invokeResultFrameBytes(dst, requestId, payload) > MAX_FRAME_BYTES) throw tooLarge();
    });
    __testing.sendInvokeResultSafe(client as never, 'ctrl', 'nested-history', { ok: true, result: page }, 'local-db:messages:view');
    const payload = client.sendInvokeResult.mock.calls.at(-1)![2];
    expect(payload.ok).toBe(true);
    expect(JSON.stringify(payload)).not.toContain('local-only');
    expect(invokeResultFrameBytes('ctrl', 'nested-history', payload)).toBeLessThan(MAX_FRAME_BYTES);
    expect(message.agentMeta.recoveryCheckpoint.secret).toBe('local-only');
    expect(message.content.length).toBe(MAX_FRAME_BYTES * 2);
  });

  it.each(['local-db:messages:view', 'local-db:messages:view-intent'])('binds %s before asynchronous authorization', async (channel) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    setRemoteBotSessionLookup(async () => { await pending; return 'ordinary'; });
    subscriptions.subscribe('ctrl', ['session:s1']);
    subscriptions.prepareHistoryView('ctrl', 's1')!.update(['work']);
    registry.register(channel, () => {
      const view = getDeviceLinkInvokeContext()?.historyView;
      if (channel.endsWith(':view')) view?.update(['stale']);
      else view?.setExpanded(['new']);
      return {};
    });
    const request = runInvoke('ctrl', { channel, args: ['s1'] });
    subscriptions.clearHistoryViews('ctrl');
    const current = subscriptions.prepareHistoryView('ctrl', 's1')!;
    current.update(['new']);
    finish();
    expect(await request).toMatchObject({ ok: true });
    expect(subscriptions.projectsHistoryDetails('ctrl', 's1')).toBe(true);
    current.setExpanded(['new']);
    expect(subscriptions.projectsHistoryDetails('ctrl', 's1')).toBe(false);
  });
  it('does not clear working history when link acceptance fails', () => {
    const client = { ...mkClient(), getConnectionEpoch: () => 1 };
    subscriptions.subscribe('ctrl', ['session:s1']);
    subscriptions.prepareHistoryView('ctrl', 's1')!.update(['work']);
    client.sendLinkAccept.mockImplementation(() => { throw new Error('backpressure'); });
    __testing.handleLinkOpen(client as never, 'ctrl', 'failed-open', undefined);
    expect(subscriptions.hasHistoryView('ctrl', 's1')).toBe(true);
    __testing.reset();
  });
  it('keeps working history when the same link-open arrives again on its active link', () => {
    let generation = 1;
    const client = { ...mkClient(), getConnectionEpoch: () => 1, getPeerLinkGeneration: vi.fn(() => generation) };
    const historyAfter = (requestId: string, replayedAccept: boolean) => {
      subscriptions.subscribe('ctrl', ['session:s1']);
      subscriptions.prepareHistoryView('ctrl', 's1')!.update(['work']);
      client.sendLinkAccept.mockReturnValueOnce(replayedAccept);
      __testing.handleLinkOpen(client as never, 'ctrl', requestId, undefined);
      return subscriptions.hasHistoryView('ctrl', 's1');
    };
    __testing.setActiveClient(client as never);
    client.sendLinkAccept.mockReturnValueOnce(false);
    __testing.handleLinkOpen(client as never, 'ctrl', 'open-1', undefined);
    const firstLinkCurrent = __testing.captureInboundController('ctrl');
    generation = 2;
    expect(historyAfter('open-1', true)).toBe(true);
    expect(client.sendLinkAccept).toHaveBeenCalledTimes(2);
    expect(firstLinkCurrent()).toBe(true);
    expect(__testing.captureInboundController('ctrl')()).toBe(true);
    expect(historyAfter('open-1', false)).toBe(false);
    expect(historyAfter('open-2', false)).toBe(false);
    __testing.reset();
  });
  it.each([false, true])('restores full pushes on a replacement link (offline first=%s)', (offline) => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    for (const peer of ['changed', 'untouched']) {
      subscriptions.subscribe(peer, ['session:s1']);
      subscriptions.prepareHistoryView(peer, 's1')!.update(['work']);
    }
    const old = subscriptions.prepareHistoryView('changed', 's1')!;
    if (offline) subscriptions.clearController('changed');
    __testing.handleLinkOpen(client as never, 'changed', 'new-link', undefined);
    subscriptions.subscribe('changed', ['session:s1']);
    old.update(['work']);
    old.setExpanded(['work']);
    client.sendPush.mockClear();
    const payload = { sessionId: 's1', event: { type: 'thinking', data: { stage: 'delta', text: 'full detail' } } };
    __testing.forwardPush('maker:event', payload);
    expect(client.sendPush).toHaveBeenCalledWith('changed', 'maker:event', payload);
    expect(client.sendPush.mock.calls.some(([peer]) => peer === 'untouched')).toBe(false);
    subscriptions.prepareHistoryView('changed', 's1')!.update(['work']);
    client.sendPush.mockClear();
    __testing.forwardPush('maker:event', payload);
    expect(client.sendPush.mock.calls.some(([peer]) => peer === 'changed')).toBe(false);
  });
  it('keeps a declaring controller folded across a link change until it re-reads', async () => {
    vi.useFakeTimers();
    try {
      const client = mkClient();
      __testing.setActiveClient(client as never);
      const topics = ['session:folded', 'session:listed', 'session:failed', 'session:expanded', 'session:unread'];
      subscriptions.subscribe('relink', topics, 'relink', [CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1]);
      subscriptions.subscribe('legacy', topics, 'legacy', []);
      for (const peer of ['relink', 'legacy']) {
        for (const sessionId of ['folded', 'listed', 'failed']) subscriptions.prepareHistoryView(peer, sessionId)!.update(['work']);
        const expanded = subscriptions.prepareHistoryView(peer, 'expanded')!;
        expanded.update(['work']);
        expanded.setExpanded(['work']);
      }
      const detail = (sessionId: string) => ({ sessionId, event: { type: 'thinking', data: { stage: 'final', blockId: 'b', text: 'detail' } } });
      const events = (peer: string) => client.sendPush.mock.calls.filter(([to, channel]) => to === peer && channel === 'maker:event').map((call) => call[2]);

      for (const peer of ['relink', 'legacy']) subscriptions.clearController(peer);
      for (const sessionId of ['folded', 'expanded', 'unread']) __testing.forwardPush('maker:event', detail(sessionId));
      expect(__testing.queuedPushesFor('relink').map((item) => readSession(item.payload))).toEqual(['expanded', 'unread']);
      expect(__testing.queuedPushesFor('legacy')).toHaveLength(3);

      for (const peer of ['relink', 'legacy']) {
        __testing.handleLinkOpen(client as never, peer, `${peer}-link`, undefined);
        subscriptions.subscribe(peer, topics, peer, peer === 'relink' ? [CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1] : []);
      }
      client.sendPush.mockClear();
      __testing.forwardPush('maker:event', detail('folded'));
      expect(events('relink')).toEqual([]);
      expect(events('legacy')).toEqual([detail('folded')]);
      await vi.advanceTimersByTimeAsync(600);
      expect(client.sendPush).toHaveBeenCalledWith('relink', 'maker:history-view-changed', { sessionId: 'folded' });

      registry.register('local-db:messages:list', () => []);
      registry.register('local-db:messages:view', () => { throw new Error('[INTERNAL] read failed'); });
      expect(await runInvoke('relink', { channel: 'local-db:messages:list', args: ['listed', {}] })).toMatchObject({ ok: true });
      expect(await runInvoke('relink', { channel: 'local-db:messages:view', args: ['failed', {}] })).toMatchObject({ ok: false });
      client.sendPush.mockClear();
      for (const sessionId of ['listed', 'failed']) __testing.forwardPush('maker:event', detail(sessionId));
      expect(events('relink')).toEqual([detail('listed'), detail('failed')]);

      const reread = subscriptions.prepareHistoryView('relink', 'folded')!;
      reread.update(['work']);
      reread.setExpanded(['work']);
      client.sendPush.mockClear();
      __testing.forwardPush('maker:event', detail('folded'));
      expect(events('relink')).toEqual([detail('folded')]);
    } finally {
      __testing.reset();
      vi.useRealTimers();
    }
  });
  it.each([false, true])('invalidates a sampled pending view even when notice precedes its result: %s', async (finishBeforeNotice) => {
    vi.useFakeTimers();
    const page: HistoryViewPage<HistoryMessageSource> = { version: 1, items: [], hasMore: false, nextCursor: null };
    let finish!: (value: typeof page) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(page);
    const view = new HistoryViewController<HistoryMessageSource>({ page: read,
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined });
    try {
      const client = mkClient();
      client.sendPush.mockImplementation((peer, channel) => {
        if (peer === 'pending' && channel === 'maker:history-view-changed') view.invalidate();
      });
      __testing.setActiveClient(client as never);
      for (const peer of ['pending', 'legacy']) subscriptions.subscribe(peer, ['session:s1']);
      const captured = subscriptions.prepareHistoryView('pending', 's1')!;
      const request = view.refresh();
      const payload = { sessionId: 's1', event: { type: 'thinking', data: { stage: 'delta', blockId: 'b', text: 'new' } } };
      for (let n = 0; n < 10; n++) __testing.forwardPush('maker:event', payload);
      expect(client.sendPush.mock.calls.filter(([peer, channel]) => peer === 'pending' && channel === 'maker:event')).toHaveLength(10);
      if (!finishBeforeNotice) {
        await vi.advanceTimersByTimeAsync(1000);
        expect(read).toHaveBeenCalledTimes(1);
      }
      captured.update(['work']);
      finish(page);
      await request;
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(client.sendPush.mock.calls.filter(([, channel]) => channel === 'maker:history-view-changed'))
        .toEqual([['pending', 'maker:history-view-changed', { sessionId: 's1' }]]);
      client.sendPush.mockClear();
      __testing.forwardPush('maker:event', payload);
      await vi.advanceTimersByTimeAsync(1000);
      expect(client.sendPush.mock.calls).toEqual([['legacy', 'maker:event', payload]]);
    } finally {
      view.setActive(false);
      __testing.reset();
      vi.useRealTimers();
    }
  });
  it('replaces the notice with a work patch only for a same-account work-line controller whose page shape held', async () => {
    vi.useFakeTimers();
    const shape = (revision: string, keys = ['c0', 'work-c1']) => ({
      keys, fingerprints: keys.map((key) => key === 'work-c1' ? 'running:m1' : `fp-${key}`), running: new Map([['work-c1', revision]]),
    });
    const summary = { key: 'work-c1', firstMessageId: 'm1', lastMessageId: 'm9', startedAtMs: 1, endedAtMs: 2,
      isStreaming: true, messageCount: 3, toolCount: 2, revision: 'r2', lines: [] };
    let next = shape('r2');
    setHistoryWorkPageReader(async (_sid, onShape) => {
      onShape(next);
      return { version: 1, hasMore: false, nextCursor: null, items: [
        { type: 'messages', key: 'c0', messages: [] },
        { type: 'work', key: 'work-c1', summary: { ...summary, revision: next.running.get('work-c1')! } },
      ] };
    });
    try {
      const client = mkClient();
      __testing.setActiveClient(client as never);
      for (const peer of ['lines', 'plain']) subscriptions.subscribe(peer, ['session:s1']);
      subscriptions.prepareHistoryView('lines', 's1')!.update(['work-c1'], { workLines: true, shape: shape('r1') });
      subscriptions.prepareHistoryView('plain', 's1')!.update(['work-c1']);
      const toolUse = { sessionId: 's1', event: { type: 'tool_use', data: { toolUseId: 't9', toolName: 'Read', input: { file_path: '/a' } } } };
      __testing.forwardPush('maker:event', toolUse);
      await vi.advanceTimersByTimeAsync(500);
      const sent = () => client.sendPush.mock.calls.filter(([, channel]) => channel !== 'maker:event');
      expect(sent()).toEqual(expect.arrayContaining([
        ['plain', 'maker:history-view-changed', { sessionId: 's1' }],
        ['lines', 'maker:history-work-patch', { version: 1, sessionId: 's1', baseRevision: 'r1',
          item: { type: 'work', key: 'work-c1', summary: { ...summary, revision: 'r2' } } }],
      ]));
      expect(sent()).toHaveLength(2);

      client.sendPush.mockClear();
      next = shape('r3', ['c0', 'c5', 'work-c1']);
      __testing.forwardPush('maker:event', toolUse);
      await vi.advanceTimersByTimeAsync(500);
      expect(sent()).toEqual(expect.arrayContaining([['lines', 'maker:history-view-changed', { sessionId: 's1' }]]));

      client.sendPush.mockClear();
      subscriptions.prepareHistoryView('lines', 's1')!.update(['work-c1'], { workLines: true, shape: shape('r3') });
      next = shape('r4');
      const delta = (text: string) => ({ sessionId: 's1', event: { type: 'thinking', data: { stage: 'delta', blockId: 'b7', text } } });
      __testing.forwardPush('maker:event', delta('x'.repeat(200)));
      await vi.advanceTimersByTimeAsync(500);
      __testing.forwardPush('maker:event', delta('more'));
      await vi.advanceTimersByTimeAsync(500);
      expect(sent().filter(([peer]) => peer === 'lines')).toHaveLength(1);
      expect(sent().filter(([peer]) => peer === 'plain')).toHaveLength(0);
    } finally {
      setHistoryWorkPageReader(null);
      __testing.reset();
      vi.useRealTimers();
    }
  });
  it.each(['first', 'second'])('sends full thinking to peers with %s streaming group expanded and coalesces folded summaries', async (expandedKey) => {
    vi.useFakeTimers();
    try {
      const client = mkClient();
      __testing.setActiveClient(client as never);
      for (const peer of ['folded', 'expanded', 'legacy']) subscriptions.subscribe(peer, ['session:s1']);
      for (const peer of ['folded', 'expanded']) subscriptions.prepareHistoryView(peer, 's1')!.update(['first', 'second']);
      subscriptions.prepareHistoryView('expanded', 's1')!.setExpanded([expandedKey]);
      const push = (stage: string) => ({ sessionId: 's1', event: { type: 'thinking', data: { stage, blockId: 'b', text: 'private detail' } } });
      __testing.forwardPush('maker:event', push('start'));
      for (let n = 0; n < 100; n++) __testing.forwardPush('maker:event', push('delta'));
      expect(client.sendPush.mock.calls.filter((call) => call[0] === 'folded')).toHaveLength(0);
      expect(client.sendPush.mock.calls.filter((call) => call[0] === 'expanded' && call[1] === 'maker:event')).toHaveLength(101);
      expect(client.sendPush.mock.calls.filter((call) => call[0] === 'legacy')).toHaveLength(101);
      await vi.advanceTimersByTimeAsync(500);
      const folded = client.sendPush.mock.calls.filter((call) => call[0] === 'folded');
      expect(folded).toEqual([['folded', 'maker:history-view-changed', { sessionId: 's1' }]]);
      for (let n = 0; n < 100; n++) __testing.forwardPush('maker:event', push('delta'));
      await vi.advanceTimersByTimeAsync(500);
      expect(client.sendPush.mock.calls.filter((call) => call[0] === 'folded')).toHaveLength(1);
    } finally {
      __testing.reset();
      vi.useRealTimers();
    }
  });
});

describe('[14] sendInvokeResultSafe — 结果超限兜底', () => {
  it.each(['local-db:messages:list', 'local-db:messages:view'])('keeps cached prose exact when %s needs oversized tool fallback', (channel) => {
    const cache = new SessionMessageReuse();
    const prose = { id: 'prose', clientId: 'prose', role: 'assistant', content: '完整正文'.repeat(2000) };
    cache.receive('host', 'local-db:messages:created', { sessionId: 's1', message: versionMessageBody(prose) });
    const request = cache.prepare('host', { channel, args: ['s1'] });
    const rows = [prose, { id: 'tool', role: 'tool_result', content: 'x'.repeat(MAX_FRAME_BYTES) }];
    const value = channel.endsWith(':list') ? rows : { items: [{ type: 'messages', key: 'rows', messages: rows }], hasMore: false };
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => { throw tooLarge(); });
    __testing.sendInvokeResultSafe(mkClient({ sendInvokeResult }) as never, 'host', 'reuse-large',
      { ok: true, result: value }, channel, request.payload.args);
    const sent = sendInvokeResult.mock.calls.at(-1)![2] as InvokeResultPayload;
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error('Expected compact success');
    const decoded = request.decode(sent.result) as typeof rows | { items: { messages: typeof rows }[] };
    const restored = Array.isArray(decoded) ? decoded : decoded.items[0].messages;
    expect(restored[0].content).toBe(prose.content);
    expect(restored[1].content.length).toBeLessThan(MAX_FRAME_BYTES);
    expect(JSON.stringify(sent)).not.toContain(prose.content);
  });

  it('消息页首发抛 PAYLOAD_TOO_LARGE → 先压缩超大消息内容并重发 ok:true,不冒泡', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const bigContent = 'x'.repeat(32 * 1024);
    const big: InvokeResultPayload = {
      ok: true,
      result: [
        {
          agentMeta: null,
          clientId: 'c1',
          content: bigContent,
          createdAt: '2026-06-23T00:00:00.000Z',
          id: 'm1',
          role: 'tool_result',
          sessionId: 's1',
          toolUseId: 'tu1',
        },
      ],
    };

    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        big,
        'local-db:messages:list',
      ),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const second = sendInvokeResult.mock.calls[1];
    expect(second[0]).toBe('ctrl-1');
    expect(second[1]).toBe('req-1');
    expect(second[2]).toMatchObject({
      ok: true,
      result: [
        {
          agentMeta: { remoteContentTruncated: true },
          clientId: 'c1',
          role: 'tool_result',
        },
      ],
    });
    expect(second[2].result[0].content).toContain('[remote content truncated: payload too large]');
    expect(second[2].result[0].content.length).toBeLessThan(bigContent.length);
  });

  it('keeps a long HTML draft card reference in the compact phone history response', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => { throw tooLarge(); });
    const client = mkClient({ sendInvokeResult });
    const content = JSON.stringify({ ok: true, result: { bodyHtml: '你好'.repeat(16000) }, xdt_card_id: 'draft-card' });
    __testing.sendInvokeResultSafe(client as never, 'ctrl', 'req', {
      ok: true, result: [{ id: 'card-result', role: 'tool_result', content }],
    }, 'local-db:messages:list');
    const stored = sendInvokeResult.mock.calls[1][2].result[0].content;
    expect(JSON.parse(stored)).toMatchObject({ xdt_card_id: 'draft-card' });
    expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(8192);
  });

  it('消息页非字符串 content 超限 → 用占位文本替代,不返回半截 JSON', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const big: InvokeResultPayload = {
      ok: true,
      result: [
        {
          agentMeta: null,
          clientId: 'c1',
          content: { blocks: ['x'.repeat(32 * 1024)] },
          createdAt: '2026-06-23T00:00:00.000Z',
          id: 'm1',
          role: 'tool_result',
          sessionId: 's1',
          toolUseId: 'tu1',
        },
      ],
    };

    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        big,
        'local-db:messages:list',
      ),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const compact = sendInvokeResult.mock.calls[1][2] as {
      ok: true;
      result: Array<{ content: unknown }>;
    };
    expect(compact.result[0].content).toBe('[remote content truncated: payload too large]');
  });

  it('tool_use content 超限 → 保留工具 envelope,只截断 input 大字段', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const bigCommand = 'x'.repeat(160 * 1024);
    const big: InvokeResultPayload = {
      ok: true,
      result: [
        {
          agentMeta: null,
          clientId: 'c1',
          content: {
            toolUseId: 'toolu-1',
            toolName: 'Bash',
            input: {
              command: bigCommand,
              timeout: 1,
            },
          },
          createdAt: '2026-06-23T00:00:00.000Z',
          id: 'm1',
          role: 'tool_use',
          sessionId: 's1',
          toolUseId: 'toolu-1',
        },
      ],
    };

    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        big,
        'local-db:messages:list',
      ),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const compact = sendInvokeResult.mock.calls[1][2] as {
      ok: true;
      result: Array<{ content: unknown }>;
    };
    expect(compact.ok).toBe(true);
    const content = compact.result[0].content as {
      toolUseId?: string;
      toolName?: string;
      input?: { command?: string; timeout?: number };
    };
    expect(content.toolUseId).toBe('toolu-1');
    expect(content.toolName).toBe('Bash');
    expect(content.input?.timeout).toBe(1);
    expect(content.input?.command).toContain('[remote content truncated: payload too large]');
    expect(content.input?.command?.length).toBeLessThan(bigCommand.length);
  });

  it.each([{ locations: [{ path: '/repo/correct.js ' }] }, { locations: [] }, { locations: [{ path: '/repo/' + 'a'.repeat(1032) + '.js' }] }])('retains ACP locations $locations in a bounded tool envelope', ({ locations }) => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => { throw tooLarge(); });
    const row = { role: 'tool_use', id: 'm1', clientId: 'c1', sessionId: 's1', toolUseId: 'read',
      content: { toolName: 'File', acpKind: 'read', acpLocations: locations,
        input: { path: '/repo/wrong.js', padding: 'x'.repeat(160 * 1024) } } };
    __testing.sendInvokeResultSafe(mkClient({ sendInvokeResult }) as never, 'ctrl', 'req',
      { ok: true, result: [row] }, 'local-db:messages:list');
    expect(sendInvokeResult.mock.calls[1][2].result[0]).toMatchObject({
      content: { acpKind: 'read' },
      agentMeta: { remoteContentTruncated: true },
    });
    const expected = (locations[0]?.path.length ?? 0) > 1024 ? undefined : locations;
    const received = sendInvokeResult.mock.calls[1][2].result[0].content;
    expect(received.acpLocations).toEqual(expected);
    const presentation = mergeTruncatedToolPresentation(
      { acp: readAcpToolPresentation({ acpLocations: locations }) },
      { acp: readAcpToolPresentation(received) },
    );
    if (expected !== undefined) expect(received.input.path).toBe('/repo/wrong.js');
    expect(describeToolUse(received.toolName, row.content.input, presentation)).toMatchObject({
      kind: 'file', filePath: locations[0]?.path ?? '/repo/wrong.js',
    });
  });

  it.each([512, 4096])('keeps ACP argument targets exact or absent at the %i-byte budget', budget => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => { throw tooLarge(); });
    const rows = ['file_path', 'path', 'AbsolutePath', 'TargetFile'].flatMap(key =>
      [0, 1].map(excess => {
        const path = ' 界' + 'x'.repeat(budget - 5 + excess) + ' ';
        return { role: 'tool_use', content: { toolName: 'File', acpKind: 'read',
          input: { [key]: path, padding: 'x'.repeat(160 * 1024) } } };
      }));
    const filler = budget === 512 ? Array.from({ length: 22 }, () => ({
      role: 'assistant', content: 'x'.repeat(120 * 1024),
    })) : [];
    __testing.sendInvokeResultSafe(mkClient({ sendInvokeResult }) as never, 'ctrl', 'req',
      { ok: true, result: [...rows, ...filler] }, 'local-db:messages:list');
    const projected = sendInvokeResult.mock.calls[1][2].result;
    rows.forEach((row, i) => {
      const path = Object.values(row.content.input)[0];
      const content = projected[i].content;
      expect(describeToolUse(content.toolName, content.input, { acp: readAcpToolPresentation(content) }))
        .toMatchObject({ kind: 'file', filePath: i % 2 === 0 ? path : '' });
    });
  });

  it('消息页单条内容未超限但整帧仍超限 → 二次压缩到 MAX_FRAME_BYTES 内', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const messages = Array.from({ length: 22 }, (_, index) => ({
      agentMeta: null,
      clientId: `c${index}`,
      content: 'x'.repeat(120 * 1024),
      createdAt: '2026-06-23T00:00:00.000Z',
      id: `m${index}`,
      role: 'assistant',
      sessionId: 's1',
    }));
    const big: InvokeResultPayload = { ok: true, result: messages };

    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        big,
        'local-db:messages:list',
      ),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const compact = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(invokeResultFrameBytes('ctrl-1', 'req-1', compact)).toBeLessThan(MAX_FRAME_BYTES);
    expect(compact.ok).toBe(true);
    if (compact.ok) {
      const compactMessages = compact.result as Array<{ content: unknown }>;
      expect(compactMessages).toHaveLength(messages.length);
      expect(compactMessages[0].content).toBe('[remote content truncated: payload too large]');
    }
  });

  it('messages:list 二次压缩后仍需裁行 → 保留 desc 页面的最新行', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const messages = Array.from({ length: 6 }, (_, index) => ({
      agentMeta: { debugBlob: 'm'.repeat(480 * 1024) },
      clientId: `newest-first-${index}`,
      content:
        index === 0
          ? { toolUseId: 'toolu-0', toolName: 'Bash', input: { command: 'echo ok', timeout: 1 } }
          : 'x',
      createdAt: new Date(Date.UTC(2026, 5, 23, 0, 0, 6 - index)).toISOString(),
      id: `m${index}`,
      role: index === 0 ? 'tool_use' : 'assistant',
      sessionId: 's1',
    }));
    const big: InvokeResultPayload = { ok: true, result: messages };

    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        big,
        'local-db:messages:list',
      ),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const compact = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(invokeResultFrameBytes('ctrl-1', 'req-1', compact)).toBeLessThan(MAX_FRAME_BYTES);
    expect(compact.ok).toBe(true);
    if (compact.ok) {
      const compactMessages = compact.result as Array<{
        agentMeta?: { remoteRowsTrimmed?: boolean; remoteOriginalRowCount?: number };
        clientId: string;
        content?: unknown;
      }>;
      const ids = compactMessages.map((message) => message.clientId);
      expect(ids[0]).toBe('newest-first-0');
      expect(ids).not.toContain('newest-first-5');
      expect(compactMessages[0].content).toMatchObject({
        toolUseId: 'toolu-0',
        toolName: 'Bash',
        input: { command: 'echo ok', timeout: 1 },
      });
      expect(compactMessages[0].agentMeta).toEqual(
        expect.objectContaining({
          remoteRowsTrimmed: true,
          remoteOriginalRowCount: messages.length,
        }),
      );
    }
  });

  it('messages:around 二次压缩后仍需裁行 → 保留请求的 message anchor', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const messages = Array.from({ length: 6 }, (_, index) => ({
      agentMeta: { debugBlob: 'm'.repeat(480 * 1024) },
      clientId: `c${index}`,
      content: 'x',
      createdAt: new Date(Date.UTC(2026, 5, 23, 0, 0, index)).toISOString(),
      id: index === 1 ? 'anchor-message' : `m${index}`,
      role: 'assistant',
      sessionId: 's1',
    }));
    const big: InvokeResultPayload = { ok: true, result: messages };

    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        big,
        'local-db:messages:around',
        ['s1', 'anchor-message', { radius: 20 }],
      ),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const compact = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(invokeResultFrameBytes('ctrl-1', 'req-1', compact)).toBeLessThan(MAX_FRAME_BYTES);
    expect(compact.ok).toBe(true);
    if (compact.ok) {
      const ids = (compact.result as Array<{ id: string }>).map((message) => message.id);
      expect(ids).toContain('anchor-message');
    }
  });

  it('messages:around-client-id 二次压缩后仍需裁行 → 保留请求的 client anchor', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const messages = Array.from({ length: 6 }, (_, index) => ({
      agentMeta: { debugBlob: 'm'.repeat(480 * 1024) },
      clientId: index === 1 ? 'anchor-client' : `c${index}`,
      content: 'x',
      createdAt: new Date(Date.UTC(2026, 5, 23, 0, 0, index)).toISOString(),
      id: `m${index}`,
      role: 'assistant',
      sessionId: 's1',
    }));
    const big: InvokeResultPayload = { ok: true, result: messages };

    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        big,
        'local-db:messages:around-client-id',
        ['s1', 'anchor-client', { radius: 20 }],
      ),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const compact = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(invokeResultFrameBytes('ctrl-1', 'req-1', compact)).toBeLessThan(MAX_FRAME_BYTES);
    expect(compact.ok).toBe(true);
    if (compact.ok) {
      const clientIds = (compact.result as Array<{ clientId: string }>).map(
        (message) => message.clientId,
      );
      expect(clientIds).toContain('anchor-client');
    }
  });

  it('非消息页首发抛 PAYLOAD_TOO_LARGE → 重发紧凑 {ok:false} 错误结果(沿用原 code),不冒泡', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    const big: InvokeResultPayload = { ok: true, result: { huge: 'x' } };

    expect(() =>
      __testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'req-1', big, 'maker:get-session'),
    ).not.toThrow();

    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const second = sendInvokeResult.mock.calls[1];
    expect(second[0]).toBe('ctrl-1');
    expect(second[1]).toBe('req-1');
    expect(second[2]).toEqual({
      ok: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: expect.any(String) },
    });
  });

  it('紧凑错误结果也发不出去 → 仍不抛(只 log,彻底放弃)', () => {
    const sendInvokeResult = vi.fn().mockImplementation(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });
    expect(() =>
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-1',
        'req-1',
        { ok: true, result: {} },
        'x',
      ),
    ).not.toThrow();
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
  });

  it('正常结果 → 直发一次,不重试', () => {
    const sendInvokeResult = vi.fn();
    const client = mkClient({ sendInvokeResult });
    const ok: InvokeResultPayload = { ok: true, result: { a: 1 } };
    __testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'req-1', ok, 'x');
    expect(sendInvokeResult).toHaveBeenCalledTimes(1);
    expect(sendInvokeResult.mock.calls[0][2]).toBe(ok);
  });

  it('maker:provider:list 多运行时超大目录首发抛 PAYLOAD_TOO_LARGE → 剥离长描述后重发 ok:true 并保留全部模型', () => {
    const longDescription = 'General-purpose chat model for coding, reasoning, and tool calls. '.repeat(28);
    const makeModels = (count: number) => Array.from({ length: count }, (_, index) => ({
      id: `openrouter/model-${index}`,
      name: `Model ${index}`,
      defaultEnabled: true,
      contextWindow: 128_000,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      description: `Model ${index} — ${longDescription}`,
      officialDocs: 'https://openrouter.ai/models/example-docs-url-padding',
      selectedInterface: {
        profileId: 'chat-default',
        providerId: 'openrouter',
        revision: 'v1',
        api: 'openai-completions',
        wireModelId: `wire/model-${index}`,
        route: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat' },
        defaults: { description: longDescription },
        compatibility: ['openai-chat'],
        preferred: true,
      },
      availableInterfaces: [{
        profileId: 'chat-default',
        providerId: 'openrouter',
        revision: 'v1',
        api: 'openai-completions',
        wireModelId: `wire/model-${index}`,
        route: { baseUrl: 'https://openrouter.ai/api/v1', wireProtocol: 'openai-chat' },
        defaults: { description: longDescription },
        compatibility: ['openai-chat'],
        preferred: true,
      }],
    }));
    const catalog = {
      providers: [{
        id: 'openrouter',
        name: 'OpenRouter',
        connected: true,
        agents: ['claude-code', 'codex', 'pi'],
        models: {
          'claude-code': makeModels(450),
          codex: makeModels(450),
          pi: makeModels(450),
        },
      }],
    };
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeGreaterThan(MAX_FRAME_BYTES);
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });

    const outcome = __testing.sendInvokeResultSafe(
      client as never,
      'android-phone',
      'req-provider-list',
      { ok: true, result: catalog },
      'maker:provider:list',
      [],
    );

    expect(outcome).toBe(true);
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const resent = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(resent.ok).toBe(true);
    if (!resent.ok) return;
    const resentBytes = Buffer.byteLength(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: 'req-provider-list',
      dst: 'android-phone',
      payload: resent,
    }));
    expect(resentBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const providers = (resent.result as { providers: Array<{ models: Record<string, Array<Record<string, unknown>>> }> }).providers;
    expect(providers[0].models['claude-code']).toHaveLength(450);
    expect(providers[0].models.codex).toHaveLength(450);
    expect(providers[0].models.pi).toHaveLength(450);
    expect(providers[0].models.pi[0]).toMatchObject({
      id: 'openrouter/model-0',
      name: 'Model 0',
      contextWindow: 128_000,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    });
    expect(providers[0].models.pi[0]).not.toHaveProperty('description');
    expect(providers[0].models.pi[0]).not.toHaveProperty('officialDocs');
    expect((providers[0].models.pi[0].selectedInterface as Record<string, unknown>).wireModelId).toBe('wire/model-0');
    expect((providers[0].models.pi[0].selectedInterface as Record<string, unknown>).defaults).toEqual({});
  });

  it('maker:provider:list 一级去描述仍超 2 MiB 时 → 二级精简 availableInterfaces 等附属字段后重发 ok:true', () => {
    const interfaces = Array.from({ length: 6 }, (_, i) => ({
      profileId: `profile-${i}`,
      providerId: 'openrouter',
      revision: 'v1',
      api: 'openai-completions',
      wireModelId: `upstream/route-${i}`,
      route: { baseUrl: 'https://openrouter.ai/api/v1/extra-routing-path', wireProtocol: 'openai-chat' },
      defaults: {},
      compatibility: ['openai-chat', 'openai-responses'],
      preferred: i === 0,
    }));
    const models = Array.from({ length: 1200 }, (_, index) => ({
      id: `openrouter/deep-${index}`,
      name: `Deep ${index}`,
      defaultEnabled: true,
      contextWindow: 128_000,
      efforts: ['high'],
      defaultEffort: 'high',
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      modalities: { input: ['text', 'image'], output: ['text'] },
      selectedInterface: interfaces[0],
      availableInterfaces: interfaces,
    }));
    const catalog = {
      providers: [{ id: 'openrouter', name: 'OpenRouter', connected: true, agents: ['pi'], models: { pi: models } }],
    };
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeGreaterThan(MAX_FRAME_BYTES);
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });

    const outcome = __testing.sendInvokeResultSafe(
      client as never,
      'android-phone',
      'req-stage2-catalog',
      { ok: true, result: catalog },
      'maker:provider:list',
      [],
    );

    expect(outcome).toBe(true);
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const resent = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(resent.ok).toBe(true);
    if (!resent.ok) return;
    const providers = (resent.result as { providers: Array<{ models: { pi: Array<Record<string, unknown>> } }> }).providers;
    expect(providers[0].models.pi).toHaveLength(1200);
    expect(providers[0].models.pi[0]).not.toHaveProperty('availableInterfaces');
    expect(providers[0].models.pi[0]).not.toHaveProperty('cost');
    expect(providers[0].models.pi[0].modalities).toEqual({ input: ['text', 'image'], output: ['text'] });
    expect(providers[0].models.pi[0].selectedInterface).toEqual({
      profileId: 'profile-0',
      providerId: 'openrouter',
      api: 'openai-completions',
      wireModelId: 'upstream/route-0',
      defaults: {},
    });
  });

  it('maker:provider:list 二级精简保留媒体与对话模型 modalities，不把仅支持修图的 imageModels 放行到文生图路由', () => {
    const interfaces = Array.from({ length: 6 }, (_, i) => ({
      profileId: `profile-${i}`,
      providerId: 'media-relay',
      revision: 'v1',
      api: 'openai-completions',
      wireModelId: `upstream/route-${i}`,
      route: { baseUrl: 'https://media.example.com/v1/extra-routing-path', wireProtocol: 'openai-chat' },
      defaults: {},
      compatibility: ['openai-chat', 'openai-responses'],
      preferred: i === 0,
    }));
    const chatModels = Array.from({ length: 1200 }, (_, index) => ({
      id: `media-relay/chat-${index}`,
      name: `Chat ${index}`,
      defaultEnabled: true,
      contextWindow: 128_000,
      efforts: [],
      defaultEffort: null,
      modalities: { input: ['text'], output: ['text'] },
      selectedInterface: interfaces[0],
      availableInterfaces: interfaces,
    }));
    const rawProvider: ProviderView = {
      id: 'media-relay',
      name: 'Media Relay',
      source: 'user',
      connected: true,
      agents: ['pi'],
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://media.example.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-chat' } },
      models: { pi: chatModels as never },
      imageModels: [
        {
          id: 'media-relay/edit-only',
          name: 'Edit Only',
          mode: 'image_edit',
          modalities: { input: ['image'], output: ['image'] },
          defaultEnabled: true,
        },
        {
          id: 'media-relay/text-to-image',
          name: 'Text To Image',
          mode: 'image_generation',
          modalities: { input: ['text'], output: ['image'] },
          defaultEnabled: true,
        },
      ],
      videoModels: [
        {
          id: 'media-relay/i2v-only',
          name: 'Image To Video',
          mode: 'video_generation',
          modalities: { input: ['image'], output: ['video'] },
          defaultEnabled: true,
        },
      ],
      audioModels: [
        {
          id: 'media-relay/tts-only',
          name: 'TTS Only',
          mode: 'audio_speech',
          modalities: { input: ['text'], output: ['audio'] },
          defaultEnabled: true,
        },
      ],
    };
    const catalog = { providers: [rawProvider] };
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeGreaterThan(MAX_FRAME_BYTES);
    expect(providerGroupImageModelId(rawProvider, 'media-relay', 'media-relay/edit-only')).toBeUndefined();
    expect(providerGroupImageModelId(rawProvider, 'media-relay', 'media-relay/text-to-image')).toBe('media-relay/text-to-image');

    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });

    const outcome = __testing.sendInvokeResultSafe(
      client as never,
      'desktop-controller',
      'req-stage2-modalities',
      { ok: true, result: catalog },
      'maker:provider:list',
      [],
    );

    expect(outcome).toBe(true);
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const resent = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(resent.ok).toBe(true);
    if (!resent.ok) return;
    const resentBytes = Buffer.byteLength(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke-result',
      id: 'req-stage2-modalities',
      dst: 'desktop-controller',
      payload: resent,
    }));
    expect(resentBytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const compactedProvider = (resent.result as { providers: ProviderView[] }).providers[0]!;
    expect(compactedProvider.models.pi).toHaveLength(1200);
    expect(compactedProvider.models.pi?.[0]).not.toHaveProperty('availableInterfaces');
    expect(compactedProvider.models.pi?.[0]?.modalities).toEqual({ input: ['text'], output: ['text'] });
    expect(compactedProvider.imageModels?.map((item) => item.modalities)).toEqual([
      { input: ['image'], output: ['image'] },
      { input: ['text'], output: ['image'] },
    ]);
    expect(compactedProvider.videoModels?.[0]?.modalities).toEqual({ input: ['image'], output: ['video'] });
    expect(compactedProvider.audioModels?.[0]?.modalities).toEqual({ input: ['text'], output: ['audio'] });
    expect(providerGroupImageModelId(compactedProvider, 'media-relay', 'media-relay/edit-only')).toBeUndefined();
    expect(providerGroupImageModelId(compactedProvider, 'media-relay', 'media-relay/text-to-image')).toBe('media-relay/text-to-image');
  });

  it('maker:provider:list 二级精简保留 group 与最小 magpie discoveredSource，不破坏自定义别名筛选与能力组排除', () => {
    const interfaces = Array.from({ length: 6 }, (_, i) => ({
      profileId: `profile-${i}`,
      providerId: 'custom-relay',
      revision: 'v1',
      api: 'openai-completions',
      wireModelId: `upstream/route-${i}`,
      route: { baseUrl: 'https://relay.example.com/v1/extra-routing-path', wireProtocol: 'openai-chat' },
      defaults: {},
      compatibility: ['openai-chat', 'openai-responses'],
      preferred: i === 0,
    }));
    const verboseMagpieSource = {
      kind: 'magpie' as const,
      providerId: 'upstream-openai',
      label: 'Verbose Magpie Display Label '.repeat(20),
      discoveredName: 'Verbose Discovered Name',
      snapshotId: 'snap-12345',
    };
    const models = [
      {
        id: 'flux-image-x',
        name: 'Flux Chat Alias',
        group: 'custom:relay',
        defaultEnabled: true,
        contextWindow: 128_000,
        efforts: [],
        defaultEffort: null,
        discoveredSource: verboseMagpieSource,
        selectedInterface: interfaces[0],
        availableInterfaces: interfaces,
      },
      {
        id: 'myembeddingbot',
        name: 'Embedding Bot Chat Alias',
        group: 'custom:relay',
        defaultEnabled: true,
        contextWindow: 128_000,
        efforts: [],
        defaultEffort: null,
        selectedInterface: interfaces[0],
        availableInterfaces: interfaces,
      },
      {
        id: 'seedream-5',
        name: 'Non-Chat Capability Model',
        group: 'other',
        defaultEnabled: true,
        contextWindow: 128_000,
        efforts: [],
        defaultEffort: null,
        selectedInterface: interfaces[0],
        availableInterfaces: interfaces,
      },
      ...Array.from({ length: 1197 }, (_, index) => ({
        id: `relay/chat-${index}`,
        name: `Relay Chat ${index}`,
        group: 'custom:relay',
        defaultEnabled: true,
        contextWindow: 128_000,
        efforts: [],
        defaultEffort: null,
        selectedInterface: interfaces[0],
        availableInterfaces: interfaces,
      })),
    ];
    const catalog = {
      providers: [{
        id: 'custom-relay',
        name: 'Custom Relay',
        source: 'user',
        connected: true,
        agents: ['pi'],
        auth: { method: 'apiKey' },
        routing: { pi: { upstream: 'https://relay.example.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-chat' } },
        models: { pi: models },
      }],
    };
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeGreaterThan(MAX_FRAME_BYTES);
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });

    const outcome = __testing.sendInvokeResultSafe(
      client as never,
      'android-phone',
      'req-stage2-groups',
      { ok: true, result: catalog },
      'maker:provider:list',
      [],
    );

    expect(outcome).toBe(true);
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const resent = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(resent.ok).toBe(true);
    if (!resent.ok) return;
    const providers = (resent.result as { providers: ProviderView[] }).providers;
    const compacted = providers[0].models.pi ?? [];
    expect(compacted).toHaveLength(1200);
    expect(compacted[0]).not.toHaveProperty('availableInterfaces');
    expect(compacted[0].group).toBe('custom:relay');
    expect(compacted[0].discoveredSource).toEqual({ kind: 'magpie', providerId: 'upstream-openai' });
    expect(compacted[1].group).toBe('custom:relay');
    expect(compacted[2].group).toBe('other');
    expect(isAgentSelectableModel(compacted[0], { userProvider: true })).toBe(true);
    expect(isAgentSelectableModel(compacted[1], { userProvider: true })).toBe(true);
    expect(isAgentSelectableModel(compacted[2], { userProvider: true })).toBe(false);

    const entries = unifiedModelEntries({ providers });
    expect(entries).toHaveLength(1199);
    const fluxEntry = entries.find((entry) => entry.modelId === 'flux-image-x');
    expect(fluxEntry?.group).toBe('custom:relay');
    expect(fluxEntry?.enginePreferenceId).toBe(JSON.stringify(['magpie-route', 'flux-image-x']));
    expect(entries.some((entry) => entry.modelId === 'myembeddingbot')).toBe(true);
    expect(entries.some((entry) => entry.modelId === 'seedream-5')).toBe(false);
  });

  it('maker:model-catalog:read 代理 maker:provider:list 抛 PAYLOAD_TOO_LARGE → 触发同样目录压缩并重发 ok:true', () => {
    const longDescription = 'Catalog prose '.repeat(140);
    const models = Array.from({ length: 1200 }, (_, index) => ({
      id: `supplier/model-${index}`,
      name: `Supplier ${index}`,
      defaultEnabled: true,
      contextWindow: 64_000,
      efforts: [],
      defaultEffort: null,
      description: longDescription,
    }));
    const catalog = {
      providers: [{ id: 'supplier', name: 'Supplier', connected: true, agents: ['pi'], models: { pi: models } }],
    };
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });

    const outcome = __testing.sendInvokeResultSafe(
      client as never,
      'android-phone',
      'req-proxied-catalog',
      { ok: true, result: catalog },
      'maker:model-catalog:read',
      [{ op: 'read', agentDeviceId: 'supplier-pc', channel: 'maker:provider:list', args: [] }],
    );

    expect(outcome).toBe(true);
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    const resent = sendInvokeResult.mock.calls[1][2] as InvokeResultPayload;
    expect(resent.ok).toBe(true);
    if (!resent.ok) return;
    const providers = (resent.result as { providers: Array<{ models: { pi: Array<Record<string, unknown>> } }> }).providers;
    expect(providers[0].models.pi).toHaveLength(1200);
    expect(providers[0].models.pi[0]).not.toHaveProperty('description');
  });

  it('maker:provider:list 两级压缩后仍超 2 MiB 上限 → 回退为 PAYLOAD_TOO_LARGE 错误，不静默截断模型', () => {
    const models = Array.from({ length: 16_000 }, (_, index) => ({
      id: `massive/provider-model-identifier-with-long-name-${index}`,
      name: `Massive Provider Model Display Name ${index}`,
      defaultEnabled: true,
      contextWindow: 128_000,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    }));
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendInvokeResult });

    const outcome = __testing.sendInvokeResultSafe(
      client as never,
      'android-phone',
      'req-massive-catalog',
      { ok: true, result: { providers: [{ id: 'massive', connected: true, models: { pi: models } }] } },
      'maker:provider:list',
      [],
    );

    expect(outcome).toBe(true);
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    expect(sendInvokeResult.mock.calls[1][2]).toEqual({
      ok: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: expect.any(String) },
    });
  });
});

describe('[13] forwardPush — 转发失败 best-effort,不冒泡', () => {
  it('某控制端 sendPush 抛 PAYLOAD_TOO_LARGE → 不冒泡(本地广播不受影响)', () => {
    const sendPush = vi.fn().mockImplementation(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendPush });
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('ctrl-1', ['session:s1']);

    expect(() => __testing.forwardPush('maker:event', { sessionId: 's1' })).not.toThrow();
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it('maker:event 超大帧 → 裁剪实时 payload 后重试一次,不冒泡', () => {
    const sendPush = vi.fn().mockImplementationOnce(() => {
      throw tooLarge();
    });
    const client = mkClient({ sendPush });
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('ctrl-1', ['session:s1']);
    const huge = 'x'.repeat(220_000);

    expect(() =>
      __testing.forwardPush('maker:event', {
        sessionId: 's1',
        event: {
          type: 'tool_result_full',
          data: { fullText: huge },
        },
        resolvedContent: huge,
      }),
    ).not.toThrow();

    expect(sendPush).toHaveBeenCalledTimes(2);
    const compact = sendPush.mock.calls[1][2] as {
      event: { data: { fullText: string } };
      resolvedContent: string;
      __deviceLinkTruncated?: boolean;
    };
    expect(compact.event.data.fullText.length).toBeLessThan(huge.length);
    expect(compact.event.data.fullText).toContain('[device-link truncated]');
    expect(compact.resolvedContent).toBe('[device-link truncated]');
    expect(compact.__deviceLinkTruncated).toBe(true);
  });

  it('离线队列只记住原 topic 订阅者并按目标 topic 入队', () => {
    const sendPush = vi.fn();
    const client = mkClient({ sendPush });
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('ctrl-sessions', ['sessions']);
    subscriptions.subscribe('ctrl-s1', ['session:s1']);
    subscriptions.clearController('ctrl-sessions');
    subscriptions.clearController('ctrl-s1');
    subscriptions.subscribe('live-s1', ['session:s1']);
    __testing.setActiveClient(null);
    subscriptions.clearController('live-s1');
    __testing.setActiveClient(client as never);

    __testing.forwardPush('local-db:messages:created', { sessionId: 's1', id: 'm1' });
    expect(sendPush).not.toHaveBeenCalled();
    expect(__testing.queuedPushesFor('ctrl-sessions')).toEqual([]);
    expect(__testing.queuedPushesFor('ctrl-s1')).toEqual([
      {
        channel: 'local-db:messages:created',
        topic: 'session:s1',
        payload: { sessionId: 's1', id: 'm1' },
      },
    ]);
  });


  it('revoked link-open purges remembered routing and closes without accepting', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('ctrl-revoked', ['session:s1']);
    subscriptions.clearController('ctrl-revoked');
    __testing.forwardPush('local-db:messages:created', { sessionId: 's1', id: 'm1' });
    deviceLinkSettings.value.revokedControllers = ['ctrl-revoked'];

    __testing.handleLinkOpen(client as never, 'ctrl-revoked', 'open-1', undefined);

    expect(client.closeLink).toHaveBeenCalledWith('ctrl-revoked', 'revoked', 'inbound');
    expect(client.sendLinkAccept).not.toHaveBeenCalled();
    expect(__testing.queuedPushesFor('ctrl-revoked')).toEqual([]);
    expect(subscriptions.getKnownControllersForTopic('session:s1')).toEqual([]);
  });

  it('revoked 控制端反复 link-open 不重复 closeLink,但仍每次 purge 订阅', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    deviceLinkSettings.value.revokedControllers = ['ctrl-revoked'];

    __testing.handleLinkOpen(client as never, 'ctrl-revoked', 'open-1', undefined);
    subscriptions.subscribe('ctrl-revoked', ['session:s1']);
    __testing.handleLinkOpen(client as never, 'ctrl-revoked', 'open-2', undefined);
    __testing.handleLinkOpen(client as never, 'ctrl-revoked', 'open-3', undefined);

    expect(client.closeLink).toHaveBeenCalledTimes(1);
    expect(client.sendLinkAccept).not.toHaveBeenCalled();
    expect(subscriptions.getKnownControllersForTopic('session:s1')).toEqual([]);
  });

  it('legacy link-open restores wildcard behavior and replays wildcard backlog', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('ctrl-legacy', ['*']);
    subscriptions.clearController('ctrl-legacy');
    __testing.forwardPush('local-db:messages:created', { sessionId: 's1', id: 'm1' });

    __testing.handleLinkOpen(client as never, 'ctrl-legacy', 'open-1', undefined);

    expect(client.sendLinkAccept).toHaveBeenCalledTimes(1);
    expect(client.sendPush).toHaveBeenCalledWith(
      'ctrl-legacy',
      'local-db:messages:created',
      { sessionId: 's1', id: 'm1' },
    );
    expect(subscriptions.__testing.topicsOf('ctrl-legacy')).toEqual(['*']);
  });

  it('background link-open never installs the legacy wildcard or lights the controlled banner', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'ctrl-background', 'open-1', {
      controllerName: 'Desktop',
      protocolVersion: 1,
      appVersion: '1.0.0',
      capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
    });

    expect(client.sendLinkAccept).toHaveBeenCalledWith(
      'ctrl-background',
      'open-1',
      expect.objectContaining({
        capabilities: expect.arrayContaining([DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1]),
      }),
    );
    expect(subscriptions.__testing.topicsOf('ctrl-background')).toEqual([]);
    expect(subscriptions.getControlControllers()).toEqual([]);
    expect(subscriptions.getUpdateRelaunchControllers()).toEqual([]);
    __testing.forwardPush('local-db:messages:created', { sessionId: 's1', id: 'm1' });
    expect(client.sendPush).not.toHaveBeenCalled();

    const result = __testing.handleSubscriptionFrame('ctrl-background', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['session:s1'] }],
    });
    expect(result).toEqual({ ok: true, result: { ok: true } });
    __testing.forwardPush('local-db:messages:created', { sessionId: 's1', id: 'm1' });
    expect(client.sendPush).toHaveBeenCalledWith(
      'ctrl-background',
      'local-db:messages:created',
      { sessionId: 's1', id: 'm1' },
    );
  });

  it('remembered modern link-open waits for an explicit subscribe frame', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    subscriptions.subscribe(
      'ctrl-modern',
      ['session:s1'],
      'Desktop',
      [CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1],
    );
    subscriptions.clearController('ctrl-modern');
    __testing.forwardPush('local-db:messages:created', { sessionId: 's1', id: 'm1' });

    __testing.handleLinkOpen(client as never, 'ctrl-modern', 'open-1', {
      controllerName: 'Mobile',
      protocolVersion: 1,
      appVersion: '1.0.0',
      capabilities: [CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1],
    });

    expect(client.sendLinkAccept).toHaveBeenCalledTimes(1);
    expect(client.sendPush).not.toHaveBeenCalled();
    expect(subscriptions.__testing.topicsOf('ctrl-modern')).toEqual([]);
    expect(subscriptions.controllerSupports(
      'ctrl-modern',
      CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
    )).toBe(true);

    const result = __testing.handleSubscriptionFrame('ctrl-modern', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['session:s1'] }],
    });
    expect(result).toEqual({ ok: true, result: { ok: true } });
    expect(client.sendPush).toHaveBeenCalledWith(
      'ctrl-modern',
      'local-db:messages:created',
      { sessionId: 's1', id: 'm1' },
    );
  });
});


it('preserves structured NOT_FOUND only for the exact client ID read', async () => {
  const channel = 'local-db:messages:around-client-id';
  const error = createIpcError('NOT_FOUND', 'Message 不存在');
  const missing = vi.fn(async () => { throw error; });
  registry.register(channel, missing);
  registry.register('local-db:messages:around', missing);
  setRemoteBotSessionLookup(async () => 'ordinary');
  subscriptions.subscribe('ctrl-new', ['session:s1'], 'ctrl-new', [CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1]);
  try {
    expect(await runInvoke('ctrl-new', { channel, args: ['s1', 'm1'] }))
      .toEqual({ ok: false, error: { code: 'NOT_FOUND', message: error.message } });
    expect(await runInvoke('ctrl-old', { channel, args: ['s1', 'm1'] }))
      .toEqual({ ok: false, error: { code: 'IPC_ERROR', message: error.message } });
    expect(await runInvoke('ctrl-1', { channel: 'local-db:messages:around', args: ['s1', 'm1'] }))
      .toEqual({ ok: false, error: { code: 'IPC_ERROR', message: error.message } });
    expect(missing).toHaveBeenCalledTimes(3);
  } finally {
    setRemoteBotSessionLookup(null);
  }
});

describe('remote companion Session visibility at the device-link boundary', () => {
  it('returns the retirement result for a legacy cancel through the registered device invoke', async () => {
    const { handle, removeHandler } = ipcMain;
    installInvokeCapture();
    try {
      registerRetiredBotDelegationIpc();
      expect(await runInvoke('ctrl-1', { channel: 'maker:bot-delegation:cancel', args: ['delegation-id'] }))
        .toMatchObject({ ok: true, result: { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' } });
    } finally {
      registry.reset();
      ipcMain.handle = handle;
      ipcMain.removeHandler = removeHandler;
    }
  });

  it.each([
    ['local-db:sessions:get', ['s1']],
    ['local-db:messages:list', ['s1', {}]],
    ['local-db:messages:around', ['s1', 'm1']],
    ['local-db:messages:around-client-id', ['s1', 'm1']],
    ['maker:send', ['s1', { text: 'hello' }]],
    ['maker:steer', ['s1', 'hello']],
  ])('rejects %s before its local handler receives a hidden task', async (channel, args) => {
    const handler = vi.fn();
    registry.register(channel as string, handler);
    setRemoteBotSessionLookup(async (id) => id === 's1' ? 'hidden' : 'ordinary');
    expect(await runInvoke('ctrl-1', { channel, args } as never)).toMatchObject({ ok: false, error: { message: expect.stringContaining('[NOT_FOUND]') } });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['hidden', 'missing'] as const)('rejects a private thread when the viewer Bot is %s, using Bot identity rather than the opaque thread ID', async (access) => {
    const handler = vi.fn(() => ({ ok: true, thread: { messages: [{ content: 'private' }] } }));
    registry.register('maker:bot-direct-message-thread:get', handler);
    const lookup = vi.fn(async (id: string, kind?: RemoteSessionLookupKind) =>
      kind === 'bot' && id === 'viewer-bot' ? access : 'ordinary' as const);
    setRemoteBotSessionLookup(lookup);
    expect(await runInvoke('ctrl-1', { channel: 'maker:bot-direct-message-thread:get', args: ['opaque-thread', 'viewer-bot'] }))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining('[NOT_FOUND]') } });
    expect(handler).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledWith('viewer-bot', 'bot');
  });

  it('allows a visible private-thread viewer and rechecks that viewer before cached delivery', async () => {
    let hidden = false;
    setRemoteBotSessionLookup(async (id, kind) => kind === 'bot' && id === 'viewer-bot'
      ? hidden ? 'hidden' : 'visible' : 'ordinary');
    const handler = vi.fn(() => ({ ok: true, thread: { id: 'opaque-thread', messages: [{ content: 'private' }] } }));
    registry.register('maker:bot-direct-message-thread:get', handler);
    const client = mkClient();
    wireInboundDispatch(client as never);
    const frame = client.onFrame.mock.calls[0][0];
    const request = { v: PROTOCOL_VERSION, kind: 'invoke', src: 'ctrl-1', id: 'cached-thread', payload: { channel: 'maker:bot-direct-message-thread:get', args: ['opaque-thread', 'viewer-bot'] } };
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
    expect(client.sendInvokeResult.mock.calls[0][2]).toMatchObject({ ok: true, result: { ok: true } });
    hidden = true;
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(2));
    expect(client.sendInvokeResult.mock.calls[1][2]).toMatchObject({ ok: false, error: { message: expect.stringContaining('[NOT_FOUND]') } });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rechecks visibility after an in-flight read and filters active task discovery', async () => {
    let hidden = false;
    setRemoteBotSessionLookup(async () => hidden ? 'hidden' : 'visible');
    registry.register('local-db:sessions:get', () => { hidden = true; return { id: 's1' }; });
    expect(await runInvoke('ctrl-1', { channel: 'local-db:sessions:get', args: ['s1'] })).toMatchObject({ ok: false });
    registry.register('maker:list-active', () => [{ sessionId: 's1' }]);
    expect(await runInvoke('ctrl-1', { channel: 'maker:list-active', args: [] })).toEqual({ ok: true, result: [] });
  });

  it('checks buffered pushes at delivery and preserves peer order and failure isolation', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let hidden = false;
    setRemoteBotSessionLookup(async (id) => { await pending; return id === 's1' && hidden ? 'hidden' : 'visible'; });
    const client = mkClient({ sendPush: vi.fn((dst) => { if (dst === 'ctrl-1') throw new Error('peer gone'); }) });
    __testing.setActiveClient(client as never);
    for (const peer of ['ctrl-1', 'ctrl-2']) subscriptions.subscribe(peer, ['session:s1', 'session:s2']);
    __testing.forwardPush('maker:event', { sessionId: 's1', seq: 0 });
    __testing.forwardPush('maker:event', { sessionId: 's2', seq: 1 });
    __testing.forwardPush('maker:event', { sessionId: 's2', seq: 2 });
    hidden = true;
    finish();
    await vi.waitFor(() => expect(client.sendPush.mock.calls.filter(([dst]) => dst === 'ctrl-2')).toHaveLength(2));
    expect(client.sendPush.mock.calls.filter(([dst]) => dst === 'ctrl-2').map((call) => call[2])).toEqual([
      { sessionId: 's2', seq: 1 }, { sessionId: 's2', seq: 2 },
    ]);
    expect(client.sendPush.mock.calls.every((call) => call[2].sessionId !== 's1')).toBe(true);
  });

  it('shares one authorization read per fan-out and reads a queued push only when it reaches the head', async () => {
    let hidden = false;
    let release!: () => void;
    let gate: Promise<void> = Promise.resolve();
    const batch = vi.fn(async (ids: readonly string[]) => {
      const snapshot = hidden;
      await gate;
      return new Map(ids.map((id) => [id, snapshot ? 'hidden' as const : 'visible' as const]));
    });
    setRemoteBotSessionLookup(async () => { throw new Error('single lookup must not run'); }, batch);
    const client = mkClient();
    __testing.setActiveClient(client as never);
    const peers = ['ctrl-1', 'ctrl-2', 'ctrl-3'];
    for (const peer of peers) subscriptions.subscribe(peer, ['session:s1']);
    __testing.forwardPush('maker:event', { sessionId: 's1', seq: 0 });
    await vi.waitFor(() => expect(client.sendPush).toHaveBeenCalledTimes(3));
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith(['s1'], 'session');

    gate = new Promise<void>((resolve) => { release = resolve; });
    __testing.forwardPush('maker:event', { sessionId: 's1', seq: 2 });
    await vi.waitFor(() => expect(batch).toHaveBeenCalledTimes(2));
    __testing.forwardPush('maker:event', { sessionId: 's1', seq: 3 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(batch).toHaveBeenCalledTimes(2);
    hidden = true;
    release();
    await vi.waitFor(() => expect(batch.mock.calls.length).toBeGreaterThanOrEqual(3));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.sendPush.mock.calls.map((call) => call[2].seq).filter((seq) => seq >= 2)).toEqual([2, 2, 2]);
  });

  it('revalidates cached replies without repeating the local handler', async () => {
    let hidden = false;
    setRemoteBotSessionLookup(async () => hidden ? 'hidden' : 'visible');
    const handler = vi.fn(() => ({ id: 's1', source: 'bot', workingDir: '/workspace' }));
    registry.register('local-db:sessions:get', handler);
    const client = mkClient();
    wireInboundDispatch(client as never);
    const frame = client.onFrame.mock.calls[0][0];
    const request = { v: PROTOCOL_VERSION, kind: 'invoke', src: 'ctrl-1', id: 'cached-read', payload: { channel: 'local-db:sessions:get', args: ['s1'] } };
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
    expect(client.sendInvokeResult.mock.calls[0][2]).toMatchObject({ ok: true, result: { workingDir: '/workspace' } });
    hidden = true;
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(2));
    expect(client.sendInvokeResult.mock.calls[1][2]).toMatchObject({ ok: false, error: { message: expect.stringContaining('[NOT_FOUND]') } });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('replays a confirmed buddy deletion to its controller while the buddy is hidden', async () => {
    let hidden = false;
    setRemoteBotSessionLookup(async () => hidden ? 'hidden' : 'visible');
    const handler = vi.fn(() => {
      hidden = true;
      return botDeleteResponse('buddy', true);
    });
    registry.register(REMOTE_RESOURCE_INVOKE_CHANNEL, handler);
    const client = mkClient();
    wireInboundDispatch(client as never);
    const frame = client.onFrame.mock.calls[0][0];
    const request = {
      v: PROTOCOL_VERSION, kind: 'invoke', id: 'delete-buddy', src: 'ctrl-1',
      payload: { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
        collectionId: 'teammates', resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'buddy' },
      }] },
    };
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
    const first = client.sendInvokeResult.mock.calls[0][2];
    expect(first).toMatchObject({ ok: true, result: { effects: expect.arrayContaining([{ kind: 'refresh-collection', collectionId: 'teammates' }]) } });
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(2));
    expect(client.sendInvokeResult.mock.calls[1][2]).toEqual(first);
    frame({ ...request, src: 'ctrl-2' });
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(3));
    expect(client.sendInvokeResult.mock.calls[2][2]).toMatchObject({ ok: false, error: { message: expect.stringContaining('[NOT_FOUND]') } });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('revalidates a queued reply after the companion becomes hidden', async () => {
    const client = mkClient({ sendInvokeResult: vi.fn().mockImplementationOnce(() => { throw new DeviceLinkError('BACKPRESSURE', 'full'); }) });
    __testing.setActiveClient(client as never);
    __testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'queued-read', { ok: true, result: [{ content: 'private reply' }] }, 'local-db:messages:list', ['s1']);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    setRemoteBotSessionLookup(async () => 'hidden');
    __testing.flushRemoteInvokeResultOutbox();
    await vi.waitFor(() => expect(__testing.remoteInvokeResultOutboxSize()).toBe(0));
    expect(client.sendInvokeResult.mock.calls[1][2]).toMatchObject({ ok: false, error: { message: expect.stringContaining('[NOT_FOUND]') } });
  });

  it('drops pending authorization after the transport is replaced', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    setRemoteBotSessionLookup(async () => { await pending; return 'visible'; });
    const oldClient = mkClient();
    __testing.setActiveClient(oldClient as never);
    subscriptions.subscribe('ctrl-1', ['session:s1']);
    __testing.forwardPush('maker:event', { sessionId: 's1' });
    const newClient = mkClient();
    __testing.setActiveClient(newClient as never);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(oldClient.sendPush).not.toHaveBeenCalled();
    expect(newClient.sendPush).not.toHaveBeenCalled();
  });
});


describe('background database admission covers the complete remote list lifecycle', () => {
  it.each(['local-db:sessions:list', 'local-db:sessions:get-many', 'local-db:bots:list', 'maker:list-active', 'local-db:sessions:interrupted-pending', 'maker:remote-resources:list'])(
    'keeps %s handler and visibility checks in background admission', async (channel) => {
      const admissions: string[] = [];
      setRemoteBotSessionLookup(async () => {
        admissions.push(currentDbRpcAdmissionClass());
        return 'ordinary';
      });
      registry.register(channel, () => {
        admissions.push(currentDbRpcAdmissionClass());
        return channel === 'maker:remote-resources:list'
          ? { items: [{ ref: { id: 's1', kind: 'bot' } }] } : [{ id: 's1' }];
      });
      expect(await runInvoke('ctrl-1', { channel, args: ['s1'] })).toMatchObject({ ok: true });
      expect(admissions.length).toBeGreaterThanOrEqual(4);
      expect(new Set(admissions)).toEqual(new Set(['background']));
      expect(currentDbRpcAdmissionClass()).toBe('interactive');
    },
  );

  it('runs cross-device usage row reads under background admission', async () => {
    const admissions: string[] = [];
    registry.register('maker:usage:device-rows', () => {
      admissions.push(currentDbRpcAdmissionClass());
      return { format: 'usage-device-rows-v1', oversize: true };
    });
    expect(
      await runInvoke('ctrl-1', { channel: 'maker:usage:device-rows', args: [{ sinceDay: '2026-09-25' }] }),
    ).toMatchObject({ ok: true });
    expect(admissions).toEqual(['background']);
    expect(currentDbRpcAdmissionClass()).toBe('interactive');
  });

  it('keeps sending interactive while an unrelated background list is awaiting permission checks', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const admissions: string[] = [];
    setRemoteBotSessionLookup(async (id) => {
      if (id === 'listing') await pending;
      admissions.push(currentDbRpcAdmissionClass());
      return 'ordinary';
    });
    registry.register('local-db:sessions:list', () => []);
    registry.register('maker:send', () => { admissions.push(currentDbRpcAdmissionClass()); return {}; });
    const list = runInvoke('ctrl-1', { channel: 'local-db:sessions:list', args: ['listing'] });
    try {
      expect(await runInvoke('ctrl-2', { channel: 'maker:send', args: ['s1', { text: 'hello' }] })).toMatchObject({ ok: true });
      expect(new Set(admissions)).toEqual(new Set(['interactive']));
    } finally { finish(); await list; }
  });

  it.each([false, true])(
    'rechecks cached and backpressured lists using background admission and fresh visibility (catalog: %s)', async (catalog) => {
    const admissions: string[] = [];
    let hidden = false;
    setRemoteBotSessionLookup(async () => {
      admissions.push(currentDbRpcAdmissionClass());
      return hidden ? 'hidden' : 'ordinary';
    });
    const rows = [{ id: 's1', tags: [{ id: 'private', name: 'Private label' }] }];
      const args = catalog ? [20, 'active', { tagCatalog: 1 }] : [];
      const emptyResult = catalog
        ? { format: 'session-tag-catalog-v1', sessions: [], tags: [] }
        : [];
      const handler = vi.fn(() => rows);
    registry.register('local-db:sessions:list', handler);
    const client = mkClient();
    wireInboundDispatch(client as never);
    const frame = client.onFrame.mock.calls[0][0];
    const request = { v: PROTOCOL_VERSION, kind: 'invoke', src: 'ctrl-1', id: 'cached-list', payload: { channel: 'local-db:sessions:list', args },
      };
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
    admissions.length = 0;
    hidden = true;
    frame(request);
    await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(2));
    expect(client.sendInvokeResult.mock.calls[1][2]).toEqual({ ok: true, result: emptyResult });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(admissions.length).toBeGreaterThan(0);
    expect(new Set(admissions)).toEqual(new Set(['background']));

    admissions.length = 0;
    client.sendInvokeResult.mockImplementationOnce(() => { throw new DeviceLinkError('BACKPRESSURE', 'full'); });
    __testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'queued-list', { ok: true, result: rows }, 'local-db:sessions:list',
        args,
      );
    __testing.flushRemoteInvokeResultOutbox();
    await vi.waitFor(() => expect(__testing.remoteInvokeResultOutboxSize()).toBe(0));
    expect(client.sendInvokeResult.mock.calls.at(-1)![2]).toEqual({ ok: true, result: emptyResult,
      });
    expect(admissions.length).toBeGreaterThan(0);
    expect(new Set(admissions)).toEqual(new Set(['background']));
  },
  );
});


it.each(['local-db:sessions:list', 'local-db:sessions:get', 'local-db:sessions:interrupted-pending', 'maker:list-active'])('reports DB overload during %s replay as backpressure without sending unchecked data', async (channel) => {
  const client = mkClient({ sendInvokeResult: vi.fn().mockImplementationOnce(() => { throw new DeviceLinkError('BACKPRESSURE', 'full'); }) });
  __testing.setActiveClient(client as never);
  __testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'overloaded-list', { ok: true, result: [{ id: 'private' }] }, channel, ['s1']);
  setRemoteBotSessionLookup(async () => { throw new Error('db worker RPC queue overloaded: op="rawAll"'); });
  __testing.flushRemoteInvokeResultOutbox();
  await vi.waitFor(() => expect(__testing.remoteInvokeResultOutboxSize()).toBe(0));
  expect(client.sendInvokeResult.mock.calls.at(-1)![2]).toEqual({
    ok: false, error: { code: 'BACKPRESSURE', message: 'db worker RPC queue overloaded: op="rawAll"' },
  });
});

it.each(['maker:send', 'maker:input:enqueue', 'maker:remote-resources:list', 'maker:remote-resources:get', 'local-db:bots:list', 'local-db:bots:get'])(
  'never marks a completed %s as safely retryable when outbox authorization overloads', async (channel) => {
    const client = mkClient({ sendInvokeResult: vi.fn().mockImplementationOnce(() => { throw new DeviceLinkError('BACKPRESSURE', 'full'); }) });
    __testing.setActiveClient(client as never);
    __testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'completed-send', { ok: true, result: { privateReceipt: 'accepted' } }, channel, ['s1']);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    setRemoteBotSessionLookup(async () => { throw new Error('db worker RPC queue overloaded: op="rawAll"'); });
    __testing.flushRemoteInvokeResultOutbox();
    await vi.waitFor(() => expect(__testing.remoteInvokeResultOutboxSize()).toBe(0));
    expect(client.sendInvokeResult.mock.calls.at(-1)![2]).toEqual({
      ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' },
    });
  },
);

it('does not reexecute a cached send after authorization overloads and another controller stays usable', async () => {
  let overloaded = false;
  setRemoteBotSessionLookup(async (id) => {
    if (overloaded && id === 's1') throw new Error('db worker RPC queue overloaded: op="rawAll"');
    return 'ordinary';
  });
  const handler = vi.fn(() => ({ accepted: true }));
  registry.register('maker:send', handler);
  const client = mkClient();
  wireInboundDispatch(client as never);
  const frame = client.onFrame.mock.calls[0][0];
  const request = { v: PROTOCOL_VERSION, kind: 'invoke', src: 'ctrl-1', id: 'cached-send', payload: { channel: 'maker:send', args: ['s1', { text: 'hello' }] } };
  frame(request);
  await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
  expect(client.sendInvokeResult.mock.calls[0][2]).toMatchObject({ ok: true });
  overloaded = true;
  frame(request);
  await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(2));
  expect(client.sendInvokeResult.mock.calls[1][2]).toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
  expect(handler).toHaveBeenCalledTimes(1);
  frame({ ...request, src: 'ctrl-2', id: 'other-send', payload: { ...request.payload, args: ['s2', { text: 'other' }] } });
  await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(3));
  expect(client.sendInvokeResult.mock.calls[2]).toEqual(['ctrl-2', 'other-send', { ok: true, result: { accepted: true } }]);
  expect(handler).toHaveBeenCalledTimes(2);
  expect(client.closeLink).not.toHaveBeenCalled();
});

it.each(['maker:send', 'maker:input:enqueue', 'maker:remote-resources:list', 'maker:remote-resources:get', 'local-db:bots:list', 'local-db:bots:get'])('does not advertise retry after %s succeeds and post-handler authorization overloads', async (channel) => {
  const handler = vi.fn(() => ({ accepted: true }));
  registry.register(channel, handler);
  setRemoteBotSessionLookup(async () => {
    if (handler.mock.calls.length) throw new Error('db worker RPC queue overloaded: op="rawAll"');
    return 'ordinary';
  });
  expect(await runInvoke('ctrl-1', { channel, args: ['s1', { text: 'hello' }] })).toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
  expect(handler).toHaveBeenCalledTimes(1);
});

it.each(['local-db:sessions:list', 'local-db:sessions:get', 'local-db:sessions:interrupted-pending', 'maker:list-active'])(
  'keeps completed %s reads retryable after post-handler authorization overloads', async (channel) => {
    const handler = vi.fn(() => []);
    registry.register(channel, handler);
    setRemoteBotSessionLookup(async () => {
      if (handler.mock.calls.length) throw new Error('db worker RPC queue overloaded: op="rawAll"');
      return 'ordinary';
    });
    expect(await runInvoke('ctrl-1', { channel, args: ['s1'] })).toMatchObject({ ok: false, error: { code: 'BACKPRESSURE' } });
    expect(handler).toHaveBeenCalledTimes(1);
  },
);

it('keeps pre-handler overload safely retryable without executing the mutation', async () => {
  const handler = vi.fn();
  registry.register('maker:send', handler);
  setRemoteBotSessionLookup(async () => { throw new Error('db worker RPC queue overloaded: op="rawAll"'); });
  expect(await runInvoke('ctrl-1', { channel: 'maker:send', args: ['s1', { text: 'hello' }] })).toMatchObject({ ok: false, error: { code: 'BACKPRESSURE' } });
  expect(handler).not.toHaveBeenCalled();
});

it('isolates an unresponsive peer with an overloaded mutation replay from another peer', async () => {
  const client = mkClient({ sendInvokeResult: vi.fn((dst) => {
    if (dst === 'ctrl-1') throw new DeviceLinkError('BACKPRESSURE', 'peer stopped acknowledging');
  }) });
  wireInboundDispatch(client as never);
  __testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'completed-send', { ok: true, result: { accepted: true } }, 'maker:send', ['s1']);
  setRemoteBotSessionLookup(async (id) => {
    if (id === 's1') throw new Error('db worker RPC queue overloaded: op="rawAll"');
    return 'ordinary';
  });
  const handler = vi.fn(() => ({ accepted: true }));
  registry.register('maker:send', handler);
  __testing.flushRemoteInvokeResultOutbox();
  client.onFrame.mock.calls[0][0]({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'ctrl-2', id: 'other-send', payload: { channel: 'maker:send', args: ['s2', { text: 'other' }] } });
  await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledWith('ctrl-2', 'other-send', { ok: true, result: { accepted: true } }));
  expect(client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'ctrl-1').at(-1)![2]).toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
  expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(client.closeLink).not.toHaveBeenCalled();
});

it('lets a controller fall back to individual reads when a detail batch exceeds the frame budget', () => {
  const client = mkClient();
  client.sendInvokeResult.mockImplementationOnce(() => { throw tooLarge(); });
  expect(__testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'batch',
    { ok: true, result: [{ id: 'large' }] }, 'local-db:sessions:get-many')).toBe(true);
  expect(client.sendInvokeResult).toHaveBeenLastCalledWith('ctrl-1', 'batch', {
    ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] REMOTE_SESSION_BATCH_TOO_LARGE' },
  });
});

it('lets a controller fall back to paged history when a nav-index response exceeds the frame budget', () => {
  const client = mkClient();
  client.sendInvokeResult.mockImplementationOnce(() => { throw tooLarge(); });
  expect(__testing.sendInvokeResultSafe(client as never, 'ctrl-1', 'nav',
    { ok: true, result: [{ id: 'large-nav' }] }, 'local-db:messages:nav-index')).toBe(true);
  expect(client.sendInvokeResult).toHaveBeenLastCalledWith('ctrl-1', 'nav', {
    ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] REMOTE_NAV_INDEX_TOO_LARGE' },
  });
});


describe('remote recorded-turn actions', () => {
  const channel = 'maker:turn-change-set:apply';
  it('uses the shared action without dispatching a synthetic renderer event', async () => {
    const localHandler = vi.fn(() => { throw new Error('untrusted renderer'); });
    registry.register(channel, localHandler);
    const action = vi.fn(async (_session, _id, _action, assertAccess) => {
      await assertAccess();
      return { changed: true };
    });
    setRemoteTurnChangeAction(action);
    expect(await runInvoke('ctrl', { channel, args: ['s1', 'change-1', 'undo'] }))
      .toMatchObject({ ok: true, result: { changed: true } });
    expect(action).toHaveBeenCalledWith('s1', 'change-1', 'undo', expect.any(Function));
    expect(localHandler).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'revoked', 'hidden'] as const)('rechecks %s access before the write', async (reason) => {
    let hidden = false;
    setRemoteBotSessionLookup(async () => hidden ? 'hidden' : 'ordinary');
    const write = vi.fn();
    setRemoteTurnChangeAction(async (_session, _id, _action, assertAccess) => {
      if (reason === 'disabled') deviceLinkSettings.value.remoteControlEnabled = false;
      if (reason === 'revoked') deviceLinkSettings.value.revokedControllers = ['ctrl'];
      if (reason === 'hidden') hidden = true;
      await assertAccess();
      write();
    });
    expect(await runInvoke('ctrl', { channel, args: ['s1', 'change-1', 'undo'] }))
      .toMatchObject({ ok: false });
    expect(write).not.toHaveBeenCalled();
  });
});

it('compacts rich answer history into a complete replayable snapshot instead of cutting its JSON', () => {
  const sendInvokeResult = vi.fn().mockImplementationOnce(() => { throw tooLarge(); });
  const client = mkClient({ sendInvokeResult });
  const ops = [JSON.stringify({ seq: 1, op: 'create', id: 'text', kind: 'text', props: { text: 'Initial' } })];
  for (let seq = 2; seq <= 80; seq++) ops.push(JSON.stringify({ seq, op: 'patch', id: 'text', props: { text: '中'.repeat(600) + seq } }));
  const content = '```cindy-ui\n' + ops.join('\n') + '\n```';
  __testing.sendInvokeResultSafe(client as never, 'mobile', 'rich-history', { ok: true, result: [{ id: 'rich', role: 'assistant', content }] }, 'local-db:messages:list');
  expect(sendInvokeResult).toHaveBeenCalledTimes(2);
  const result = sendInvokeResult.mock.calls[1][2].result[0].content;
  expect(result).toContain('```cindy-ui\n');
  const operation = JSON.parse(result.split('\n')[1]);
  expect(operation).toMatchObject({ seq: 1, op: 'create', id: 'text', props: { text: '中'.repeat(600) + '80' } });
  expect(result.endsWith('\n```\n')).toBe(true);
  expect(encodedByteLength(result)).toBeLessThan(128 * 1024);
});

describe('history delta bases follow the Host closing a controller', () => {
  it('drops a controller closed on purpose, and every controller on logout', () => {
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://memory.invalid/device-link', getToken: async () => 'test-token',
      getHello: () => ({ deviceName: 'host', platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false }),
      createWebSocket: () => { throw new Error('not started'); },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const off = wireInboundDispatch(client);
    const page = { version: 1 as const, hasMore: false, nextCursor: null,
      items: [{ type: 'messages' as const, key: 'c1', messages: [{ id: 'm1', clientId: 'c1', role: 'user', content: 'hi', createdAt: '2026-11-11T00:00:00.000Z' }] }] };
    const shape = { keys: ['c1'], fingerprints: ['fp-c1'], running: new Map<string, string>() };
    const read = (controller: string, base?: string) => {
      const result = encodeHistoryViewDelta(controller, 'release-s', 'true:true', { version: 1, ...(base ? { base } : {}) }, page, shape);
      return { same: result.items[0].type === ('same' as string), token: result.historyDelta!.token! };
    };
    try {
      const a = read('release-ctrl-a').token;
      const b = read('release-ctrl-b').token;
      client.closeLink('release-ctrl-a', 'transport-timeout', 'inbound');
      client.closeLink('release-ctrl-a', 'user', 'outbound');
      expect(read('release-ctrl-a', a).same).toBe(true);

      client.closeLink('release-ctrl-a', 'revoked', 'inbound');
      const reread = read('release-ctrl-a', a);
      expect(reread.same).toBe(false);
      expect(read('release-ctrl-b', b).same).toBe(true);
      expect(read('release-ctrl-a', reread.token).same).toBe(true);

      const left = read('release-ctrl-left').token;
      dropAllControllers(client, 'shutdown');
      expect(read('release-ctrl-left', left).same).toBe(false);
      expect(read('release-ctrl-b', b).same).toBe(false);
    } finally {
      off();
      client.stop();
    }
  });
});

describe('modern link-open and viewing vs executing controller activity', () => {
  it('modern topic-capable controller opening without BACKGROUND_LINK_V1 does not install legacy wildcard', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'mac-studio-3', 'open-1', {
      controllerName: 'Dash Mac Studio (3)',
      protocolVersion: PROTOCOL_VERSION,
      appVersion: '0.1.155',
      capabilities: [CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1],
    });

    expect(subscriptions.__testing.topicsOf('mac-studio-3')).toEqual([]);
    expect(getActiveControllers()).toEqual([]);

    expect(__testing.handleSubscriptionFrame('mac-studio-3', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['sessions'], controllerName: 'Dash Mac Studio (3)' }],
    })).toEqual({ ok: true, result: { ok: true } });
    expect(getActiveControllers()).toEqual([]);
  });

  it('distinguishes viewing a session from executing a remote-dispatched command until the turn ends', async () => {
    vi.useFakeTimers();
    const client = mkClient();
    __testing.setActiveClient(client as never);
    let resolveEnqueue!: (value: unknown) => void;
    registry.register('maker:input:enqueue', () => new Promise((resolve) => { resolveEnqueue = resolve; }));
    registry.register('local-db:messages:list', () => []);
    try {
      __testing.handleSubscriptionFrame('mac-3', {
        channel: DL_SUBSCRIBE_CHANNEL,
        args: [{ topics: ['session:s-1'], controllerName: 'Mac Studio (3)' }],
      });
      await expect(runInvoke('mac-3', { channel: 'local-db:messages:list', args: ['s-1'] }))
        .resolves.toMatchObject({ ok: true });
      expect(getActiveControllers()).toEqual([{ deviceId: 'mac-3', name: 'Mac Studio (3)' }]);

      const pending = runInvoke('mac-3', {
        channel: 'maker:input:enqueue',
        args: ['s-1', { text: 'run tests' }],
      });
      expect(getActiveControllers()).toEqual([
        { deviceId: 'mac-3', name: 'Mac Studio (3)', activity: 'executing' },
      ]);

      resolveEnqueue({ ok: true });
      await expect(pending).resolves.toMatchObject({ ok: true });
      __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-1', phase: 'running' });
      __testing.handleSubscriptionFrame('mac-3', {
        channel: DL_UNSUBSCRIBE_CHANNEL,
        args: [{ topics: ['session:s-1'] }],
      });
      expect(getActiveControllers()).toEqual([
        { deviceId: 'mac-3', name: 'Mac Studio (3)', activity: 'executing' },
      ]);

      __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-1', phase: 'completed' });
      expect(getActiveControllers()).toEqual([]);

      registry.register('maker:input:resume', () => ({ ok: true }));
      await expect(runInvoke('mac-3', { channel: 'maker:input:resume', args: ['s-idle'] }))
        .resolves.toMatchObject({ ok: true });
      expect(getActiveControllers()).toEqual([
        { deviceId: 'mac-3', name: 'Mac Studio (3)', activity: 'executing' },
      ]);
      vi.advanceTimersByTime(15_000);
      expect(getActiveControllers()).toEqual([]);

      registry.register('maker:send', () => {
        __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-fast', phase: 'running' });
        __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-fast', phase: 'completed' });
        return { ok: true };
      });
      await expect(runInvoke('mac-3', { channel: 'maker:send', args: ['s-fast', 'ping'] }))
        .resolves.toMatchObject({ ok: true });
      expect(getActiveControllers()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { isTerminal: false },
    { willRetry: true },
  ])('keeps the remote controller executing through a retryable error (%j)', async (retryFlags) => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    registry.register('maker:input:enqueue', () => ({ ok: true }));
    const executing = [{ deviceId: 'mac-3', name: 'mac-3', activity: 'executing' }];

    await expect(runInvoke('mac-3', {
      channel: 'maker:input:enqueue',
      args: ['s-retry', { text: 'run tests' }],
    })).resolves.toMatchObject({ ok: true });
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-retry', phase: 'running' });
    __testing.forwardPush('maker:event', {
      sessionId: 's-retry',
      event: { type: 'error', data: { message: 'retrying', ...retryFlags } },
    });
    expect(getActiveControllers()).toEqual(executing);
    expect(getUpdateRelaunchControllers()).toEqual(executing);

    __testing.forwardPush('maker:event', {
      sessionId: 's-retry',
      event: { type: 'error', data: { message: 'retry attempts exhausted' } },
    });
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
  });

  it.each([false, true])('restores remote execution after a local interaction response (wait before invoke returns: %s)', async (waitBeforeReturn) => {
    vi.useFakeTimers();
    try {
      __testing.setActiveClient(mkClient() as never);
      const sessionId = 's-interaction';
      const deviceId = 'mac-3';
      const controller = { deviceId, name: deviceId };
      const activity = (phase: string) => __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase });
      __testing.handleSubscriptionFrame(deviceId, {
        channel: DL_SUBSCRIBE_CHANNEL,
        args: [{ topics: [`session:${sessionId}`], controllerName: deviceId }],
      });
      registry.register('maker:input:enqueue', () => {
        activity('running');
        if (waitBeforeReturn) activity('needs-interaction');
        return { ok: true };
      });
      await expect(runInvoke(deviceId, { channel: 'maker:input:enqueue', args: [sessionId, { text: 'run tests' }] }))
        .resolves.toMatchObject({ ok: true });
      if (!waitBeforeReturn) activity('needs-interaction');
      expect(getActiveControllers()).toEqual([controller]);
      __testing.forwardPush('maker:event', { sessionId, event: { type: 'status', data: { isRunning: true } } });
      expect(getActiveControllers()).toEqual([controller]);
      __testing.handleSubscriptionFrame(deviceId, {
        channel: DL_UNSUBSCRIBE_CHANNEL,
        args: [{ topics: [`session:${sessionId}`] }],
      });
      vi.advanceTimersByTime(15_001);
      expect(getActiveControllers()).toEqual([]);

      activity('running');
      const executing = [{ ...controller, activity: 'executing' }];
      expect(getActiveControllers()).toEqual(executing);
      expect(getUpdateRelaunchControllers()).toEqual(executing);

      activity('needs-interaction');
      activity('completed');
      activity('running');
      expect(getActiveControllers()).toEqual([]);
      expect(getUpdateRelaunchControllers()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps execution through both continuation markers and late background events until product completion', async () => {
    __testing.setActiveClient(mkClient() as never);
    const sessionId = 's-continuation';
    registry.register('maker:input:enqueue', () => ({ ok: true }));
    await expect(runInvoke('mac-3', { channel: 'maker:input:enqueue', args: [sessionId, { text: 'run tests' }] }))
      .resolves.toMatchObject({ ok: true });
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });
    const executing = [{ deviceId: 'mac-3', name: 'mac-3', activity: 'executing' }];
    for (const event of [
      { type: 'status', data: { isRunning: false }, turnContinuationId: 0 },
      { type: 'done', turnContinuationId: 0 },
      { type: 'status', data: { isRunning: false }, turnScope: 'background' },
      { type: 'done', turnScope: 'background' },
      { type: 'error', turnScope: 'background', data: { message: 'previous turn failed' } },
    ]) {
      __testing.forwardPush('maker:event', { sessionId, event });
      expect(getActiveControllers()).toEqual(executing);
      expect(getUpdateRelaunchControllers()).toEqual(executing);
    }
    __testing.forwardPush('maker:event', { sessionId, event: { type: 'done' } });
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
  });

  it('leaves out the open task view of the computer that asked for the update, but not its remote desktop', () => {
    __testing.setActiveClient(mkClient() as never);
    for (const deviceId of ['studio', 'laptop']) {
      __testing.handleSubscriptionFrame(deviceId, {
        channel: DL_SUBSCRIBE_CHANNEL,
        args: [{ topics: ['session:s-open'], controllerName: deviceId }],
      });
    }
    expect(getUpdateRelaunchControllers()).toHaveLength(2);
    expect(getUpdateRelaunchControllers('studio')).toEqual([{ deviceId: 'laptop', name: 'laptop' }]);

    setRemoteDesktopSessionActivity({ peer: 'studio', controlling: false });
    expect(getUpdateRelaunchControllers('studio').map(({ deviceId }) => deviceId).sort()).toEqual(['laptop', 'studio']);
    setRemoteDesktopSessionActivity(null);
  });

  it('tracks remote desktop viewing vs active control separately and protects remote desktop from idle relaunch', () => {
    setRemoteDesktopSessionActivity({ peer: 'mac-rd', controlling: false });
    expect(getActiveControllers()).toEqual([{ deviceId: 'mac-rd', name: 'mac-rd' }]);
    expect(getUpdateRelaunchControllers()).toEqual([{ deviceId: 'mac-rd', name: 'mac-rd' }]);

    setRemoteDesktopSessionActivity({ peer: 'mac-rd', controlling: true });
    expect(getActiveControllers()).toEqual([
      { deviceId: 'mac-rd', name: 'mac-rd', activity: 'executing' },
    ]);
    expect(getUpdateRelaunchControllers()).toEqual([
      { deviceId: 'mac-rd', name: 'mac-rd', activity: 'executing' },
    ]);

    setRemoteDesktopSessionActivity(null);
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
  });

  it.each([
    { name: 'goal clear', channel: 'maker:goal:clear', args: ['s-control'], result: undefined },
    { name: 'goal pause', channel: 'maker:goal:pause', args: ['s-control'], result: undefined },
    {
      name: 'handoff execution pause',
      channel: DL_SESSION_HANDOFF_CHANNEL,
      args: [{ action: 'control-session', sessionId: 's-control', control: { action: 'pause' } }],
      result: { ok: true, result: { executionPaused: true, queuePaused: true } },
    },
    {
      name: 'handoff graceful stop',
      channel: DL_SESSION_HANDOFF_CHANNEL,
      args: [{ action: 'stop-turn', sessionId: 's-control' }],
      result: { ok: true, status: 'waiting-for-safe-point', turnGeneration: 1 },
    },
  ])('keeps a running remote turn after $name until its terminal event', async ({ channel, args, result }) => {
    __testing.setActiveClient(mkClient() as never);
    registry.register('maker:send', () => ({ ok: true }));
    registry.register(channel, () => result);
    const deviceId = 'mac-3';
    const sessionId = 's-control';
    const executing = [{ deviceId, name: deviceId, activity: 'executing' }];

    await expect(runInvoke(deviceId, { channel: 'maker:send', args: [sessionId, 'hi'] }))
      .resolves.toMatchObject({ ok: true });
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });

    await expect(runInvoke(deviceId, { channel, args })).resolves.toMatchObject({ ok: true });
    expect(getActiveControllers()).toEqual(executing);
    expect(getUpdateRelaunchControllers()).toEqual(executing);

    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'completed' });
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
  });

  it.each(['maker:input:enqueue', 'maker:input:steer'])('tracks the next remote input from %s separately from the current turn', async (channel) => {
    __testing.setActiveClient(mkClient() as never);
    const sessionId = 's-queue';
    const input = { clientId: 'next-input', text: 'next' };
    let sequence = 0;
    const project = (pendingQueue: Array<typeof input>, dispatchClientId: string | null) => {
      const projection = { sessionId, pendingQueue, queueSnapshot: { host: 'host', sequence: ++sequence, dispatchClientId } };
      __testing.forwardPush('maker:input:projection', projection);
      return projection;
    };
    registry.register('maker:send', () => ({ ok: true }));
    registry.register(channel, () => {
      const projection = project([input], null);
      return channel === 'maker:input:enqueue' ? projection : true;
    });

    await expect(runInvoke('mac-3', { channel: 'maker:send', args: [sessionId, 'first'] }))
      .resolves.toMatchObject({ ok: true });
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });
    await expect(runInvoke('mac-4', { channel, args: [sessionId, input] }))
      .resolves.toMatchObject({ ok: true });
    expect(getUpdateRelaunchControllers()).toEqual([{ deviceId: 'mac-3', name: 'mac-3', activity: 'executing' }]);

    __testing.forwardPush('maker:event', { sessionId, event: { type: 'done' } });
    expect(getUpdateRelaunchControllers()).toEqual([]);

    project([], input.clientId);
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'completed' });
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });
    const executing = [{ deviceId: 'mac-4', name: 'mac-4', activity: 'executing' }];
    expect(getActiveControllers()).toEqual(executing);
    expect(getUpdateRelaunchControllers()).toEqual(executing);

    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'needs-interaction' });
    expect(getUpdateRelaunchControllers()).toEqual([]);
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });
    expect(getUpdateRelaunchControllers()).toEqual(executing);
    project([], null);
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
  });

  it('does not restore a withdrawn remote input when a stale enqueue reply arrives', async () => {
    __testing.setActiveClient(mkClient() as never);
    const sessionId = 's-withdrawn';
    const input = { clientId: 'removed-input', text: 'do not run' };
    registry.register('maker:input:enqueue', () => {
      const accepted = { sessionId, pendingQueue: [input], queueSnapshot: { host: 'host', sequence: 1, dispatchClientId: null } };
      __testing.forwardPush('maker:input:projection', accepted);
      __testing.forwardPush('maker:input:projection', {
        ...accepted, pendingQueue: [], queueSnapshot: { ...accepted.queueSnapshot, sequence: 2 },
      });
      return accepted;
    });

    await expect(runInvoke('mac-3', { channel: 'maker:input:enqueue', args: [sessionId, input] }))
      .resolves.toMatchObject({ ok: true });
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
  });

  it('tracks maker:review:start via reviewerSessionId and ignores read-only session handoff probes', async () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    registry.register('maker:review:start', () => ({ ok: true, runId: 'r-1', reviewerSessionId: 'rev-s1' }));
    registry.register(DL_SESSION_HANDOFF_CHANNEL, () => ({ ok: true, valid: true }));

    await expect(runInvoke('mac-3', {
      channel: DL_SESSION_HANDOFF_CHANNEL,
      args: [{ action: 'validate-task-action', targetSessionId: 's-1', receiptId: 'rcpt-1' }],
    })).resolves.toMatchObject({ ok: true });
    expect(getActiveControllers()).toEqual([]);

    await expect(runInvoke('mac-3', {
      channel: 'maker:review:start',
      args: [{ workingDir: '/tmp/repo' }],
    })).resolves.toMatchObject({ ok: true });
    expect(getActiveControllers()).toEqual([
      { deviceId: 'mac-3', name: 'mac-3', activity: 'executing' },
    ]);
    __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, { sessionId: 'rev-s1', phase: 'completed' });
    expect(getActiveControllers()).toEqual([]);
  });
});
