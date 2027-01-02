import { holdError, releaseFailure } from './agent/profile-hold.ts';
import { createHostSessionUpdate } from './agent/session-update.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { register as registerTsRequire } from 'tsx/cjs/api';
import WebSocket, { WebSocketServer } from 'ws';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import {
  DL_TELEGRAM_SET_ONLINE_CHANNEL, DL_TELEGRAM_STATUS_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION,
  REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, SSH_ACCESS_CHANNEL, SSH_TUNNEL_CHANNEL, WEB_TUNNEL_CHANNEL, WOL_WAKE_CHANNEL, botGroupViewTopic,
} from '@cindy/device-link';
import { BOT_SETTINGS_ACTION_ID, BOT_SETTINGS_PROTOCOL_VERSION } from '../../desktop/src/shared/botRemoteSettings.ts';
import { CLOUD_IM_SETTINGS_CHANNEL } from '../../desktop/src/shared/cloudImSettings.ts';
import { DeviceLinkClient, DeviceLinkError, PROTOCOL_VERSION, FILE_PEER_CHANNEL, REMOTE_AGENT_CHANNEL, REMOTE_DESKTOP_CHANNEL,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1, CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DL_HISTORY_MESSAGES_CHANNEL, DL_HISTORY_QUERY_CHANNEL, DL_SESSION_HANDOFF_CHANNEL, ORCA_REMOTE_WORKER_MODELS_CHANNEL, PROVIDER_GROUP_CHANGED_CHANNEL,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1, SESSION_DELETE_STATUS_CHANNEL,
  ORCA_REMOTE_WORKER_CAPS_CHANNEL, MACHINE_STATUS_CHANNEL, parseMachineStatus,
  RECENT_WORKDIRS_CHANGED_CHANNEL, COMPOSER_DRAFT_CHANGED_CHANNEL, COMPOSER_DRAFT_NEW_SESSION_KEY,
  PROVIDER_SHARE_RELAY_CAPABILITY, isProviderSharePeer, providerShareGuestPeer, providerShareHostPeer, PLUGIN_OAUTH_CHANNEL, SESSION_ACTIVITY_CHANNEL, TASK_ACTIVITY_SNAPSHOT,
  SHARED_TASK_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { parseTransportPayload } from '../../../packages/device-link/src/transport.ts';
import { isRemoteSubagentControlUpdateRequired } from '@cindy/maker-shared/agent-task';
import { controlPiSubagent } from '../../mobile/src/device-link/piSubagentControl.ts';
import { AgentNetWorkerSocket } from '@cindy/agent-net';
import { createSchedulerMcpServer } from '@cindy/mcps';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { readDeviceLinkInvokeSourceDevice, readDeviceLinkModelSelectionOrigin } from '../../desktop/src/main/device-link/invoke-context.ts';
import { updateTrustedWolProxyMapForAccount } from '../../desktop/src/main/device-link/wolServiceCore.ts';
import { setRemoteBotSessionLookup } from '../../desktop/src/main/device-link/remoteBotSessionBoundary.ts';
import { readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch } from '../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.ts';
import { setSharedTaskDispatchHost } from '../../desktop/src/main/device-link/sharedTaskDispatch.ts';
import { getOfficialAgentNetPeerBase, parseAgentNetUdpPort } from '../../desktop/src/main/device-link/agentNetStunDiscovery.ts';
import { hasAgentNetRuntimeAssets } from './runtime-layout.mjs';
import { createSessionPreferenceWriter } from '../../desktop/src/main/maker-ipc/sessionModelPreferenceCore.ts';
import { getRemoteControlAccountForSession } from '../../desktop/src/main/device-link/settings-store.ts';
import { createHostDeviceLink, HOST_DISPATCH_PORTS_WHILE_HELD } from './device-link.ts';
import { createHostBuiltinRemoteHosting } from './agent/remote-agent-builtin-hosting.ts';
import { createHostPiKernelProvider } from './agent/pi-kernel.ts';
import { createHostCompanionEntry } from './agent/companion-entry.ts';
import { createHostGroupEntry } from './agent/group-entry.ts';
import { BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { createHostPiSubagentControl } from './agent/pi-subagent-control.ts';
import { createHostSessionHandoff } from './agent/session-handoff.ts';
import { createHostSessionControl } from './agent/session-control.ts';
import { hostScheduleGapMessage } from './agent/hostScheduleGapCore.ts';
import { createInteractionBroker } from './agent/interactions.mjs';
import { GhostGrantConfirmBridge } from '../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.ts';
import { GhostSetupInteractionBridge } from '../../desktop/src/main/cindy-brain/ghostSetupInteractionBridge.ts';
import { MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.ts';
import { createInputQueue } from './agent/input-queue.mjs';
import { createHostScheduler } from './agent/scheduler.ts';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from './agent/working-directory.ts';
import { createHostScheduleAgentLocation } from './agent/scheduler-agent-location.ts';
import scheduleUnsupportedReceipts from './test-support/schedule-unsupported-receipts.json' with { type: 'json' };
import { createIpcError } from '../../desktop/src/shared/ipc-errors.ts';
import { createMainI18n } from '../../desktop/src/main/i18n.ts';
import { bindHostUiText } from './ui-text.ts';
import { configureUiText } from '../../desktop/src/main/uiText.ts';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.ts';
import { readChatHistoryMessages } from '../../desktop/src/main/mcp-integrations/remoteChatHistory.ts';
import { createRemoteSessionHandoff } from '../../desktop/src/main/mcp-integrations/sessionHandoffRemote.ts';
import { createRemoteSessionControl } from '../../desktop/src/main/mcp-integrations/sessionControlRemote.ts';
import { createSchedulerRemoteDeps } from '../../desktop/src/main/mcp-integrations/schedulerDevices.ts';
import { validateRemoteTaskActionReceipt, verifyTaskActionReceiptRemotely } from '../../desktop/src/main/maker-ipc/remoteTaskActionReceipt.ts';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostService } from './service.mjs';
import { createHostServer } from './server.mjs';
import { MCP_APPS_INVOKE } from '../../desktop/src/shared/mcpApps.ts';
import { createEventHub } from './events.mjs';
import { applySidebarSettingsChange } from './sidebar-settings-change.ts';
import { loadSidebarSettingsSnapshot } from '../../desktop/src/main/sidebarSettingsStoreCore.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../desktop/src/main/ownerContext.ts';
import { teammateWorkspaceDir } from '../../desktop/src/main/maker-ipc/botProjectMemory.ts';
import { bindModelGroupSession } from '../../desktop/src/main/model-groups/sessionBindings.ts';
import { writeAccountBindings } from '../../desktop/src/main/subscription-accounts/store.ts';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { getControllerPlatform } from '../../desktop/src/main/device-link/controllerPlatform.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { messageToCamel } from '../../desktop/src/main/localDb/mapper.ts';
import { startHostEventBridge } from '../../desktop/src/main/host-delegation.ts';
import { deliverHostPluginPush } from '../../desktop/src/main/hostPluginPushDelivery.ts';
import { deliverHostComposerDraftPush, isHostComposerDraftPush } from '../../desktop/src/main/hostComposerDraftPush.ts';
import { mutateHostComposerDraft, pinHostComposerDraftProfile, publishHostComposerDraftChanges, resetHostComposerDraftsCacheForTest } from './agent/composer-drafts.ts';
import { requiresNativeOwnerEvent } from './assembly/native-owner-events.ts';
import { sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, botProfileVersions, botDelegations, botDirectMessageThreads, botDirectMessages, recentWorkdirs, projectAliases, schedules, scheduleRuns, scheduleSessionLatestRuns, agentInputQueueSnapshots, pluginTaskRequests } from '../../desktop/src/main/localDb/schema.ts';
import { readHostDeviceName } from './platform/machine-status.ts';
import { readHostSessionList, readHostSession } from './session-reads.ts';
import { publishAgentEvent } from './agent/turn-executor.mjs';
import { createHostContextRecoveryRollover } from './agent/context-recovery-assembly.ts';
import { createHostHistoryReader, dismissHostErrorMessage, readHostHistoryView, readHostWorkDetails, readMessagesAroundClientId, readMessagesList } from './agent/history.ts';
import { setHistoryWorkPageReader } from '../../desktop/src/main/device-link/historyViewPush.ts';
import { ackSessionTurnEndedDurable, markSessionTurnEnded, drainSessionActiveTurnWrites, setOnSessionTurnEndedPersisted } from '../../desktop/src/main/localDb/sessionActiveTurn.ts';
import * as broadcastTap from '../../desktop/src/main/device-link/broadcast-tap.ts';
import { redactEventForRenderer } from '../../desktop/src/main/maker-ipc/rendererEventRedaction.ts';
import { ServerApiError } from '../../desktop/src/main/serverApiClient.ts';
import { createInboundDispatch } from '../../desktop/src/main/device-link/dispatch.ts';
import { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.ts';
import { createRemoteControlAccess } from '../../desktop/src/main/device-link/remoteControlAccessCore.ts';
import * as botBoundary from '../../desktop/src/main/device-link/remoteBotSessionBoundary.ts';
import * as sharedTaskDispatch from '../../desktop/src/main/device-link/sharedTaskDispatch.ts';
import { registerSessionHandoffHandlers } from '../../desktop/src/main/maker-ipc/sessionHandoffCore.ts';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';

const waitFor = async condition => {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the test relay');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

async function withoutTaskActionLease(args, pending) {
  const reply = await pending;
  if (args[0]?.action !== 'task-action-capability' || !reply.ok || !reply.result) return reply;
  const { taskActionLease: _lease, ...result } = reply.result;
  return { ...reply, result };
}

function loadMobileOutbox() {
  const previous = process.env.TSX_TSCONFIG_PATH;
  process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../mobile/tsconfig.json', import.meta.url));
  try {
    const loader = registerTsRequire({ namespace: 'host-mob-outbox-test' });
    try {
      return {
        ...loader.require('../../mobile/src/session/durableOutbox.ts', import.meta.url),
        ...loader.require('../../mobile/src/session/durableOutboxDelivery.ts', import.meta.url),
        ...loader.require('../../mobile/src/session/outboxHistoryConfirmation.ts', import.meta.url),
        ...loader.require('../../mobile/src/device-link/historyViewCapability.ts', import.meta.url),
      };
    } finally { loader.unregister(); }
  } finally {
    if (previous === undefined) delete process.env.TSX_TSCONFIG_PATH;
    else process.env.TSX_TSCONFIG_PATH = previous;
  }
}

const personalTelegramInvokes = () => [
  { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] },
  { channel: DL_TELEGRAM_SET_ONLINE_CHANNEL, args: [{ online: false, expectedAppId: '123' }] },
  { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] },
    collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
    input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'channels.im.listAdoptable' },
  }] },
];

const discordSettings = (op, args) => ({
  channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
  args: [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] },
    collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
    input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op, args },
  }],
});
const discordStatusOp = 'channels.im.personalDiscord.status';
const discordListOp = 'channels.im.personalDiscord.listChannels';
const discordEditOp = 'channels.im.personalDiscord.setChannelAccess';
const discordConnection = 'fixture-discord-connection';

test('forwards cloud project creation and stamped removal to the desktop project list', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-project-catalog-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-project-catalog-owner' });
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] });
  const hub = createEventHub();
  const listing = [{ path: '/fixture/project', lastUsedAt: '2026-12-01T00:00:00.000Z' }];
  let projects = listing;
  const settingsPath = ownerScopedUserDataPath('sidebar-settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, '{}\n');
  const invoke = createHostService({
    settings: { setSidebar: value => applySidebarSettingsChange(value, hub.publish) },
    listRecentWorkdirs: async () => {
      const { hiddenProjectKeys } = loadSidebarSettingsSnapshot();
      return projects.map(row => hiddenProjectKeys.includes(`local:${row.path}`) ? { ...row, hidden: true } : row);
    },
  });
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke, subscribe: hub.subscribe,
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  const desktop = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  t.after(async () => {
    desktop.stop();
    await host.stop();
    await relay.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  desktop.start();
  await waitFor(() => host.state().status === 'online' && desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  assert.equal((await desktop.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok, true);
  const seen = [];
  t.after(desktop.onFrame(frame => {
    if (frame.kind === 'push' && frame.payload?.channel === RECENT_WORKDIRS_CHANGED_CHANNEL) seen.push(frame.payload.payload);
  }));
  const read = () => desktop.invoke('host', { channel: 'local-db:recent-workdirs:list', args: [] }, undefined, { noResultCache: true });
  hub.publish({ type: 'project_aliases_changed', catalogChanged: true });
  await waitFor(() => seen.length === 1);
  assert.deepEqual(await read(), { ok: true, result: listing });

  const ownerStamp = getActiveDataOwnerPushStamp();
  const setHidden = hidden => invoke('/api/settings/sidebar/set', {
    op: 'projectHidden', dataOwnerId: ownerStamp.dataOwnerId, projectKey: listing[0].path, hidden,
  });
  hub.publish({ type: 'settings_changed', domain: 'sidebar', projectVisibilityOwner: { ...ownerStamp, ownerGeneration: -1 } });
  hub.publish({ type: 'settings_changed', domain: 'layout', projectVisibilityOwner: ownerStamp });
  assert.equal((await invoke('/api/settings/sidebar/set', {
    op: 'pinnedOrder', dataOwnerId: ownerStamp.dataOwnerId,
    mutation: { kind: 'promote', entryId: 'local:/fixture/pinned' },
  })).status, 200);
  assert.equal((await setHidden(true)).status, 200);
  await waitFor(() => seen.length >= 2);
  assert.deepEqual(await read(), { ok: true, result: [{ ...listing[0], hidden: true }] });
  await setHidden(true);
  await setHidden(false);
  await waitFor(() => seen.length >= 3);
  assert.deepEqual(await read(), { ok: true, result: listing });

  projects = [];
  hub.publish({ type: 'plugin_push', channel: RECENT_WORKDIRS_CHANGED_CHANNEL,
    payload: { path: '/fixture/project' }, ownerStamp: { ...ownerStamp, ownerGeneration: -1 } });
  hub.publish({ type: 'plugin_push', channel: RECENT_WORKDIRS_CHANGED_CHANNEL,
    payload: { path: '/fixture/project' }, ownerStamp });
  await waitFor(() => seen.length >= 4);
  assert.deepEqual(seen, [{}, {}, {}, {}]);
  assert.deepEqual(await read(), { ok: true, result: [] });
});

test('a Host draft edit reaches every desktop window and linked controller only under the current owner stamp', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-draft-push-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-draft-push-owner' });
  pinHostComposerDraftProfile(profile);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] });
  const hub = createEventHub();
  t.after(publishHostComposerDraftChanges(hub.publish));
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }), subscribe: hub.subscribe, publish: hub.publish,
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  const controller = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  const instanceId = 'draft-push-host';
  const server = createHostServer({ instanceId, token: 'synthetic-stream', events: hub,
    requiresNativeOwnerEvent, readSessionOwnerStamp: getActiveDataOwnerPushStamp });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const windows = ['A', 'B'].map(() => {
    const sent = [];
    return { sent, webContents: { send: (...args) => sent.push(args) } };
  });
  const broadcasts = [];
  let connected = false;
  const stop = startHostEventBridge({
    baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'synthetic-stream', instanceId,
    owner: () => getActiveDataOwnerPushStamp(),
    onConnectionState: state => { connected = state.status === 'connected'; },
    broadcast: payload => broadcasts.push(payload),
    onPluginPush: (channel, payload, ownerStamp) => isHostComposerDraftPush(channel)
      ? deliverHostComposerDraftPush(payload, ownerStamp, windows, () => true, getActiveDataOwnerPushStamp)
      : deliverHostPluginPush({
        channel, payload, ownerStamp, windows, isTrusted: () => true,
        activeOwner: getActiveDataOwnerPushStamp(), boundaryPending: false,
      }),
  });
  t.after(async () => {
    stop();
    controller.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await host.stop();
    await relay.close();
    resetHostComposerDraftsCacheForTest();
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  controller.start();
  await waitFor(() => connected && host.state().status === 'online' && controller.getStatus() === 'online');
  await controller.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  assert.equal((await controller.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok, true);
  const remote = [];
  t.after(controller.onFrame(frame => {
    if (frame.kind === 'push' && frame.payload?.channel === COMPOSER_DRAFT_CHANGED_CHANNEL) remote.push(frame.payload.payload);
  }));
  const ownerStamp = getActiveDataOwnerPushStamp();
  const typed = await mutateHostComposerDraft(
    { op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'typed in window A' }, { caller: 'local' });
  assert.equal(typed.applied, true);
  const texts = window => window.sent.map(([channel, payload, stamp]) => {
    assert.equal(channel, COMPOSER_DRAFT_CHANGED_CHANNEL);
    assert.deepEqual(stamp, ownerStamp);
    return payload.draft?.text;
  });
  await waitFor(() => windows.every(window => window.sent.length === 1) && remote.length === 1);
  assert.deepEqual(windows.map(texts), [['typed in window A'], ['typed in window A']]);
  assert.equal(windows[1].sent[0][1].revision, typed.revision);
  assert.equal(remote[0].draft.text, 'typed in window A');
  assert.deepEqual(broadcasts.filter(payload => JSON.stringify(payload).includes('typed in window A')), []);
  const later = (text, stamp) => hub.publish({ type: 'plugin_push', channel: COMPOSER_DRAFT_CHANGED_CHANNEL, ownerStamp: stamp,
    payload: { ...remote[0], revision: typed.revision + 1, draft: { ...remote[0].draft, text, revision: typed.revision + 1 } } });
  later('older generation', { ...ownerStamp, ownerGeneration: ownerStamp.ownerGeneration - 1 });
  later('other account', { dataOwnerId: 'another-account', ownerGeneration: ownerStamp.ownerGeneration });
  later('unstamped', undefined);
  later('current account', ownerStamp);
  await waitFor(() => windows.every(window => window.sent.length === 2) && remote.length === 2);
  assert.deepEqual(windows.map(texts), [['typed in window A', 'current account'], ['typed in window A', 'current account']]);
  assert.deepEqual(remote.map(payload => payload.draft.text), ['typed in window A', 'current account']);

  const comment = {
    id: 'bc-host-1',
    markerNumber: 1,
    pageUrl: 'https://private.internal/host-secret',
    target: {
      kind: 'element',
      point: { x: 10, y: 20 },
      viewport: { width: 1280, height: 720 },
      region: null,
      selectedText: 'secret selection',
      immediate: false,
      targetTag: 'div',
      targetLabel: 'Card',
      targetRole: null,
      targetSelector: '#card',
      targetPath: 'html > body > div',
      nearbyText: null,
      themeVariant: 'light',
      designBaseline: null,
      markerNumber: 1,
    },
    comment: 'host local-only annotation',
    screenshot: {
      id: 'shot-host-1',
      name: 'browser-comment-1.png',
      mimeType: 'image/png',
      size: 1024,
      ext: '.png',
      category: 'image',
      addedAt: 1000,
    },
  };
  const prevWinCount = windows[0].sent.length;
  const prevRemoteCount = remote.length;
  const withComment = await mutateHostComposerDraft(
    { op: 'setBrowserComments', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, browserComments: [comment] },
    { caller: 'local' },
  );
  assert.equal(withComment.applied, true);
  await waitFor(() => windows.every(w => w.sent.length > prevWinCount) && remote.length > prevRemoteCount);
  assert.deepEqual(windows[0].sent.at(-1)[1].draft?.browserComments, [comment]);
  assert.deepEqual(windows[1].sent.at(-1)[1].draft?.browserComments, [comment]);
  assert.equal(JSON.stringify(remote.at(-1)).includes('browserComments'), false);
  assert.equal(JSON.stringify(remote.at(-1)).includes('host local-only annotation'), false);

  const prevWinCount2 = windows[0].sent.length;
  const prevRemoteCount2 = remote.length;
  const commentsOnly = await mutateHostComposerDraft(
    { op: 'setBrowserComments', sessionKey: 'sess-comments-only', browserComments: [comment] },
    { caller: 'local' },
  );
  assert.equal(commentsOnly.applied, true);
  await waitFor(() => windows.every(w => w.sent.length > prevWinCount2) && remote.length > prevRemoteCount2);
  assert.deepEqual(windows[0].sent.at(-1)[1].draft?.browserComments, [comment]);
  assert.equal(remote.at(-1).sessionKey, 'sess-comments-only');
  assert.equal(remote.at(-1).draft, null);
  assert.equal(JSON.stringify(remote.at(-1)).includes('browserComments'), false);

  const draftSqlite = new Database(':memory:');
  draftSqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, botSessionLinks, botProfiles, botProfileVersions, botDelegations]) {
    const columns = Object.values(getTableColumns(table)).map(
      column => `"${column.name}" ${column.getSQLType()}${column.notNull ? ' NOT NULL' : ''}`,
    );
    draftSqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  t.after(() => draftSqlite.close());
  setCurrentDbClient(createDbClientForHandle({ db: draftSqlite, drizzle: drizzle(draftSqlite) }), 'test-draft-push-owner');
  const remoteGetMain = await controller.invoke('host', {
    channel: 'maker:composer-draft:get',
    args: [COMPOSER_DRAFT_NEW_SESSION_KEY],
  });
  assert.equal(remoteGetMain.ok, true, JSON.stringify(remoteGetMain));
  assert.equal(remoteGetMain.result.draft.text, 'typed in window A');
  assert.equal(JSON.stringify(remoteGetMain.result).includes('browserComments'), false);

  const remoteGetOnly = await controller.invoke('host', {
    channel: 'maker:composer-draft:get',
    args: ['sess-comments-only'],
  });
  assert.equal(remoteGetOnly.ok, true);
  assert.equal(remoteGetOnly.result.draft, null);
  assert.equal(JSON.stringify(remoteGetOnly.result).includes('browserComments'), false);

  const remoteList = await controller.invoke('host', {
    channel: 'maker:composer-draft:list',
    args: [],
  });
  assert.equal(remoteList.ok, true);
  assert.deepEqual(remoteList.result.drafts.map(d => d.sessionKey), [COMPOSER_DRAFT_NEW_SESSION_KEY]);
  assert.equal(JSON.stringify(remoteList.result).includes('browserComments'), false);

  const remoteMutate = await controller.invoke('host', {
    channel: 'maker:composer-draft:mutate',
    args: [{ op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'from remote controller', updatedAt: Date.now() + 100 }],
  });
  assert.equal(remoteMutate.ok, true);
  assert.equal(remoteMutate.result.draft.text, 'from remote controller');
  assert.equal(JSON.stringify(remoteMutate.result).includes('browserComments'), false);

  const remoteConflict = await controller.invoke('host', {
    channel: 'maker:composer-draft:mutate',
    args: [{ op: 'setText', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, text: 'stale', baseRevision: 0, updatedAt: 1 }],
  });
  assert.equal(remoteConflict.ok, true);
  assert.equal(remoteConflict.result.applied, false);
  assert.equal(JSON.stringify(remoteConflict.result).includes('browserComments'), false);

  const prevRemoteCount3 = remote.length;
  const remoteClear = await controller.invoke('host', {
    channel: 'maker:composer-draft:mutate',
    args: [{ op: 'clear', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, reason: 'sent', updatedAt: Date.now() + 200 }],
  });
  assert.equal(remoteClear.ok, true);
  assert.equal(remoteClear.result.draft, null);
  assert.equal(remoteClear.result.clearedAt !== undefined, true);
  assert.equal(JSON.stringify(remoteClear.result).includes('browserComments'), false);
  await waitFor(() => remote.length > prevRemoteCount3);
  assert.equal(remote.at(-1).op, 'clear');
  assert.equal(remote.at(-1).draft, null);
  assert.equal(JSON.stringify(remote.at(-1)).includes('browserComments'), false);
  assert.deepEqual(windows[0].sent.at(-1)[1].draft?.browserComments, [comment]);
});

test('headless dispatcher serves multiple clients and enforces owner and per-device revocation', async t => {
  const previousDeviceName = process.env.CINDY_HOST_DEVICE_NAME;
  const deviceName = 'Fixture cloud computer';
  process.env.CINDY_HOST_DEVICE_NAME = `  ${deviceName}  `;
  t.after(() => {
    if (previousDeviceName === undefined) delete process.env.CINDY_HOST_DEVICE_NAME;
    else process.env.CINDY_HOST_DEVICE_NAME = previousDeviceName;
  });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-headless-owner' });
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, botProfileVersions, botDelegations, botDirectMessageThreads, botDirectMessages, recentWorkdirs, projectAliases, schedules, scheduleRuns, scheduleSessionLatestRuns, agentInputQueueSnapshots, pluginTaskRequests]) {
    const columns = Object.values(getTableColumns(table)).map(column => {
      const required = table === schedules && column.name === 'prompt' && column.notNull;
      return `"${column.name}" ${column.getSQLType()}${required ? ' NOT NULL' : ''}`;
    });
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  sqlite.exec(`CREATE TABLE im_bindings (target_session_id TEXT);
    CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT, revision INTEGER,
      kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER,
      PRIMARY KEY (shared_task_id, kind, revision));
    INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,workspace_kind,created_at,updated_at)
    VALUES ('task','Shared task','desktop','active','pi','fixture-model','/project','project',1,1)`);
  sqlite.exec(`INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,current_version,created_at,updated_at)
    VALUES ('home-bot','Local label','','🤖','violet','active',1,1,2),
      ('away-bot','Away copy','','🤖','violet','active',1,1,2),
      ('unclaimed-bot','Unclaimed copy','','🤖','violet','active',1,1,2),
      ('disabled-bot','Disabled copy','','🤖','violet','active',1,1,2);
    INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json)
    VALUES ('home-bot-v1','home-bot',1,'{"projectMode":true}')`);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  db.readLocalWorktreeReferences = async () => {
    const rows = await db.drizzle.select({
      id: sessions.id, status: sessions.status, source: sessions.source,
      workingDir: sessions.workingDir, worktreePath: sessions.worktreePath,
    }).from(sessions);
    return rows.map(row => ({ ...row, currentDatabase: true }));
  };
  setCurrentDbClient(db, 'test-headless-owner');
  const hub = createEventHub();
  const clients = [];
  let host, hold, release, writes = 0, duplicateNext = false;
  const piKernelCalls = [];
  const piKernelManager = {
    state: async () => ({ currentVersion: '1.2.3', restartRequired: false,
      official: { release: null, checkedAt: null, error: false }, upstream: { release: null, checkedAt: null, error: false }, operation: null }),
    check: async () => ({ currentVersion: '1.2.3', restartRequired: false,
      official: { release: null, checkedAt: 1, error: false }, upstream: { release: null, checkedAt: null, error: false }, operation: null }),
    install: async request => { piKernelCalls.push(request); return request.version; },
  };
  let hostHello;
  let source;
  let held = null;
  let telegramStatus = { kind: 'idle' };
  let telegramOfflineCalls = 0;
  let discordWrites = 0;
  const discordStatus = { configured: true, status: { kind: 'connected' },
    appId: '222222222222222222', connectionId: discordConnection };
  const discordChannels = { connectionId: discordConnection, accessVersion: 2, online: true,
    guilds: [], access: { channels: [] } };
  const projectHold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: project profile held for this test';
  const cannotRun = () => { throw new Error('This fixture does not run an Agent'); };
  let scheduleAgentDevice;
  const scheduleAgentLocation = createHostScheduleAgentLocation(() => host);
  const scheduleWorkingDirectory = createHostWorkingDirectory({
    readBoundWorkingDir: async () => [],
    listActiveSessions: () => [],
    isProfileHeld: () => held !== null,
    restoreManagedWorktree: async () => 'ready',
    ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
    log: { debug() {}, info() {}, warn() {} },
  });
  const scheduleRuntime = createHostScheduler({
    get agentLocation() { return scheduleAgentDevice && scheduleAgentLocation; },
    readyWaitMs: 50,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => scheduleWorkingDirectory),
    teammateProjects: { readModelChain: async () => [], captureHome: cannotRun },
    schedulerQueue: () => ({ isSessionBusy: () => false, hasQueuedPrompt: () => false, enqueuePrompt: cannotRun }),
    profileHold: () => held, listProviders: async () => handoffProviders, agents: () => ['claude-code'],
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false, hasPendingInput: () => false, publish: cannotRun },
    bootstrapSession: cannotRun,
    logger: {}, publish: event => hub.publish({ type: 'schedule_event', event }),
    onSessionCreated: cannotRun, broadcastSessionPatched: cannotRun,
    createMessage: cannotRun, rewindPersistedUserMessageAfterClear: cannotRun,
    touchUserSendInDb: cannotRun, wireSessionToIpc: cannotRun, isSessionInTurn: () => false,
    noteSilentStopUserSend: cannotRun, onSilentStopSettled: cannotRun,
    agentHandoffPending: { peek: cannotRun, consume: cannotRun },
    getManagedWorktreeReadinessForSession: async (_id, dir) => (fs.existsSync(dir) ? 'ready' : 'retry'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
  });
  await scheduleRuntime.start({ maker: {}, getDb: () => db.drizzle });
  let holdBeforeProjectWrite = false;
  let created = 0, appCalls = 0, oauthCalls = 0, piPrewarms = 0;
  const oauthCancelled = [];
  const modelChoices = [];
  t.after(async () => {
    clients.forEach(client => client.stop());
    await host?.stop();
    await scheduleRuntime.stop();
    await relay.close();
    clearCurrentDbClient(db); sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  let cutOutboxFrame = () => false;
  let outboxDisconnectSocket;
  const relay = await startClassicDeviceLinkRelay({
    dropFrame: (...args) => cutOutboxFrame(...args),
    notifyDisconnect: socket => socket === outboxDisconnectSocket,
    devices: ['host', 'legacy-host', 'ios', 'android', 'desktop', 'receipt-source', 'receipt-desktop', 'schedule-controller', 'observer', 'history-peer'],
    onHello: (id, payload) => { if (id === 'host') hostHello = payload; },
    duplicateInvoke: () => { if (!duplicateNext) return false; duplicateNext = false; return true; },
  });
  const { sockets, url } = relay;
  const closedSessions = [];
  const metaPatches = [];
  const titleCalls = [];
  const insertMessage = sqlite.prepare(
    'INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const outboxHistory = createHostHistoryReader({ running: () => false, live: () => [] });
  const outboxPending = [];
  const service = createHostService({
    profileHold: () => held,
    capabilities: async agentKind => ({ agentKind, ...scheduleRuntime.capabilities() }),
    historyView: (id, before, opts) => readHostHistoryView(outboxHistory, id, before, opts),
    modelPricing: async () => ({ xd: {
      'usd-model': { providerId: 'xd', modelId: 'usd-model', currency: 'USD', source: 'gateway', approximate: false, inputPerMtok: 3, outputPerMtok: 15 },
      'cny-model': { providerId: 'xd', modelId: 'cny-model', currency: 'CNY', source: 'gateway', approximate: false, inputPerMtok: 20, outputPerMtok: 80 },
    } }),
    providers: async () => ({ providers: [] }),
    executeTaskTags: async request => {
      assert.deepEqual(request, { action: 'list' });
      return { tags: [], sessions: [] };
    },
    setSessionEffort: async () => ({}),
    setSessionFastMode: async () => ({}),
    setSessionThinkingEnabled: async () => ({}),
    setSessionPermissionMode: async () => ({}),
    setSessionPlanMode: async () => ({}),
    listSessions: options => readHostSessionList(db.drizzle, options),
    getSession: id => readHostSession(db.drizzle, id),
    updateSession: async (id, patch, options) => { metaPatches.push({ id, patch, options }); return { id, ...patch }; },
    messagesList: (id, limit) => readMessagesList(id, { limit }),
    messagesAroundClientId: readMessagesAroundClientId,
    setSessionModel: async (id, model) => {
      if (model === 'release-refusal') throw holdError(releaseFailure());

      modelChoices.push({ id, model, origin: readDeviceLinkModelSelectionOrigin() });
      return { deferred: true };
    },
    input: {
      updateText: async (sessionId, clientId, text, opts) => ({ sessionId, clientId, text, opts }),
      setEditLock: async (sessionId, clientId, locked, opts) => ({ sessionId, clientId, locked, opts }),
      projection: async sessionId => ({
        sessionId, pendingQueue: sessionId === 'outbox-task' ? outboxPending : [],
        turnInProgress: false, clearBoundaryMs: null,
      }),
      enqueue: async (sessionId, item) => {
      writes++; source = readDeviceLinkInvokeSourceDevice();
      await hold;
        if (sessionId === 'outbox-task') {
          insertMessage.run(randomUUID(), sessionId, item.clientId, 'user', item.text, 200);
        }
      const projection = { sessionId, pendingQueue: [item], turnInProgress: false };
      hub.publish({ type: 'input_projection', sessionId, projection });
      return projection;
    } },
  });
  const worktreeCreates = [];
  let afterWorktreeCommit = null;
  const realWorktreeLifecycle = createHostWorktreeLifecycle(profile);
  const worktreeLifecycle = { ...realWorktreeLifecycle, createWorktree: async (request, options) => {
    worktreeCreates.push({ request, options });
    afterWorktreeCommit?.();
    return { ok: true, meta: { sessionId: request.sessionId, path: path.join(profile, 'created-worktree'),
      sourceBranch: request.sourceBranch, sparseProfile: request.sparseProfile } };
  }, discardPrecreatedWorktreeByRecoveryKey: async (...args) => {
    if (!afterWorktreeCommit) return realWorktreeLifecycle.discardPrecreatedWorktreeByRecoveryKey(...args);
    if (afterWorktreeCommit() === 'mismatch') return { status: 'path-mismatch' };
    return { status: 'discarded', branchDeleted: true };
  } };
  const activeTurns = new Set(['status-running', 'status-waiting']);
  const settlingTurns = new Set();
  const broadcast = (channel, payload) => hub.publish({ ...payload,
    type: channel === MAKER_PUSH.INTERACTION_REQUEST ? 'interaction_request' : 'interaction_dismissed' });
  const fileConfirmation = new GhostGrantConfirmBridge({ broadcast });
  const setupBridge = new GhostSetupInteractionBridge({ broadcast });
  const interactions = createInteractionBroker({ hub });
  const fileGrant = { ghostId: 'fixture', ghostName: 'Fixture', lane: 'fs_write', items: [] };
  const coldFileDecision = fileConfirmation.request('status-file-cold', fileGrant);
  t.after(() => fileConfirmation.cleanupAll('session_closed'));
  const setup = { kind: 'plugin_setup', requestId: 'status-setup', revision: 1,
    ghost: { id: 'fixture', name: 'Fixture' }, steps: [] };
  let setupTargetChecks = 0;
  setupBridge.open('status-setup-cold', setup, () => {}, undefined, undefined, () => { setupTargetChecks++; return true; });
  const pendingQuestion = interactions.requestHost('status-waiting', { kind: 'permission', requestId: 'status-question' },
    new AbortController().signal, { isCurrent: () => true });
  t.after(() => interactions.dispose());

  const handoffQueue = [];
  const controlItems = [];
  let controlQueueRestored = true;
  const controlMutations = [];
  let controlGeneration = 0;
  let controlPaused = false;
  let controlOwnerPaused = false;
  let controlWriteHolders = 0;
  const syncControlPause = () => {
    const held = controlOwnerPaused || controlWriteHolders > 0;
    if (held === controlPaused) return;
    controlPaused = held;
    controlMutations.push(held ? 'pause' : 'resume');
  };
  let controlTurnRunning = true;
  let beforeControlMetaRead;
  let controlProviderGroupBound = false;
  let controlProfile = { agentKind: 'pi', agentDeviceId: null, model: 'fixture-model',
    providerId: null, effort: null, fastMode: false };
  const controlLive = {
    agentKind: 'pi', capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => controlTurnRunning, getTurnGeneration: () => 1,
    requestGracefulStop: async () => { controlMutations.push('stop-turn'); return { status: 'requested', turnGeneration: 1 }; },
    getTurnControlSnapshot: () => ({ turnGeneration: 1, gracefulStopState: 'none' }),
  };
  let visibleQueueBlock;
  const controlCoordinator = {
    ensureQueueRestored: async () => { controlQueueRestored = true; },
    isQueueRestored: () => controlQueueRestored,
    getQueueControlSnapshot: () => ({ pendingQueue: [...controlItems] }),
    getQueueInspection: () => controlItems.map((item, position) => ({ queuedMessageId: item.clientId, position,
      source: 'session', sourceLabel: null, enqueuedAtMs: null, content: item.text, consuming: false })),
    getQueueInspectionIfRestored: () => controlQueueRestored ? controlCoordinator.getQueueInspection() : null,
    getAcceptedInputProvenance: () => null, isActiveInputOwnerContinuation: () => false,
    hasQueuedItemWhere: (_id, match) => controlItems.some(match),
    replaceQueuedMessage: (_id, clientId, next) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index < 0) return false; controlItems[index] = next; controlMutations.push('queue-update'); return true; },
    updateText: (_id, clientId, text, _a, _b, _c, finalize) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index >= 0) controlItems[index] = finalize({ ...controlItems[index], text, persistedContent: text }); },
    remove: (_id, clientId) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index >= 0) { controlItems.splice(index, 1); controlMutations.push('queue-cancel'); } },
    getProjection: () => ({ queueEditLocks: [], steeringQueueClientIds: [] }),
    isQueuePaused: () => false,
    steerControlInput: async () => { controlMutations.push('queue-steer'); return 'steered'; },
    move: (_id, clientId, targetIndex) => { const index = controlItems.findIndex(item => item.clientId === clientId);
      if (index >= 0) { controlItems.splice(targetIndex, 0, controlItems.splice(index, 1)[0]); controlMutations.push('queue-move'); } },
    setExecutionPaused: (_id, paused) => { controlOwnerPaused = paused; syncControlPause(); },
    setInputWritePause: (_id, active) => {
      controlWriteHolders = Math.max(0, controlWriteHolders + (active ? 1 : -1));
      syncControlPause();
    },
    isExecutionPaused: () => controlPaused, getQueueBlock: () => undefined, getVisibleQueueBlock: () => visibleQueueBlock,
    resume: () => {}, retryLastErrorWithOutcome: async () => { controlMutations.push('retry'); return { outcome: 'resumed' }; },
  };
  const controlInput = {
    profileHoldReason: () => held, profileHoldGeneration: () => 0,
    assertOrcaDispatchAllowed: () => { if (held) throw holdError(held); },
    orcaCoordinator: () => controlCoordinator,
    sessionControlCommand: async (_id, operation, options) => {
      const result = await operation(controlCoordinator);
      if (options?.resumeInteractions && result?.ok === true) controlMutations.push('interaction-resume');
      return result;
    },
    compactControl: async () => { controlMutations.push('compact'); return { noop: false }; },
    steer: async (_id, item) => { controlMutations.push('steer'); return true; },
  };
  const controlRuntime = {
    readSessionRuntimeProfiles: async () => ({ baseline: controlProfile, effective: controlProfile,
      control: { generation: controlGeneration, lastRouteChange: null }, pendingMutation: null }),
    readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
    commitSessionPermissionModeForControl: async () => {},
    setSessionRuntimeForControl: async ({ patch, expectedGeneration, beforeMutation }, check) => {
      check(); await beforeMutation?.(); check();
      if (expectedGeneration !== undefined && expectedGeneration !== controlGeneration)
        return { ok: false, errorCode: 'CONFLICT', message: 'Runtime generation changed' };
      controlProfile = { ...controlProfile, ...patch };
      controlGeneration++;
      controlMutations.push('set-runtime');
      return { ok: true, status: 'applied', generation: controlGeneration,
        effectiveProfile: controlProfile, pendingMutation: null };
    },
  };
  const control = createHostSessionControl({ input: controlInput, runtime: controlRuntime,
    getMaker: () => ({ getSessionMeta: async id => {
      beforeControlMetaRead?.();
      if (id === 'acp-control') return { ...controlProfile, agentKind: 'acp', permissionMode: 'ask' };
      return ['task', 'worker-control', 'proxy-control', 'deleted-control', 'deleted-with-error'].includes(id) ? { ...controlProfile, permissionMode: 'ask' } : null;
    },
      getSession: id => id === 'task' ? controlLive : null }),
    getLiveActivity: id => host?.getSessionActivitySnapshot(id) ?? null,
    isSelfDeviceId: id => id === 'host',
    getKnownDeviceName: id => host?.getKnownDeviceName(id) ?? null,
    readProviderGroupBinding: () => controlProviderGroupBound,
    assertLocalOrcaExecution: async () => {},
  });
  const piSubagentControls = [];
  const piResumes = [];
  const piLiveStops = [];
  let holdDuringPiResume = false;
  let piOwner = { id: 'first-account' };
  let piHoldGeneration = 0;
  let changePiOwnerAfterDiscovery = false;
  let changePiGenerationAfterDiscovery = false;
  let hidePiRunAfterDiscovery = false;
  const piRun = { version: 1, runId: 'child-run', taskId: 'child-run', parentSessionId: 'task',
    runnerInstanceId: 'fixture-runner', state: 'running', startedAt: 1, updatedAt: 1,
    tasks: [{ childId: 'child-1', status: 'running' }] };
  const piSubagentControl = createHostPiSubagentControl({
    getUserDataDir: () => profile,
    getLiveSession: () => ({ agentKind: 'pi', workDir: profile, remoteHostId: null, agentDeviceId: null,
      resumeBackgroundTask: async (taskId, message, childId, assertWriteAuthority) => {
        if (holdDuringPiResume) held = projectHold;
        assertWriteAuthority?.();
        piResumes.push([taskId, message, childId]);
      },
      stopBackgroundTask: async taskId => { piLiveStops.push(taskId); } }),
    currentOwner: () => piOwner,
    profileHoldGeneration: () => piHoldGeneration,
    profileHoldReason: () => held,
    runtimeReady: () => true,
    boundaryPending: () => false,
    listRuns: async () => {
      if (changePiOwnerAfterDiscovery) piOwner = { id: 'changed-account' };
      if (changePiGenerationAfterDiscovery) piHoldGeneration++;
      return hidePiRunAfterDiscovery ? [] : [piRun];
    },
    controlRuns: async (root, runId, action, options) => {
      options.beforeMailboxWrite();
      piSubagentControls.push({ root, runId, action, message: options.message, childId: options.childId });
      return 1;
    },
  });
  let enqueueHandoff = async (id, item, handoff) => {
    const target = await handoff.validateTarget();
    if (!target.ok) return target;
    await handoff.taskActionDeliveryGuard();
    handoffQueue.push({ id, item, handoff });
    return target;
  };
  let holdAfterHandoffCreation;
  const handoffProviders = [{
    id: 'fixture-provider', name: 'Fixture provider', connected: true, source: 'user', agents: ['claude-code'],
    routing: { 'claude-code': { authStrategy: 'api-key' } },
    models: { 'claude-code': [{ id: 'fixture-model', name: 'Fixture model', efforts: [] }] },
  }, {
    id: 'selected-provider', name: 'Selected provider', connected: true, source: 'user', agents: ['claude-code'],
    routing: { 'claude-code': { authStrategy: 'api-key' } },
    models: { 'claude-code': [{ id: 'fixture-model', name: 'Fixture model', efforts: [] }] },
  }];
  setSessionOpeningModelAdmission(async body => body);
  let chatDeviceId = 'host';
  let companionDeviceId = 'host';
  let companionHome = true;
  let homeClock = 0;
  let companionProfileHoldGeneration = 0;
  let officialTelegram;
  let homeBotDeviceId = 'host';
  let onChatActors = () => {};
  const chatRoutes = [];
  const companionEntry = createHostCompanionEntry({ selfDeviceId: () => companionDeviceId,
      profileHoldGeneration: () => companionProfileHoldGeneration, profileHeld: () => held !== null, now: () => homeClock,
      request: async route => {
      chatRoutes.push(route);
      if (route === '/me') return { actor: { id: 'human' }, deviceId: chatDeviceId, capabilities: { companionHome } };
      if (route === '/actors') { await onChatActors(); return [
        { id: 'actor-home', kind: 'bot', externalId: 'home-bot', name: 'Home buddy', homeDeviceId: homeBotDeviceId },
        { id: 'actor-away', kind: 'bot', externalId: 'away-bot', name: 'Away buddy', homeDeviceId: 'laptop' },
        { id: 'actor-unclaimed', kind: 'bot', externalId: 'unclaimed-bot', name: 'Unclaimed buddy', homeDeviceId: null },
        { id: 'actor-disabled', kind: 'bot', externalId: 'disabled-bot', name: 'Disabled buddy', homeDeviceId: 'host', disabled: true },
      ]; }
      assert.fail(`unexpected synthetic Chat Server route ${route}`);
    } });
  const groupId = '10000000-0000-4000-8000-000000000001';
  const humanId = '10000000-0000-4000-8000-000000000002';
  const otherHumanId = '10000000-0000-4000-8000-000000000006';
  const assistantId = '10000000-0000-4000-8000-000000000007';
  const botIds = ['10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000004'];
  const messageId = '10000000-0000-4000-8000-000000000005';
  const groupRoom = { id: groupId, kind: 'group', state: 'joined', name: 'G1 fixture group', archived: false,
    created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:01.000Z', revision: 1,
    response_mode: 'all', speaking_mode: 'auto', head: '1' };
  const groupMembers = [
    { id: humanId, kind: 'human', name: 'Fixture human', state: 'joined', role: 'owner', ownerActorId: humanId },
    { id: botIds[0], kind: 'bot', name: 'Home buddy', state: 'joined', role: 'member', ownerActorId: humanId },
    { id: botIds[1], kind: 'bot', name: 'Away buddy', state: 'joined', role: 'member', ownerActorId: humanId },
    { id: assistantId, kind: 'bot', name: 'Group Cindy', state: 'joined', role: 'member', ownerActorId: humanId, assistant: true },
  ];
  const groupMessages = [{ id: messageId, seq: '1', authorId: humanId, author: { kind: 'human', name: 'Fixture human' },
    content: [{ type: 'text', text: 'Fixture timeline row' }], createdAt: '2026-11-01T00:00:01.000Z', deleted: false },
  { id: '10000000-0000-4000-8000-000000000008', seq: '2', authorId: assistantId,
    author: { kind: 'bot', name: 'Group Cindy' }, origin: 'bot', createdAt: '2026-11-01T00:00:02.000Z', deleted: false,
    content: [{ type: 'card', namespace: 'cindy.group-assistant', schemaRevision: 1,
      fallback: 'Private computer availability', data: { type: 'executor_unavailable', requesterId: otherHumanId, reason: 'offline' } }] }];
  const groupWrites = [];
  const groupReads = [];
  let hasGroupViewer;
  let beforeGroupSnapshot = async () => {};
  let canRegister = true;
  const groupRequest = async (route, _signal, method = 'GET', body, actorId) => {
    if (method !== 'GET') { groupWrites.push({ route, method, body, actorId });
      return route === '/conversations' ? { id: groupId } : {}; }
    groupReads.push(route);
    if (route === '/me') return { actor: { id: humanId }, groupAssistantActorId: assistantId,
      capabilities: { groupMemberInvites: 1, groupNotificationSettings: 1, groupAssistant: 1 } };
    if (route === '/actors') return [
      { id: botIds[0], kind: 'bot', externalId: 'home-bot', name: 'Home buddy', homeDeviceId: 'host' },
      { id: botIds[1], kind: 'bot', externalId: 'away-bot', name: 'Away buddy', homeDeviceId: 'desktop' },
    ];
    if (route === '/conversations?limit=100') {
      await new Promise(resolve => setTimeout(resolve, 20));
      return [groupRoom];
    }
    if (route === `/conversations/${groupId}/snapshot`) { await beforeGroupSnapshot(); return { room: groupRoom, members: groupMembers,
      messages: groupMessages, cursor: '1', reads: [{ thread_key: 'main', read_seq: '0' }] }; }
    if (route === `/conversations/${groupId}/messages?limit=100`) return groupMessages;
    assert.fail(`unexpected group route ${route}`);
  };
  const sessionPreferenceStages = [];
  let beforeInboxPatch = () => {};
  let afterInboxAdmission = () => {};
  let afterInboxPatch = () => {};
  const updateInboxSession = createHostSessionUpdate({
    isBusyForArchive: () => false,
    restoreTaskToActive: cannotRun,
    persistSessionFields: cannotRun,
    publish(event) { hub.publish(event); afterInboxPatch(); },
    onPinned: cannotRun,
    setModel: cannotRun,
    move: {
      lookupSessionWorktreeBinding: cannotRun,
      closeIdleSessionForMove: cannotRun,
      broadcastRecentWorkdirsChanged: cannotRun,
    },
  });
  let afterHistoryRead;
  const hostOptions = { profileDir: profile, worktree: worktreeLifecycle, version: 'test', getWsUrl: () => url,
    async withInputAttempt(run) {
      const result = await run();
      if (result?.sessions && afterHistoryRead) await afterHistoryRead();
      return result;
    },
    inboxCompletion: {
      waitForError: async () => {},
      patch(id, patch, assertCommit, onWriteDispatched) {
        beforeInboxPatch();
        return updateInboxSession(id, patch, undefined, () => {
          assertCommit();
          afterInboxAdmission();
        }, onWriteDispatched);
      },
    },
    readMachineStatus: () => assert.fail('Session status must not query machine status'),
    sessionInTurn: (id, options) => activeTurns.has(id) && !(options?.excludeSettling && settlingTurns.has(id)),
    hasPendingInteraction: id => interactions.hasPending(id) || fileConfirmation.pendingSnapshots(id).length > 0
      || setupBridge.pendingSnapshots(id).length > 0,
    companionEntry,
    piKernel: createHostPiKernelProvider({ manager: piKernelManager, assertRead: () => {}, assertWrite: () => {} }),
    groupEntry: (captureAccess, hasViewer) => {
      hasGroupViewer = hasViewer;
      return createHostGroupEntry({ translate: key => key, captureAccess, hasViewer, request: groupRequest,
        profileHoldGeneration: () => companionProfileHoldGeneration, profileHeld: () => held !== null,
        changed: groupId => hub.publish({ type: 'group_resource_changed', groupId }) });
    },
    getToken: async () => 'synthetic-host', canRegister: () => canRegister,
    telegram: {
      source: () => ({
        getStatus: () => telegramStatus,
        async goOffline() {
          telegramOfflineCalls++;
          telegramStatus = { ...telegramStatus, kind: 'offline' };
        },
      }),
      listAdoptable: async () => ({ bots: [
        { channel: 'telegram', identity: '@fixture_bot' },
        { channel: 'feishu', identity: 'fixture_lark_app', service: 'lark' },
      ] }),
      officialStatus: () => officialTelegram,
    },
    discord: () => ({
      readStatus: () => discordStatus,
      listChannels(connectionId) {
        if (connectionId !== discordConnection) throw createIpcError('PRECONDITION_FAILED', 'Discord connection changed');
        return discordChannels;
      },
      async setChannelAccess(connectionId, access, assertAllowed) {
        assertAllowed();
        this.listChannels(connectionId);
        discordWrites++;
        discordChannels.access = access;
        return discordChannels;
      },
    }),
    sessionHandoff: isSelfDeviceId => createHostSessionHandoff({
      input: {
        profileHoldReason: () => held, profileHoldGeneration: () => companionProfileHoldGeneration,
        enqueue: (...args) => enqueueHandoff(...args),
      },
      worktree: worktreeLifecycle, isSelfDeviceId, readProviders: async () => handoffProviders,
      captureCompanionDelivery: async botId => {
        const proof = await companionEntry.verifyLocalHome(botId);
        if (!proof) return null;
        return () => {
          if (homeBotDeviceId !== proof.deviceId) throw createIpcError('PRECONDITION_FAILED', 'Home changed');
        };
      },
      sessionControl: control,
      agents: () => ['claude-code'], hasCindyAiApiKey: () => false,
      assertProviderExecutionSupported() {},
      broadcastCreated: sessionId => {
        if (sessionId === holdAfterHandoffCreation) held = projectHold;
        hub.publish({ type: 'session_changed', action: 'create', sessionId });
      },
    }),
    invoke: service, subscribe: hub.subscribe,
    schedules: scheduleRuntime.operations,
    listAccountDeviceViews: async () => ({ devices: scheduleAgentDevice ? [scheduleAgentDevice] : [] }),
    piSubagent: piSubagentControl,
    send: async (sessionId, message, createOpts, sendOpts) => ({ accepted: true, sessionId, message, createOpts, sendOpts }),
    assertRemoteInputControlBoundary: async () => ({ expectedClearBoundaryMs: null, expectedInputGeneration: 0 }),
    applySessionModelPreference: createSessionPreferenceWriter(() => () => {}, async op => {
      sessionPreferenceStages.push(op.method);
      return op.ticket ?? 'window-ticket';
    }, (pref, ownerStamp) => hub.publish({ type: 'session_model_pref_changed', pref, ownerStamp }), () => {}),
    setExtraDirs: async (sessionId, dirs) => ({ dirs, rejectedCount: 0, changed: true }),
    publish: event => hub.publish(event),
    isBusyForProjectArchive: () => {
      if (holdBeforeProjectWrite) held = projectHold;
      return false;
    },
    onProjectTaskStatus: (sessionId, patch) => hub.publish({ type: 'session_changed', sessionId, status: patch.status, patch }),
    preparePiSkillRuntime: async (id, dir, route) => {
      piPrewarms++;
      assert.equal(id, 'task'); assert.equal(dir, '/project');
      if (route) assert.deepEqual(route, { model: 'pi-test', nextInputChars: 45_000 });
    },
    createRuntimeSession: async () => {
      created++;
      throw new Error('Not part of this transport test');
    },
    closeRuntimeSession: async id => { closedSessions.push(id); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => held,
    isSessionClaimed: async sessionId => {
      const rows = await db.drizzle.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      return rows.length > 0;
    },
    mcpApps: { invoke: async () => { appCalls++; return {}; }, releaseCaller: async () => {} },
    autoTitle: {
      generateTitle: async req => { titleCalls.push(['generate', req]); return { title: 'Gen title' }; },
      regenerateTitle: async req => { titleCalls.push(['regenerate', req]); return { title: 'Regen title' }; },
    },
    requestPluginOauth: async () => { oauthCalls++; return { ok: true }; },
    invalidatePluginOauth: peer => { oauthCancelled.push(peer ?? 'all'); },
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    host = createHostDeviceLink(hostOptions);
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(host.state().enabled, false);
  assert.equal(sockets.has('host'), false);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  async function startClient(id) {
    const client = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: id === 'ios' || id === 'android' ? id : 'darwin', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    client.start();
    await waitFor(() => client.getStatus() === 'online');
    return client;
  }
  async function connect(id) {
    const client = await startClient(id);
    await client.openLink('host', { controllerName: id, protocolVersion: PROTOCOL_VERSION, appVersion: 'test',
      ...(id === 'ios' ? { capabilities: [CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1] } : {}) });
    const first = await client.invoke('host', { channel: 'maker:session:prewarm', args: ['task', {}] });
    assert.deepEqual(first, { ok: true, result: { accepted: false } });
    const reply = await client.invoke('host', { channel: 'local-db:sessions:list', args: [] });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.deepEqual(reply.result.map(row => row.id), ['task']);
    return client;
  }
  await t.test('serves live and persisted sidebar statuses through a background owner link', async t => {
    const observer = await startClient('observer');
    t.after(() => observer.stop());
    const accepted = await observer.openLink('host', { controllerName: 'observer', protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] });
    assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1));
    const channel = 'local-db:sessions:get-many';
    const status = ids => observer.invoke('host', { channel, args: [{ projection: 'sidebar-status', ids }] }, undefined,
      { noResultCache: true, background: true });
    const expectStatus = async (id, expected) => assert.deepEqual(await status([id]), {
      ok: true, result: { sessions: [{ id, status: expected }] },
    });
    sqlite.exec('SAVEPOINT sidebar_status');
    try {
      sqlite.exec(`INSERT INTO sessions(id,source,status,workspace_kind,hidden_at) VALUES
          ('status-running','desktop','active','project',NULL), ('status-waiting','desktop','active','dialogue',NULL),
          ('status-hidden','desktop','active','dialogue',1), ('status-error','desktop','active','dialogue',NULL),
          ('status-done','scheduler','active','dialogue',NULL), ('status-live','desktop','active','dialogue',NULL),
          ('status-file-cold','desktop','active','dialogue',NULL), ('status-setup-cold','desktop','active','dialogue',NULL);
        INSERT INTO messages(session_id,role,content,created_at) VALUES ('status-error','error','private fixture detail',${Date.now()});
        INSERT INTO schedules(id,source,prompt) VALUES ('user-schedule','user','Test only');
        -- The latest mapped success recovers the older failure. Its legacy zero timestamp counts as unread.
        INSERT INTO schedule_runs(id,schedule_id,session_id,fired_at,status,read_at) VALUES
          ('previous-run','user-schedule','status-done',5,'failed',NULL),
          ('unread-run','user-schedule','status-done',10,'success',0);
        INSERT INTO schedule_session_latest_runs(session_id,run_id) VALUES ('status-done','unread-run');
        UPDATE sessions SET status='archived', last_turn_ended_at=20 WHERE id='task';`);
      assert.deepEqual(await status(['status-waiting', 'status-hidden', 'missing', 'status-running', 'task', 'status-error', 'status-done', 'task']), {
        ok: true, result: { sessions: [
          { id: 'status-waiting', status: 'awaiting' }, { id: 'status-running', status: 'running' },
          { id: 'task', status: 'idle' }, { id: 'status-error', status: 'error' }, { id: 'status-done', status: 'done' },
        ] },
      });
      sqlite.prepare("UPDATE schedule_runs SET read_at=20 WHERE id='unread-run'").run();
      await expectStatus('status-done', 'idle');
      await expectStatus('status-file-cold', 'awaiting');
      fileConfirmation.cleanupForSession('status-file-cold', 'session_aborted');
      await coldFileDecision;
      await expectStatus('status-file-cold', 'idle');
      assert.equal(setupTargetChecks, 0, 'queries for other sessions must not check this setup target');
      setRemoteBotSessionLookup(null);
      try {
        const unavailable = await status(['status-setup-cold']);
        assert.equal(setupTargetChecks, 0, 'a status read must wait for visibility before evaluating a setup target');
        assert.match(unavailable.error?.message ?? '', /^\[PRECONDITION_FAILED\]/);
      } finally {
        setRemoteBotSessionLookup(readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch);
      }
      await expectStatus('status-setup-cold', 'awaiting');
      assert.ok(setupTargetChecks > 0);
      setupBridge.close(setup.requestId, 'cancelled');
      await expectStatus('status-setup-cold', 'idle');
      activeTurns.add('status-live');
      hub.publish({ sessionId: 'status-live', event: { type: 'status', data: { isRunning: true } } });
      const fileDecision = fileConfirmation.request('status-live', fileGrant);
      await expectStatus('status-live', 'awaiting');
      fileConfirmation.cleanupForSession('status-live', 'session_aborted');
      await fileDecision;
      await expectStatus('status-live', 'running');
      setupBridge.open('status-live', setup, () => {});
      await expectStatus('status-live', 'awaiting');
      setupBridge.update({ ...setup, revision: 2, terminal: true });
      setupBridge.complete(setup.requestId);
      await expectStatus('status-live', 'running');
      setupBridge.close(setup.requestId, 'completed');
      settlingTurns.add('status-live');
      hub.publish({ sessionId: 'status-live', event: { type: 'done', data: {} } });
      hub.publish({ sessionId: 'status-running', event: { type: 'error', data: { message: 'fixture error', isTerminal: true } } });
      assert.deepEqual(await status(['status-live', 'status-running']), { ok: true, result: { sessions: [
        { id: 'status-live', status: 'done' }, { id: 'status-running', status: 'error' },
      ] } });
      await host.acknowledgeSessionRead('status-live', 'explicit');
      await expectStatus('status-live', 'idle');
      settlingTurns.delete('status-live');
      activeTurns.delete('status-live');
      const oversized = await status(Array(201).fill('task'));
      assert.match(oversized.error?.message ?? '', /^\[INVALID_PARAMS\]/);
      const legacy = await observer.invoke('host', { channel, args: [['task']] });
      assert.equal(legacy.error?.code, 'CHANNEL_NOT_ALLOWED', 'legacy clients fall back to their existing single-session reads');
      assert.deepEqual(host.state().controllers, []);
    } finally {
      interactions.respond('status-waiting', 'status-question', { behavior: 'deny' });
      await pendingQuestion;
      await host.acknowledgeSessionRead('status-running', 'explicit');
      sqlite.exec('ROLLBACK TO sidebar_status; RELEASE sidebar_status');
    }
  });
  for (const id of ['ios', 'android', 'desktop']) clients.push(await connect(id));
  await t.test('history query uses an accepted same-account controller and the local database', async () => {
    const query = (client, args) => client.invoke('host', {
      channel: DL_HISTORY_QUERY_CHANNEL, args: [{ tool: 'list_sessions', args }],
    });
    for (const client of [clients[0], clients[2]]) {
      const reply = await query(client, {});
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.result.ok, true, JSON.stringify(reply.result));
      assert.deepEqual(reply.result.sessions.map(row => row.id), ['task']);
    }
    assert.equal((await query(clients[2], { device: 'android' })).ok, false);
    const before = getCurrentDbClientSnapshot();
    afterHistoryRead = () => setCurrentDbClient(db, 'test-headless-owner');
    try {
      const changed = await query(clients[2], {});
      assert.notEqual(getCurrentDbClientSnapshot(), before);
      assert.equal(changed.ok, false);
      assert.doesNotMatch(JSON.stringify(changed), /Shared task/);
    } finally { afterHistoryRead = undefined; }
  });
  await t.test('closing and reopening a peer link cannot deliver its previous history read', async () => {
    const client = await connect('history-peer');
    const pause = Promise.withResolvers();
    const read = Promise.withResolvers();
    const request = { channel: DL_HISTORY_QUERY_CHANNEL, args: [{ tool: 'list_sessions', args: {} }] };
    try {
      afterHistoryRead = () => { read.resolve(); return pause.promise; };
      const old = client.invoke('host', request, 3000).then(reply => reply.ok, () => false);
      await Promise.race([read.promise, old.then(() => { throw Error('no device history read'); })]);
      client.closeLink('host', 'user');
      await waitFor(() => oauthCancelled.includes('history-peer'));
      await client.openLink('host', { controllerName: 'history-peer', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
      afterHistoryRead = undefined;
      pause.resolve();
      assert.equal(await old, false);
      assert.equal((await client.invoke('host', request)).ok, true);
    } finally {
      afterHistoryRead = undefined;
      pause.resolve();
      client.closeLink('host', 'user');
      client.stop();
    }
  });
  const controlCapability = await clients[2].invoke('host', {
    channel: DL_SESSION_HANDOFF_CHANNEL, args: [{ action: 'task-action-capability' }],
  });
  assert.equal(controlCapability.result?.sessionControlVersion, 1);
  const scheduleCall = (peer, action, ...args) => peer.invoke('host', { channel: 'maker:schedule:' + action, args });
  const draft = {
    name: 'Cloud device timer', prompt: 'Test only', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
    recurring: true, manual: true, agentKind: 'claude-code', workingDir: profile,
    useWorktree: false, notify: { desktop: false, feishu: false },
  };
  const scheduleCreated = await scheduleCall(clients[0], 'create', draft);
  assert.equal(scheduleCreated.ok, true, JSON.stringify(scheduleCreated));
  held = projectHold;
  const scheduleHeld = await scheduleCall(clients[0], 'create', { ...draft, name: 'Must not persist while held' });
  assert.equal(scheduleHeld.ok, false);
  assert.deepEqual(scheduleHeld.error, { code: 'IPC_ERROR', message: `[PRECONDITION_FAILED] ${projectHold}` });
  held = null;
  assert.equal((await scheduleCall(clients[0], 'list')).result.some(row => row.name === 'Must not persist while held'), false);
  const scheduleId = scheduleCreated.result.id;
  const notificationDenied = await scheduleCall(clients[0], 'create', {
    ...draft, name: 'Must not persist desktop notifications', notify: { desktop: true, feishu: false },
  });
  const remoteAgentDenied = await scheduleCall(clients[0], 'update', scheduleId, {
    agentDeviceId: 'other-device', model: 'fixture-model', providerId: 'fixture-provider',
  });
  const unavailableBoundModel = await scheduleCall(clients[0], 'create', {
    ...draft, name: 'Must not persist an unavailable bound model', targetSessionId: 'task',
    modelAgentKind: 'pi', model: 'fixture-model',
  });
  const hostI18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const gapRefusal = gap => ({ ok: false, error: { code: 'IPC_ERROR',
    message: `[INVALID_PARAMS] ${hostScheduleGapMessage(gap, key => hostI18n.t(key))}` } });
  assert.deepEqual([notificationDenied, remoteAgentDenied], [
    { ok: false, error: { code: 'IPC_ERROR', message: scheduleUnsupportedReceipts['desktop-notifications'] } },
    gapRefusal('agent-location'),
  ]);
  assert.equal(unavailableBoundModel.ok, false);
  assert.match(unavailableBoundModel.error.message, /^\[INVALID_PARAMS\] .*\[MODEL_SELECTION_UNAVAILABLE\] Scheduled model "fixture-model" is unavailable/);
  const { result: schedulesAfterRefusals } = await scheduleCall(clients[0], 'list');
  assert.equal(schedulesAfterRefusals.some(row => row.name === 'Must not persist desktop notifications'), false);
  assert.equal(schedulesAfterRefusals.some(row => row.name === 'Must not persist an unavailable bound model'), false);
  assert.equal(schedulesAfterRefusals.find(row => row.id === scheduleId).agentDeviceId, undefined);

  const refusalKey = 'logic.errors.scheduleDesktopNotificationUnsupported';
  const controllerI18n = createMainI18n(() => ['zh-CN']);
  const notificationRefusal = controllerI18n.t(refusalKey);
  assert.notEqual(notificationRefusal, refusalKey);
  const scheduleUpdated = await scheduleCall(clients[2], 'update', scheduleId, { name: 'Updated cloud device timer' });
  assert.equal(scheduleUpdated.ok, true, JSON.stringify(scheduleUpdated));
  const desktopScheduler = createSchedulerRemoteDeps({
    captureAccess: () => () => {},
    listDevices: async () => [],
    translate: key => controllerI18n.t(key),
    invoke: (deviceId, channel, args, options) => {
      options?.preSend?.();
      return clients[2].invoke(deviceId, { channel, args });
    },
  });
  const desktopSchedulerTools = createSchedulerMcpServer({
    getScheduler: () => assert.fail('a remote call must not use the local scheduler'),
    remote: desktopScheduler,
  }).hostTools;
  t.after(() => desktopSchedulerTools.close());
  const { notify: _notify, ...toolDraft } = draft;
  const createFromDesktopAgent = async input => {
    const result = await desktopSchedulerTools.call('schedule_create', { ...toolDraft, ...input, device: 'host' });
    return JSON.parse(result.content[0].text);
  };
  await t.test('Desktop Agent defaults can create a one-shot on a cloud device', async () => {
    const created = await createFromDesktopAgent({
      name: 'Remote default notifications', recurring: false, manual: false, intervalMs: 600_000,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const stored = await scheduleCall(clients[2], 'get', created.data.id);
    assert.equal(stored.result?.notify.desktop, false);
    assert.equal(stored.result?.notify.feishu, false);
    assert.equal(stored.result?.recurring, false);
    assert.equal((await scheduleCall(clients[2], 'delete', created.data.id)).ok, true);
  });
  await t.test('cloud schedules save and read back the selected Agent computer over Device Link', async () => {
    const peerId = 'receipt-desktop';
    const executor = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => 'synthetic-' + peerId,
      getHello: () => ({ deviceName: peerId, platform: 'darwin', appVersion: 'test', remoteControlEnabled: true }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    const readDeviceLinkSettings = () => ({
      remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [],
      disabledControlDeviceIds: [], lastKnownDeviceNames: {}, keepAwake: false,
    });
    const registry = createInvokeRegistry();
    registry.register('maker:provider:list', () => ({
      providers: handoffProviders.map(provider => ({ ...provider, remoteInvocationEnabled: true })),
    }));
    const dispatch = createInboundDispatch({
      app: { getVersion: () => 'test' }, readDeviceLinkSettings,
      ...createRemoteControlAccess({ readDeviceLinkSettings }),
      ...botBoundary, ...sharedTaskDispatch, broadcastTap, setBroadcastTapListener: () => {},
      hasLocalChannel: registry.has, dispatchLocalInvoke: registry.dispatch,
    });
    let virtualWorkspace = true;
    const pollEntered = Promise.withResolvers();
    const pollReply = Promise.withResolvers();
    dispatch.setRemoteAgentHandler({
      handle: async (peer, request) => {
        assert.equal(peer, 'host');
        if (request.op === 'poll') {
          pollEntered.resolve();
          return pollReply.promise;
        }
        assert.equal(request.op, 'caps');
        return { version: 1, maxRuns: 4, uploadChunkBytes: 64 * 1024, maxPayloadBytes: 4 * 1024 * 1024,
          virtualWorkspace, agents: [{ kind: 'claude-code', available: true }] };
      },
    });
    const off = dispatch.wireInboundDispatch(executor);
    executor.start();
    try {
      await executor.waitUntilOnline(4000);
      scheduleAgentDevice = { deviceId: peerId, name: 'Fixture executor', platform: 'darwin',
        online: true, remoteControlEnabled: true };
      virtualWorkspace = false;
      const oldModels = await scheduleRuntime.mcp.listModels({ agent: 'claude-code', agentDeviceId: peerId });
      assert.equal(oldModels.errorCode, 'UNSUPPORTED_CAPABILITY');
      virtualWorkspace = true;
      const models = await scheduleRuntime.mcp.listModels({ agent: 'claude-code', agentDeviceId: peerId });
      assert.equal(models.ok, true);
      assert.equal(models.claude_code[0].providers[0].id, 'fixture-provider');
      const result = await createFromDesktopAgent({
        name: 'Cloud timer using a third computer', agentKind: 'claude-code',
        modelAgentKind: 'claude-code', modelAgentDeviceId: peerId,
        model: 'fixture-model', providerId: 'fixture-provider',
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      const id = result.data.id;
      const get = async () => (await scheduleCall(clients[2], 'get', id)).result;
      assert.equal((await get()).modelAgentDeviceId, peerId);
      assert.equal((await get()).providerId, 'fixture-provider');
      const edited = await scheduleCall(clients[2], 'update', id, {
        providerId: 'selected-provider', modelAgentDeviceId: peerId,
      });
      assert.equal(edited.ok, true, JSON.stringify(edited));
      assert.equal((await get()).modelAgentDeviceId, peerId);
      assert.equal((await get()).providerId, 'selected-provider');
      scheduleAgentDevice.online = false;
      const denied = await scheduleCall(clients[2], 'update', id, {
        providerId: 'fixture-provider', modelAgentDeviceId: peerId,
      });
      assert.equal(denied.ok, false);
      assert.match(denied.error.message, /offline/i);
      assert.equal((await get()).providerId, 'selected-provider');
      assert.equal((await scheduleCall(clients[2], 'update', id, { name: 'Still editable offline' })).ok, true);
      const oldEdit = await scheduleCall(clients[2], 'update', id, { providerId: 'fixture-provider', model: 'fixture-model' });
      assert.equal(oldEdit.ok, false, 'a controller that omits an explicitly chosen location cannot change the route');
      assert.equal((await get()).modelAgentDeviceId, peerId);
      const local = await scheduleCall(clients[2], 'update', id, { providerId: 'fixture-provider', modelAgentDeviceId: '' });
      assert.equal(local.ok, true, JSON.stringify(local));
      assert.equal((await get()).modelAgentDeviceId, '');
      assert.equal((await scheduleCall(clients[2], 'delete', id)).ok, true);
      const poll = host.invokeRemoteAgent(peerId, REMOTE_AGENT_CHANNEL, [{ op: 'poll', runs: [], waitMs: 0 }]);
      const deniedPoll = assert.rejects(poll, { code: 'PRECONDITION_FAILED' });
      await pollEntered.promise;
      held = projectHold;
      pollReply.resolve({ items: [] });
      await deniedPoll;
    } finally {
      held = null;
      pollReply.resolve({ items: [] });
      scheduleAgentDevice = undefined;
      off();
      executor.stop();
    }
  });
  await t.test('Desktop Agent gets a definite refusal for explicit desktop notifications', async () => {
    const name = 'Unsupported desktop notification';
    const refused = await createFromDesktopAgent({ name, notify: { desktop: true, feishu: false } });
    assert.deepEqual(refused, {
      ok: false, code: 'INVALID_PARAMS', message: notificationRefusal,
    });
    const listed = await scheduleCall(clients[2], 'list');
    assert.equal(listed.result.some(row => row.name === name), false);
  });
  const { prompt: _prompt, ...scriptDraft } = toolDraft;
  await t.test('Device Link can save a cloud script when the wire omits prompt', async () => {
    const name = 'Raw remote script with omitted prompt';
    const { result, ...receipt } = await scheduleCall(clients[0], 'create', {
      ...scriptDraft, name, executionMode: 'script',
      notify: { desktop: false, feishu: false },
      scriptConfig: { command: 'node --version', capabilities: [] },
    });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.deepEqual(sqlite.prepare('SELECT id, prompt FROM schedules WHERE name = ?').all(name),
      [{ id: result.id, prompt: '' }]);
    assert.equal((await scheduleCall(clients[0], 'delete', result.id)).ok, true);
  });
  for (const mode of ['omitted', 'empty']) {
    await t.test(`Desktop Agent can save a cloud script with an ${mode} prompt`, async () => {
      const name = `Remote script prompt ${mode}`;
      const readRows = sqlite.prepare('SELECT id, prompt FROM schedules WHERE name = ?');
      assert.deepEqual(readRows.all(name), []);
      const reply = await desktopSchedulerTools.call('schedule_create', {
        ...scriptDraft, name, device: 'host', executionMode: 'script',
        scriptConfig: { command: 'node --version', capabilities: [] },
        ...(mode === 'empty' ? { prompt: '' } : {}),
      });
      const receipt = JSON.parse(reply.content[0].text);
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.deepEqual(readRows.all(name), [{ id: receipt.data.id, prompt: '' }]);
      assert.equal((await scheduleCall(clients[2], 'delete', receipt.data.id)).ok, true);
    });
  }
  await t.test('scopes saved project schedule changes to the owning buddy', async () => {
    const controller = await connect('schedule-controller');
    t.after(() => controller.stop());
    assert.equal((await controller.invoke('host', {
      channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }],
    })).ok, true);
    const changes = [];
    const unsubscribe = controller.onFrame(env => {
      if (env.kind === 'push' && env.src === 'host' && env.payload.channel === 'maker:schedule:event' &&
        env.payload.payload.type === 'changed') changes.push(env.payload.payload);
    });
    const workingDir = teammateWorkspaceDir(ownerScopedUserDataPath(), 'home-bot');
    const loader = scheduleRuntime.companionAutomationLoader();
    const scheduler = scheduleRuntime.mcp.getScheduler();
    const now = scheduler.clock.now;
    fs.mkdirSync(workingDir, { recursive: true });
    const config = {
      id: 'scoped-fixture', name: 'Buddy plan invalidation', prompt: 'fixture',
      cronExpr: '0 9 * * *', timezone: 'UTC', intervalMs: 120_000, expireAt: now() + 60_000,
    };
    try {
      await loader.upsertSchedule(workingDir, config);
      const { result: plans } = await scheduleCall(controller, 'list');
      const plan = plans.find(row => row.projectConfigId === config.id);
      assert.ok(plan);
      const observe = async (count, scoped = true) => {
        const forPlan = () => changes.filter(event => event.scheduleId === plan.id);
        await waitFor(() => forPlan().length >= count);
        assert.deepEqual(forPlan().at(-1), {
          type: 'changed', scheduleId: plan.id, ...(scoped ? { projectTeammateIds: ['home-bot'] } : {}),
        });
      };
      await observe(1);
      assert.equal((await scheduleCall(controller, 'pause', plan.id)).result.status, 'paused');
      await observe(2);
      assert.equal((await scheduleCall(controller, 'resume', plan.id)).result.status, 'active');
      await observe(3);
      scheduler.clock.now = () => config.expireAt;
      try { await scheduler.tick(); }
      finally { scheduler.clock.now = now; }
      await observe(4);
      assert.equal((await scheduleCall(controller, 'get', plan.id)).result.status, 'expired');
      sqlite.prepare("INSERT INTO schedule_runs(id,schedule_id,status) VALUES (?,?, 'success')")
        .run('old-project-run', plan.id);
      assert.equal((await scheduleCall(controller, 'delete-run', 'old-project-run')).ok, true);
      await observe(5, false);
      await loader.removeSchedule(workingDir, config.id);
      await observe(6);
      assert.equal((await scheduleCall(controller, 'get', plan.id)).result, null);
    } finally {
      unsubscribe();
      controller.stop();
    }
  });
  const modelChoice = { modelAgentKind: 'claude-code', modelAgentDeviceId: '',
    model: 'fixture-model', providerId: 'fixture-provider' };
  const selected = await desktopScheduler.invoke('host', 'update', [scheduleId, modelChoice]);
  assert.equal(selected.ok, true, JSON.stringify(selected));
  assert.equal(selected.data.model, modelChoice.model);
  assert.equal(selected.data.providerId, modelChoice.providerId);
  const rejected = await desktopScheduler.invoke('host', 'update', [scheduleId, { modelAgentDeviceId: 'other-device' }]);
  assert.equal(rejected.code, 'REMOTE_UNSUPPORTED');
  assert.equal((await scheduleCall(clients[2], 'get', scheduleId)).result.modelAgentDeviceId, '');
  const reset = await desktopScheduler.invoke('host', 'update', [scheduleId, {
    modelAgentKind: null, modelAgentDeviceId: null, model: null, providerId: null, effort: null,
  }]);
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(reset.data.model, undefined);
  assert.equal(reset.data.providerId, undefined);
  const scheduleListed = await scheduleCall(clients[0], 'list');
  assert.equal(scheduleListed.ok, true, JSON.stringify(scheduleListed));
  assert.equal(scheduleListed.result.find(row => row.id === scheduleId)?.name, 'Updated cloud device timer');
  assert.equal((await scheduleCall(clients[2], 'pause', scheduleId)).result?.status, 'paused');
  assert.deepEqual(await scheduleCall(clients[0], 'list-runs', scheduleId, 5), { ok: true, result: [] });
  assert.equal((await scheduleCall(clients[2], 'delete', scheduleId)).ok, true);
  assert.deepEqual(await scheduleCall(clients[0], 'get', scheduleId), { ok: true, result: null });

  await t.test('personal Telegram status and offline have the same wire contract for phones and desktops', async () => {
    const reply = await clients[0].invoke('host', { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] });
    assert.deepEqual(reply, { ok: true, result: { kind: 'idle', appId: null, reason: null, code: null } });
    const start = await clients[0].invoke('host', { channel: DL_TELEGRAM_SET_ONLINE_CHANNEL,
      args: [{ online: true, expectedAppId: '123' }] });
    assert.equal(start.ok, false);
    assert.match(start.error.message, /^\[PERMISSION_DENIED\]/);
    telegramStatus = { kind: 'connected', appId: '123', botUsername: 'private-user-id' };
    const connected = { kind: 'connected', appId: '123', reason: null, code: null };
    assert.deepEqual(await clients[2].invoke('host', { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] }),
      { ok: true, result: connected });
    const offline = expectedAppId => clients[0].invoke('host', { channel: DL_TELEGRAM_SET_ONLINE_CHANNEL,
      args: [{ online: false, expectedAppId }] });
    assert.match((await offline('456')).error.message, /^\[PRECONDITION_FAILED\]/);
    assert.equal(telegramOfflineCalls, 0);
    assert.deepEqual(await offline('123'), { ok: true, result: { ...connected, kind: 'offline' } });
    assert.equal(telegramOfflineCalls, 1);
  });
  await t.test('same-account peers get the official status projection without authorization material', async t => {
    t.after(() => { officialTelegram = undefined; });
    const official = { enabled: true, status: 'connected', bindingState: 'confirmed', available: true };
    officialTelegram = { ...official, link: 'synthetic-binding-link-canary',
      bindingId: 'synthetic-private-binding-id' };
    for (const controller of [clients[0], clients[2]]) {
      const result = await controller.invoke('host', { channel: DL_TELEGRAM_STATUS_CHANNEL, args: [] });
      assert.equal(result.ok, true);
      assert.deepEqual(result.result.official, official);
      assert.ok(!JSON.stringify(result).includes('synthetic-binding-link-canary'));
      const caps = await controller.invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [], locale: 'zh-CN' },
        collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
        input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'caps' },
      }] });
      assert.equal(caps.ok, true);
      assert.deepEqual(caps.result.result.value.officialTelegram, {
        ...official, managementLabel: 'Cindy 官方 · 跟随本机启停',
      });
      assert.ok(!JSON.stringify(caps).includes('synthetic-private-binding-id'));
    }
  });
  await t.test('ordinary Host denies the CIS-only IM settings route', async () => {
    const reply = await clients[2].invoke('host', {
      channel: CLOUD_IM_SETTINGS_CHANNEL, args: [{ call: 'maker:hook-control:get', args: [] }],
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'CHANNEL_NOT_ALLOWED');
  });
  await t.test('a paired controller receives redacted buddy delegation history only while the session is visible', async t => {
    const id = 'remote-delegation-parent';
    await db.drizzle.insert(sessions).values({ id, title: 'Delegation parent', source: 'bot', status: 'active', createdAt: 1, updatedAt: 1 }).run();
    await db.drizzle.insert(botSessionLinks).values({ id, sessionId: id, botId: 'home-bot', role: 'canonical', createdAt: 1 }).run();
    await db.drizzle.insert(botDelegations).values({ id, requestingBotId: 'home-bot', parentSessionId: id,
      objective: 'Read the report', permissionSnapshotJson: '{"detail":"private-canary"}',
      outputArtifactsJson: '[{"path":"report.md","absolutePath":"/private-canary/report.md","status":"added"}]', createdAt: 1, updatedAt: 1 }).run();
    t.after(() => {
      for (const table of [botDelegations, botSessionLinks, sessions]) sqlite.prepare('DELETE FROM ' + getTableName(table) + ' WHERE id=?').run(id);
    });
    const list = () => clients[2].invoke('host', { channel: 'maker:bot-delegations:list', args: [id] });
    const visible = await list();
    assert.equal(visible.ok, true, JSON.stringify(visible));
    assert.deepEqual(visible.result.delegations[0].artifacts, [{ path: 'report.md', status: 'added' }]);
    assert.ok(!JSON.stringify(visible).includes('private-canary'));
    await db.drizzle.update(sessions).set({ hiddenAt: 1 }).where(eq(sessions.id, id)).run();
    assert.equal((await list()).ok, false);
  });
  await t.test('Host Pi kernel resource exposes status and explicit install through Device Link', async () => {
    const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['status', 'form'], locale: 'en' };
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    assert.ok(manifest.result.collections.some(collection => collection.id === 'pi-kernel'));
    const listed = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client, collectionId: 'pi-kernel' }] });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.deepEqual(listed.result.items[0].ref, { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' });
    assert.deepEqual(listed.result.items[0].actions.map(action => action.id), ['check', 'install']);
    const detail = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL,
      args: [{ client, ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' } }] });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.result.blocks.find(block => block.id === 'state')?.data?.state?.currentVersion, '1.2.3');
    const installed = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
      client, collectionId: 'pi-kernel', resourceRef: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' },
      actionId: 'install', input: { source: 'official', version: '1.2.3' },
    }] });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    assert.deepEqual(piKernelCalls, [{ source: 'official', version: '1.2.3' }]);
  });
  await t.test('Host group resource serves a bounded list and timeline and guards management', async () => {
    const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
      primitives: [BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE], locale: 'en' };
    const ref = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group', id: groupId };
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    assert.ok(manifest.result.collections.some(collection => collection.id === BOT_GROUP_REMOTE_COLLECTION_ID));
    const list = () => clients[0].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] });
    const [first, second] = await Promise.all([list(), list()]);
    for (const reply of [first, second]) {
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.deepEqual(reply.result.items.map(item => item.ref.id), [groupId]);
    }
    assert.equal(groupReads.filter(route => route === '/conversations?limit=100').length, 1,
      'concurrent list refreshes share a single Chat Server read');
    assert.equal((await list()).ok, true);
    assert.equal(groupReads.filter(route => route === '/conversations?limit=100').length, 1,
      'successive controller refreshes within the bounded cache lifetime reuse the list');
    assert.equal(groupReads.filter(route => route === `/conversations/${groupId}/messages?limit=100`).length, 0,
      'sidebar summaries use the snapshot and do not read every message page');
    const detail = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client, ref }] });
    assert.equal(detail.ok, true, JSON.stringify(detail));
    const chat = detail.result.blocks.find(block => block.primitive === BOT_GROUP_READ_ONLY_PRIMITIVE);
    assert.equal(chat?.data?.messages[0]?.content, 'Fixture timeline row');
    assert.equal(chat?.data?.messages.length, 1, 'another member’s private computer notice stays out of the timeline');
    assert.equal(JSON.stringify(first.result.items[0]).includes('Private computer availability'), false,
      'another member’s private computer notice stays out of the list preview');
    assert.equal(chat?.data?.supportsGroupExecution, false);
    assert.equal(chat?.data?.round.canStop, false);
    const newController = { ...client, primitives: [...client.primitives, BOT_GROUP_EXECUTION_PRIMITIVE] };
    const stillReadOnly = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client: newController, ref }] });
    assert.equal(stillReadOnly.ok, true, JSON.stringify(stillReadOnly));
    assert.equal(stillReadOnly.result.blocks[0].primitive, BOT_GROUP_READ_ONLY_PRIMITIVE);
    assert.equal(hasGroupViewer(groupId), false, 'a legacy link is not a focused group viewer');
    const update = input => clients[2].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'update', resourceRef: ref, input }] });
    const changed = await update({ name: 'Renamed fixture', expectedRevision: 1 });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.deepEqual(groupWrites.at(-1), { route: `/conversations/${groupId}`, method: 'PATCH', actorId: humanId,
      body: { operationId: groupWrites.at(-1).body.operationId, expectedRevision: 1, name: 'Renamed fixture' } });
    const snapshotsBeforeTargetedRefresh = groupReads.filter(route => route === `/conversations/${groupId}/snapshot`).length;
    assert.equal((await list()).ok, true);
    assert.equal(groupReads.filter(route => route === '/conversations?limit=100').length, 1,
      'a targeted group change reuses the room roster instead of re-reading all rooms');
    assert.equal(groupReads.filter(route => route === `/conversations/${groupId}/snapshot`).length,
      snapshotsBeforeTargetedRefresh + 1, 'a targeted change refreshes only its group summary');
    const read = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'read', resourceRef: ref,
        input: { messageId } }] });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(groupWrites.at(-1).route, `/conversations/${groupId}/read`);
    const action = (actionId, input, resource = ref) => clients[2].invoke('host', {
      channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId,
        ...(resource ? { resourceRef: resource } : {}), input }],
    });
    assert.equal((await action('create', { name: 'Another group', botIds: ['home-bot', 'away-bot'] }, null)).ok, true);
    assert.equal(groupWrites.at(-1).route, '/conversations');
    assert.deepEqual(groupWrites.at(-1).body.participants, botIds);
    assert.equal((await action('remove-member', { actorId: botIds[0] })).ok, true);
    assert.deepEqual({ route: groupWrites.at(-1).route, actorId: groupWrites.at(-1).actorId,
      action: groupWrites.at(-1).body.action }, { route: `/conversations/${groupId}/members`, actorId: botIds[0], action: 'leave' },
    'an owned companion leaves on its own authority, as on Desktop');
    assert.equal((await action('set-members', { botIds: ['home-bot'] })).ok, true);
    assert.deepEqual(groupWrites.at(-1).body, { operationId: groupWrites.at(-1).body.operationId,
      actorId: botIds[1], action: 'remove' });
    assert.equal((await action('notifications', { mode: 'mentions' })).ok, true);
    assert.equal(groupWrites.at(-1).route, `/conversations/${groupId}/read`);
    assert.equal((await action('delete', { expectedRevision: 1 })).ok, true);
    assert.equal(groupWrites.at(-1).body.archived, true);
    assert.equal((await action('leave', {})).ok, true);
    assert.equal(groupWrites.at(-1).body.action, 'leave');
    held = projectHold;
    try {
      const before = groupWrites.length;
      const denied = await update({ name: 'Must not write', expectedRevision: 1 });
      assert.equal(denied.ok, false);
      assert.equal(groupWrites.length, before);
    } finally { held = null; }
    let reached;
    let releaseSnapshot;
    const atSnapshot = new Promise(resolve => { reached = resolve; });
    beforeGroupSnapshot = () => { reached(); return new Promise(resolve => { releaseSnapshot = resolve; }); };
    const before = groupWrites.length;
    const inFlight = update({ name: 'Old hold generation', expectedRevision: 1 });
    await atSnapshot;
    companionProfileHoldGeneration++;
    releaseSnapshot();
    const stale = await inFlight;
    beforeGroupSnapshot = async () => {};
    assert.equal(stale.ok, false);
    assert.equal(groupWrites.length, before, 'a late preflight cannot write under a new profile generation');
    let snapshots = 0;
    let innerSnapshotReached;
    let releaseInnerSnapshot;
    const waitingForInnerSnapshot = new Promise(resolve => { innerSnapshotReached = resolve; });
    beforeGroupSnapshot = () => ++snapshots === 2
      ? (innerSnapshotReached(), new Promise(resolve => { releaseInnerSnapshot = resolve; })) : Promise.resolve();
    const beforeInner = groupWrites.length;
    const inInnerManagement = update({ name: 'Stale inner management', expectedRevision: 1 });
    await waitingForInnerSnapshot;
    companionProfileHoldGeneration++;
    releaseInnerSnapshot();
    const innerStale = await inInnerManagement;
    beforeGroupSnapshot = async () => {};
    assert.equal(innerStale.ok, false);
    assert.equal(groupWrites.length, beforeInner,
      'a scope change inside group management is rejected before its Chat Server write');
    const send = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ client, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'send', resourceRef: ref,
        input: { text: 'Must not run', clientId: randomUUID() } }] });
    assert.equal(send.ok, false, 'G1 never advertises group execution before G2');
    for (const actionId of ['hide', 'set-assistant']) {
      const result = await action(actionId, {});
      assert.equal(result.ok, false);
      assert.match(result.error.message, /^\[UNSUPPORTED_CAPABILITY\]/);
    }

    let snapshotStarted, unblockSnapshot;
    const reading = new Promise(resolve => { snapshotStarted = resolve; });
    beforeGroupSnapshot = () => { snapshotStarted(); return new Promise(resolve => { unblockSnapshot = resolve; }); };
    const staleGroup = clients[2].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client, ref }] });
    await reading;
    canRegister = false;
    try {
      unblockSnapshot();
      const deniedReplies = await Promise.all([staleGroup, clients[2].invoke('host', {
        channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [{ client, collectionId: 'teammates' }],
      })]);
      for (const denied of deniedReplies) {
        assert.equal(denied.ok, false);
        assert.match(denied.error.message, /^\[PERMISSION_DENIED\]/);
      }
    } finally { canRegister = true; beforeGroupSnapshot = async () => {}; }
    const oldClient = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [BOT_GROUP_CHAT_PRIMITIVE] };
    const oldManifest = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client: oldClient }] });
    assert.equal(oldManifest.result.collections.some(item => item.id === BOT_GROUP_REMOTE_COLLECTION_ID), false,
      'an old phone must not discover a group whose composer it cannot suppress');
    const oldList = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client: oldClient, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }] });
    assert.deepEqual(oldList.result.items, []);
    const oldDetail = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL, args: [{ client: oldClient, ref }] });
    assert.equal(oldDetail.ok, false);
  });
  await t.test('personal Telegram and Lark expose the desktop IM discovery operation without remote credential writes', async () => {
    const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] };
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    const teammates = manifest.result.collections.find(collection => collection.id === 'teammates');
    assert.ok(teammates?.actions?.some(action => action.id === BOT_SETTINGS_ACTION_ID));
    const ask = op => clients[0].invoke('host', { channel: REMOTE_RESOURCE_INVOKE_CHANNEL, args: [{
      client, collectionId: 'teammates', actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op },
    }] });
    const caps = await ask('caps');
    assert.equal(caps.ok, true, JSON.stringify(caps));
    assert.deepEqual(caps.result.result.value.ops, ['caps', 'channels.im.listAdoptable',
      discordStatusOp, discordListOp, discordEditOp]);
    assert.equal(Object.hasOwn(caps.result.result.value, 'officialTelegram'), false);
    assert.deepEqual((await ask('channels.im.listAdoptable')).result.result, {
      ok: true, value: { bots: [
        { channel: 'telegram', identity: '@fixture_bot' },
        { channel: 'feishu', identity: 'fixture_lark_app', service: 'lark' },
      ] },
    });
    assert.equal((await ask('channels.im.add')).result.result.code, 'INVALID_PARAMS');
  });
  await t.test('both same-account controllers use personal Discord settings for the current connection', async () => {
    const ask = async (controller, op, args) => {
      const reply = await controller.invoke('host', discordSettings(op, args));
      assert.equal(reply.ok, true, JSON.stringify(reply));
      return reply.result.result;
    };
    const connection = { connectionId: discordConnection };
    for (const controller of [clients[0], clients[2]]) {
      assert.deepEqual(await ask(controller, discordStatusOp), { ok: true, value: discordStatus });
      assert.deepEqual(await ask(controller, discordListOp, connection), { ok: true, value: discordChannels });
      assert.equal((await ask(controller, 'channels.im.listDiscordChannels', { id: discordConnection })).code, 'INVALID_PARAMS');
    }
    const access = { channels: [{ guildId: '666666666666666666', channelId: '777777777777777777' }] };
    const obsolete = { connectionId: 'obsolete', access };
    assert.equal((await ask(clients[0], discordListOp, obsolete)).code, 'PRECONDITION_FAILED');
    assert.equal((await ask(clients[0], discordEditOp, obsolete)).code, 'PRECONDITION_FAILED');
    held = projectHold;
    try {
      const refused = await clients[0].invoke('host', discordSettings(discordEditOp, { ...connection, access }));
      assert.equal(refused.ok && refused.result.result.ok, false);
      assert.equal(discordWrites, 0);
    } finally {
      held = null;
    }
    assert.deepEqual(await ask(clients[0], discordEditOp, { ...connection, access }),
      { ok: true, value: { ...discordChannels, access } });
    assert.deepEqual(await ask(clients[2], discordListOp, connection), { ok: true, value: { ...discordChannels, access } });
    assert.equal(discordWrites, 1);
  });
  await t.test('advertises the owner-bound teammate collection through the Host relay', async t => {
    t.after(() => { chatDeviceId = 'host'; companionDeviceId = 'host'; companionHome = true;
      homeBotDeviceId = 'host'; onChatActors = () => {}; held = null; });
    for (const id of ['home', 'away', 'unclaimed', 'disabled']) {
      sqlite.prepare(`INSERT INTO sessions(id,title,source,status,working_dir,workspace_kind,created_at,updated_at)
        VALUES (?, 'Conversation', 'bot', 'active', '/project', 'project', 1, 1)`).run(`${id}-session`);
      sqlite.prepare(`INSERT INTO bot_session_links(id,bot_id,session_id,role,created_at)
        VALUES (?, ?, ?, 'canonical', 1)`).run(`${id}-link`, `${id}-bot`, `${id}-session`);
      t.after(() => {
        sqlite.prepare('DELETE FROM bot_session_links WHERE id=?').run(`${id}-link`);
        sqlite.prepare('DELETE FROM sessions WHERE id=?').run(`${id}-session`);
      });
    }
    const client = { protocolVersion: 1, primitives: [], locale: 'en' };
    const list = (i = 2) => clients[i].invoke('host', { channel: REMOTE_RESOURCE_LIST_CHANNEL,
      args: [{ client, collectionId: 'teammates' }] });
    const get = () => clients[1].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL,
      args: [{ client, ref: { collectionId: 'teammates', kind: 'bot', id: 'home-bot' } }] });
    const manifest = await clients[2].invoke('host', { channel: REMOTE_RESOURCE_MANIFEST_CHANNEL, args: [{ client }] });
    assert.equal(manifest.ok, true, JSON.stringify(manifest));
    assert.ok(manifest.result.collections.some(collection => collection.id === 'teammates'));
    assert.deepEqual(chatRoutes, [], 'manifest does not need a Chat Server read');
    const sidebar = await clients[2].invoke('host', { channel: 'local-db:sessions:get-many',
      args: [{ projection: 'sidebar-status', ids: ['home-session', 'away-session', 'task'] }] });
    assert.deepEqual(sidebar, { ok: true, result: { sessions: [{ id: 'task', status: 'idle' }] } });
    assert.deepEqual(chatRoutes, [], 'sidebar status does not need a Chat Server read');
    onChatActors = () => new Promise(resolve => setTimeout(resolve, 20));
    const [roster, concurrentDetail] = await Promise.all([list(), get()]);
    onChatActors = () => {};
    assert.equal(roster.ok, true, JSON.stringify(roster));
    assert.deepEqual(roster.result.items.map(item => item.ref.id), ['home-bot']);
    assert.equal(concurrentDetail.ok, true, JSON.stringify(concurrentDetail));
    const detail = await get();
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.result.display.title, 'Home buddy');
    assert.deepEqual(detail.result.links, [{ rel: 'conversation', target: { kind: 'session', sessionId: 'home-session' } }]);
    assert.equal(detail.result.display.lastReadAt, undefined, 'Host does not claim the Desktop read-receipt action');
    assert.equal(roster.result.items[0].display.teammateActivity, undefined, 'the identity projection does not report live activity');
    assert.deepEqual(chatRoutes, ['/me', '/actors'], 'concurrent callers and a later get share one identity snapshot');
    const { assertCurrent, isFresh, ...home } = await companionEntry.verifyLocalHome('home-bot');
    assert.doesNotThrow(assertCurrent);
    assert.equal(isFresh(), true);
    assert.deepEqual(home, {
      actorId: 'actor-home', humanActorId: 'human', deviceId: 'host',
    }, 'write admission verifies the server home and account');
    assert.equal(await companionEntry.verifyLocalHome('away-bot'), null, 'a remote copy is never this Host’s writer');
    homeBotDeviceId = 'laptop';
    homeClock += 59_999;
    assert.equal((await list()).result.items.length, 1, 'reuse the snapshot before its deadline');
    assert.equal(await companionEntry.verifyLocalHome('home-bot'), null,
      'writes do not trust the roster’s still-fresh read cache after a home move');
    homeClock++;
    const moved = await list();
    assert.deepEqual(moved.result.items, [], 'the next read after expiry observes the new home');
    companionDeviceId = 'different-device';
    const wrongIdentity = await list();
    assert.equal(wrongIdentity.ok, false, 'a mismatched signed-in device cannot claim a home');
    assert.equal(chatRoutes.at(-1), '/me', 'identity mismatch does not read actor details');
    const beforeRetry = chatRoutes.length;
    chatDeviceId = homeBotDeviceId = 'different-device';
    companionHome = false;
    assert.deepEqual((await list()).result.items, [], 'no companion-home capability means no roster even with matching actors');
    assert.deepEqual(chatRoutes.slice(beforeRetry), ['/me'], 'a failed identity read is not cached');
    chatDeviceId = companionDeviceId = homeBotDeviceId = 'host';
    companionHome = true;
    assert.equal((await list()).result.items.length, 1);
    homeBotDeviceId = 'laptop';
    beginAppSessionBoundary()();
    assert.deepEqual((await list()).result.items, [], 'the owner boundary clears a fresh snapshot immediately');
    homeBotDeviceId = 'host';
    setCurrentDbClient(db, 'test-headless-owner');
    assert.equal((await list()).result.items.length, 1, 'a replacement DB lease does not reuse the expired owner projection');
    homeBotDeviceId = 'laptop';
    held = projectHold;
    companionProfileHoldGeneration++;
    assert.deepEqual((await list()).result.items, [], 'profile hold invalidates the pre-hold snapshot');
    held = null;
    homeBotDeviceId = 'host';
    onChatActors = () => { beginAppSessionBoundary()(); };
    const retired = await list();
    assert.equal(retired.ok, false, 'a boundary that completes during actor read cannot publish the retired result');
    onChatActors = () => {};
    assert.equal((await list()).result.items.length, 1, 'the next read uses a fresh snapshot');
  });
  const tags = await clients[2].invoke('host', { channel: 'local-db:task-tags:execute', args: [{ action: 'list' }] });
  assert.deepEqual(tags, { ok: true, result: { tags: [], sessions: [] } });
  await t.test('routes remote Pi subagent control and exact stop to the owning Host', async () => {
    const command = { sessionId: 'task', taskId: 'child-run', action: 'steer', message: 'continue here' };
    const controlled = await clients[0].invoke('host', {
      channel: 'maker:pi-subagent:control', args: [command],
    });
    assert.deepEqual(controlled, { ok: true, result: { ok: true, controlled: 1 } });
    assert.deepEqual(piSubagentControls.map(({ runId, action, message }) => ({ runId, action, message })),
      [{ runId: 'child-run', action: 'steer', message: 'continue here' }]);
    const stopped = await clients[0].invoke('host', {
      channel: 'maker:agent-task:stop', args: ['task', 'child-run'],
    });
    assert.deepEqual(stopped, { ok: true, result: { ok: true } });
    assert.deepEqual(piLiveStops, []);
    assert.deepEqual(piSubagentControls.map(({ runId, action }) => ({ runId, action })),
      [{ runId: 'child-run', action: 'steer' }, { runId: 'child-run', action: 'stop' }]);
    hidePiRunAfterDiscovery = true;
    try {
      const liveStopped = await clients[0].invoke('host', {
        channel: 'maker:agent-task:stop', args: ['task', 'child-run'],
      });
      assert.deepEqual(liveStopped, { ok: true, result: { ok: true } });
      assert.deepEqual(piLiveStops, ['child-run']);
    } finally { hidePiRunAfterDiscovery = false; }
    const followed = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control',
      args: [{ sessionId: 'task', taskId: 'child-run', childId: 'child-1', action: 'follow_up', message: 'one more' }] });
    assert.deepEqual(followed, { ok: true, result: { ok: true, controlled: 1 } });
    assert.equal(piSubagentControls.at(-1).childId, 'child-1');
    piRun.state = 'completed';
    try {
      const resumed = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control',
        args: [{ sessionId: 'task', taskId: 'child-run', childId: 'child-1', action: 'resume', message: 'resume here' }] });
      assert.deepEqual(resumed, { ok: true, result: { ok: true, controlled: 1 } });
      assert.deepEqual(piResumes, [['child-run', 'resume here', 'child-1']]);
      holdDuringPiResume = true;
      try {
        const takeover = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control',
          args: [{ sessionId: 'task', taskId: 'child-run', action: 'resume', message: 'too late' }] });
        assert.equal(takeover.ok, false);
        assert.match(JSON.stringify(takeover.error), /PRECONDITION_FAILED.*HOST_PROFILE_IN_USE_BY_DESKTOP/);
        assert.deepEqual(piResumes, [['child-run', 'resume here', 'child-1']]);
      } finally {
        holdDuringPiResume = false;
        held = null;
      }
    } finally { piRun.state = 'running'; }
    const heldBeforeControl = piSubagentControls.length;
    held = projectHold;
    try {
      const refused = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control', args: [command] });
      assert.equal(refused.ok, false);
      assert.equal(piSubagentControls.length, heldBeforeControl);
    } finally { held = null; }
  });
  await t.test('mobile Pi control adapter routes four actions and separates old channel from capability refusal', async t => {
    const target = { provider: 'pi', deviceId: 'host', sessionId: 'task', runIdOrAlias: 'child-run' };
    const detail = { provider: 'pi', parentToolUseId: 'child-run', logicalAgentId: 'child-run' };
    const mobileInvoke = async (deviceId, channel, args, options) => {
      options?.preSend?.();
      const reply = await clients[0].invoke(deviceId, { channel, args });
      options?.preSend?.();
      if (!reply.ok && reply.error.code === 'IPC_ERROR') throw new Error(reply.error.message);
      if (!reply.ok) throw new DeviceLinkError(reply.error.code, reply.error.message);
      return reply.result;
    };
    const before = piSubagentControls.length;
    const resumedBefore = piResumes.length;
    for (const action of ['steer', 'follow_up', 'stop']) {
      assert.equal(await controlPiSubagent(mobileInvoke, target, detail, action,
        action === 'stop' ? undefined : `${action} from mobile`, 'child-1', () => {}), true);
    }
    assert.deepEqual(piSubagentControls.slice(before).map(({ action, childId }) => [action, childId]),
      [['steer', 'child-1'], ['follow_up', 'child-1'], ['stop', 'child-1']]);
    piRun.state = 'completed';
    try {
      assert.equal(await controlPiSubagent(mobileInvoke, target, detail, 'resume',
        'resume from mobile', 'child-1', () => {}), true);
      assert.deepEqual(piResumes.slice(resumedBefore), [['child-run', 'resume from mobile', 'child-1']]);
      await assert.rejects(controlPiSubagent(mobileInvoke, target, detail, 'steer',
        'too late', 'child-1', () => {}), error =>
        error.message.includes('UNSUPPORTED_CAPABILITY') && !isRemoteSubagentControlUpdateRequired(error));
    } finally { piRun.state = 'running'; }

    const old = new DeviceLinkClient({
      getWsUrl: () => url, getToken: async () => 'synthetic-legacy-host',
      getHello: () => ({ deviceName: 'legacy-host', platform: 'linux', appVersion: 'old', remoteControlEnabled: true }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    t.after(() => old.stop());
    const oldChannels = [];
    old.onFrame(frame => {
      if (frame.kind === 'link-open') old.sendLinkAccept(frame.src, frame.id, { appVersion: 'old', allowlistHash: '' });
      if (frame.kind !== 'invoke') return;
      oldChannels.push(frame.payload.channel);
      old.sendInvokeResult(frame.src, frame.id, { ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${frame.payload.channel}' not allowed remotely` } });
    });
    old.start();
    await waitFor(() => old.getStatus() === 'online');
    await clients[0].openLink('legacy-host', { controllerName: 'ios', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
    await assert.rejects(controlPiSubagent(mobileInvoke, { ...target, deviceId: 'legacy-host' }, detail,
      'steer', 'old host', 'child-1', () => {}), error =>
      error.code === 'CHANNEL_NOT_ALLOWED' && isRemoteSubagentControlUpdateRequired(error));
    assert.deepEqual(oldChannels, ['maker:pi-subagent:control']);
  });
  await t.test('refuses Pi control and exact stop after an owner or hold generation change', async () => {
    const command = { sessionId: 'task', taskId: 'child-run', action: 'steer', message: 'must not write' };
    for (const boundary of ['account', 'profile']) {
      const beforeMailbox = piSubagentControls.length;
      const beforeLive = piLiveStops.length;
      changePiOwnerAfterDiscovery = boundary === 'account';
      changePiGenerationAfterDiscovery = boundary === 'profile';
      try {
        const control = await clients[0].invoke('host', { channel: 'maker:pi-subagent:control', args: [command] });
        assert.equal(control.ok, false, JSON.stringify(control));
        assert.equal(piSubagentControls.length, beforeMailbox);
        changePiOwnerAfterDiscovery = false;
        changePiGenerationAfterDiscovery = false;
        const liveStop = piSubagentControl.getLiveSession('task');
        assert.ok(liveStop);
        if (boundary === 'account') piOwner = { id: 'another-account' };
        else piHoldGeneration++;
        assert.throws(() => liveStop.stopBackgroundTask('child-run'), /Host (account|profile ownership) changed/);
        assert.equal(piLiveStops.length, beforeLive);
      } finally {
        changePiOwnerAfterDiscovery = false;
        changePiGenerationAfterDiscovery = false;
        piOwner = { id: 'first-account' };
        piHoldGeneration = 0;
      }
    }
  });
  const createdDir = path.join(profile, 'mobile-created-project');
  const made = await clients[0].invoke('host', { channel: 'fs:mkdir-p', args: [{ path: createdDir }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(made.result.resolvedPath, createdDir);
  const listing = await clients[0].invoke('host', { channel: 'fs:list-dir', args: [{ path: profile }] });
  assert.equal(listing.ok, true, JSON.stringify(listing));
  assert.equal(listing.result.resolvedPath, profile);
  assert.ok(listing.result.entries.some(entry => entry.name === 'mobile-created-project' && entry.kind === 'dir'));
  const stat = await clients[0].invoke('host', { channel: 'fs:stat-path', args: [{ path: createdDir }] });
  assert.deepEqual(stat.result, { kind: 'dir', resolvedPath: createdDir });
  const refused = await clients[2].invoke('host', { channel: 'maker:set-model', args: ['task', 'release-refusal'] });
  assert.deepEqual(refused, { ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] ' + releaseFailure().message } });
  await t.test('offers fetched branches to a phone without adding them to the local branch list', async () => {
    const seed = path.join(profile, 'branch-origin');
    const repo = path.join(profile, 'branch-picker');
    const git = (cwd, ...args) => execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args,
    ], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull, GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
    git(profile, 'init', '-b', 'main', seed);
    git(seed, 'commit', '--allow-empty', '-m', 'base');
    git(profile, 'clone', seed, repo);
    git(seed, 'switch', '-c', 'feature/example');
    git(seed, 'commit', '--allow-empty', '-m', 'feature');
    git(repo, 'fetch', 'origin');
    git(repo, 'remote', 'add', 'upstream', seed);
    git(repo, 'fetch', 'upstream');
    git(repo, 'symbolic-ref', 'refs/remotes/upstream/alias', 'refs/remotes/upstream/feature/example');
    const ref = 'refs/remotes/origin/feature/example';
    assert.notEqual(git(repo, 'rev-parse', ref), git(repo, 'rev-parse', 'HEAD'));
    const request = { channel: 'worktree:list-branches', args: [{ baseRepo: repo }] };
    const phone = await clients[0].invoke('host', request);
    assert.equal(phone.ok, true, JSON.stringify(phone));
    assert.deepEqual(phone.result.branches, ['main']);
    assert.equal(phone.result.current, 'main');
    assert.deepEqual(phone.result.remoteBranches, [
      ref, 'refs/remotes/origin/main', 'refs/remotes/upstream/feature/example', 'refs/remotes/upstream/main',
    ]);
    const desktop = await clients[2].invoke('host', request);
    assert.deepEqual(desktop.result, { branches: ['main'], current: 'main', remoteDefaultBranch: 'refs/remotes/origin/main' });
  });
  const createdWorktree = await clients[0].invoke('host', { channel: 'worktree:create', args: [{
    sessionId: 'remote-worktree', baseRepo: profile, name: 'remote', sourceBranch: 'main' }] });
  assert.equal(createdWorktree.ok, true, JSON.stringify(createdWorktree));
  assert.equal(worktreeCreates.length, 1);
  assert.equal(worktreeCreates[0].options.awaitFullCheckout, true);
  const replacementSqlite = new Database(sqlite.serialize());
  t.after(() => replacementSqlite.close());
  const replacementDb = createDbClientForHandle({ db: replacementSqlite, drizzle: drizzle(replacementSqlite) });
  const lateWorktreeCalls = [
    { channel: 'worktree:create', args: [{ sessionId: 'remote-worktree-late', baseRepo: profile, name: 'late', sourceBranch: 'main' }] },
    { channel: 'worktree:discard-precreated', args: [{ sessionId: 'remote-worktree-late', recoveryKey: 'fixture-recovery-key-0002' }] },
  ];
  for (const call of lateWorktreeCalls) {
    try {
      afterWorktreeCommit = () => { held = projectHold; };
      const heldAfterCommit = await clients[0].invoke('host', call);
      assert.equal(heldAfterCommit.ok, true, `${call.channel} after a hold: ${JSON.stringify(heldAfterCommit)}`);
      if (call.channel === 'worktree:discard-precreated') {
        assert.deepEqual(heldAfterCommit.result, { discarded: true, branchDeleted: true });
      }
      held = null;
      afterWorktreeCommit = () => setCurrentDbClient(replacementDb, 'test-headless-owner');
      const switchedAfterCommit = await clients[0].invoke('host', call);
      assert.deepEqual(switchedAfterCommit, { ok: false, error: { code: 'IPC_ERROR',
        message: '[OWNER_CHANGED] Worktree request belongs to an inactive account' } }, call.channel);
      setCurrentDbClient(db, 'test-headless-owner');
      let endBoundary = null;
      try {
        afterWorktreeCommit = () => { endBoundary = beginAppSessionBoundary(); return 'mismatch'; };
        const boundaryReply = await clients[0].invoke('host', call);
        assert.deepEqual(boundaryReply, { ok: false, error: { code: 'IPC_ERROR',
          message: '[OWNER_CHANGED] Worktree request belongs to an inactive account' } }, `${call.channel} across an account boundary`);
      } finally {
        endBoundary?.();
      }
      if (call.channel === 'worktree:discard-precreated') {
        setCurrentDbClient(db, 'test-headless-owner');
        afterWorktreeCommit = () => 'mismatch';
        const businessError = await clients[0].invoke('host', call);
        assert.equal(businessError.ok, false);
        assert.match(businessError.error.message, /^\[PERMISSION_DENIED\]/, JSON.stringify(businessError));
        afterWorktreeCommit = () => { setCurrentDbClient(replacementDb, 'test-headless-owner'); return 'mismatch'; };
        const switchedError = await clients[0].invoke('host', call);
        assert.deepEqual(switchedError, { ok: false, error: { code: 'IPC_ERROR',
          message: '[OWNER_CHANGED] Worktree request belongs to an inactive account' } });
      }
    } finally {
      afterWorktreeCommit = null;
      held = null;
      setCurrentDbClient(db, 'test-headless-owner');
    }
  }
  const detected = await clients[0].invoke('host', { channel: 'worktree:detect-cwd', args: [{ cwd: profile }] });
  assert.equal(detected.ok, true, JSON.stringify(detected));
  assert.equal(detected.result.gitInstalled, true);
  assert.equal(detected.result.isGitRepo, false);
  assert.equal(detected.result.supportsRecoveryKeyDiscard, true);
  assert.equal(detected.result.supportsCheckout, false);
  const [providers, defaults] = await Promise.all([
    clients[0].invoke('host', { channel: 'maker:provider:list', args: [] }),
    clients[0].invoke('host', { channel: 'maker:get-new-maker-defaults', args: ['pi'] }),
  ]);
  assert.equal(providers.ok, true, JSON.stringify(providers));
  assert.equal(defaults.ok, true, JSON.stringify(defaults));
  assert.equal(typeof defaults.result, 'object');
  const sent = await clients[0].invoke('host', { channel: 'maker:send', args: ['task', 'hello', {}] });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.result.accepted, true);
  assert.equal(sent.result.sessionId, 'task');
  assert.equal(sent.result.message, 'hello');
  assert.equal(sent.result.sendOpts.expectedClearBoundaryMs, null);
  assert.equal(sent.result.sendOpts.expectedInputGeneration, 0);
  const inTurn = await clients[0].invoke('host', { channel: 'maker:session-in-turn', args: ['task'] });
  assert.equal(inTurn.ok, true, JSON.stringify(inTurn));
  assert.equal(inTurn.result, false);
  const projection = await clients[0].invoke('host', { channel: 'maker:input:get-projection', args: ['task'] });
  assert.equal(projection.ok, true, JSON.stringify(projection));
  assert.equal(projection.result.sessionId, 'task');
  assert.equal(projection.result.turnInProgress, false);
  assert.equal(projection.result.inputDeliveryVersion, undefined);
  const removalPreview = await clients[0].invoke('host', { channel: 'worktree:removal-preview', args: ['task'] });
  assert.deepEqual(removalPreview, { ok: true, result: { hasWorktree: false, dirty: false } });
  const closed = await clients[0].invoke('host', { channel: 'maker:close-session', args: ['task'] });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.deepEqual(closedSessions, ['task']);
  const archived = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { status: 'archived', pinnedAt: null }] });
  assert.deepEqual(archived, { ok: true, result: { id: 'task', status: 'archived', pinnedAt: null } });
  assert.deepEqual(metaPatches.at(-1), { id: 'task', patch: { status: 'archived', pinnedAt: null }, options: undefined });
  const titled = await clients[0].invoke('host', {
    channel: 'local-db:sessions:patch-meta',
    args: ['task', { title: 'Draft title' }, { titleRepeatsInput: true }],
  });
  assert.deepEqual(titled, { ok: true, result: { id: 'task', title: 'Draft title' } });
  assert.deepEqual(metaPatches.at(-1), { id: 'task', patch: { title: 'Draft title' }, options: { remoteTitle: { repeatsInput: true } } });
  const rename = (client, ...options) => client.invoke('host', {
    channel: 'local-db:sessions:patch-meta', args: ['task', { title: 'Renamed' }, ...options],
  });
  const [phone, , computer] = clients;
  for (const [client, options, expected] of [
    [computer, [{ titleRepeatsInput: false }], { remoteTitle: { repeatsInput: false } }],
    [computer, [], { remoteTitle: { repeatsInput: undefined } }],
    [phone, [], undefined],
  ]) {
    assert.equal((await rename(client, ...options)).ok, true);
    assert.deepEqual(metaPatches.at(-1), { id: 'task', patch: { title: 'Renamed' }, options: expected });
  }
  const writesBeforeBadFlag = metaPatches.length;
  for (const options of [{ titleRepeatsInput: 'yes' }, 'yes']) {
    const refused = await rename(computer, options);
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, /INVALID_PARAMS/);
  }
  assert.equal(metaPatches.length, writesBeforeBadFlag);
  const deleted = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { status: 'deleted', deleteTarget: 'task' }] });
  assert.deepEqual(deleted, { ok: true, result: { id: 'task', status: 'deleted' } });
  assert.deepEqual(metaPatches.at(-1), { id: 'task', patch: { status: 'deleted' }, options: { deleteTarget: 'task' } });
  const badField = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { workingDir: '/tmp' }] });
  assert.equal(badField.ok, false);
  await t.test('routes inbox completion to the owning Node Host and dismisses persisted alerts', async t => {
    const sessionId = 'inbox-completion-fixture';
    sqlite.prepare("INSERT INTO sessions (id, title, status, source, pinned_at, last_activity_at, inbox_handled_at, created_at, updated_at) VALUES (?, ?, 'active', 'desktop', 1, 20, 10, 1, 1)")
      .run(sessionId, 'Inbox task');
    sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'error', ?, ?)")
      .run('inbox-error', 'inbox-error-client', sessionId, JSON.stringify({ message: 'Fixture failure' }), Date.now());
    t.after(() => {
      sqlite.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
      sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    });
    const invoke = patch => clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: [sessionId, patch] });
    const handledAt = () => sqlite.prepare('SELECT inbox_handled_at FROM sessions WHERE id = ?').get(sessionId).inbox_handled_at;
    const dismissed = () => sqlite.prepare("SELECT json_extract(content, '$.dismissed') AS dismissed FROM messages WHERE id = 'inbox-error'").get().dismissed;
    const complete = () => invoke({ completeInbox: true });
    assert.equal((await invoke({ completeInbox: true, status: 'archived' })).ok, false);
    held = projectHold;
    try {
      const reply = await complete();
      assert.equal(reply.result?.errorCode, 'PRECONDITION_FAILED', JSON.stringify(reply));
      assert.equal(handledAt(), 10);
    } finally {
      held = null;
    }
    await t.test('keeps new activity and the alert pending when the snapshot is stale', async () => {
      beforeInboxPatch = () => sqlite.prepare('UPDATE sessions SET last_activity_at = 30 WHERE id = ?').run(sessionId);
      try {
        const reply = await complete();
        assert.equal(reply.result?.errorCode, 'PRECONDITION_FAILED', JSON.stringify(reply));
        assert.match(reply.result.message, /Inbox activity changed/);
        assert.equal(handledAt(), 10);
        assert.equal(dismissed(), null);
      } finally { beforeInboxPatch = () => {}; }
    });
    await t.test('refuses an account database swap after admission but before the write', async () => {
      afterInboxAdmission = () => { setCurrentDbClient(db, 'test-headless-owner'); };
      try {
        const reply = await complete();
        assert.deepEqual(reply, { ok: false, error: { code: 'IPC_ERROR', message: '[OWNER_CHANGED] Host account changed before inbox completion' } });
        assert.equal(handledAt(), 10);
        assert.equal(dismissed(), null);
      } finally { afterInboxAdmission = () => {}; }
    });

    await t.test('returns no task data when the account boundary opens after the write', async () => {
      let endBoundary;
      afterInboxPatch = () => { endBoundary = beginAppSessionBoundary(); };
      try {
        const reply = await complete();
        assert.deepEqual(reply, { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_RESULT_UNKNOWN] Inbox completion result cannot be confirmed' } });
        assert.ok(handledAt() > 30);
        assert.equal(dismissed(), null);
      } finally { endBoundary?.(); afterInboxPatch = () => {}; }
    });
    const reply = await complete();
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.result.ok, true, JSON.stringify(reply));
    assert.equal(reply.result.changed[0].mode, 'handled');
    assert.equal(sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId).status, 'active');
    assert.equal(dismissed(), 1);
  });
  const badDiscard = await clients[0].invoke('host', { channel: 'local-db:sessions:patch-meta', args: ['task', { status: 'archived', discardWorktreeChanges: true }] });
  assert.equal(badDiscard.ok, false);
  const genTitle = await clients[0].invoke('host', { channel: 'maker:generate-title', args: [{ message: 'hello', agentKind: 'claude-code', sessionId: 'task' }] });
  assert.deepEqual(genTitle, { ok: true, result: { title: 'Gen title' } });
  const regenTitle = await clients[0].invoke('host', { channel: 'maker:regenerate-title', args: [{ sessionId: 'task' }] });
  assert.deepEqual(regenTitle, { ok: true, result: { title: 'Regen title' } });
  assert.deepEqual(titleCalls, [['generate', { message: 'hello', agentKind: 'claude-code', sessionId: 'task' }], ['regenerate', { sessionId: 'task' }]]);
  const preference = { sessionId: 'task', agent: 'pi', providerId: 'local', model: 'other', fast: 'ultrafast' };
  const savedPreference = await clients[0].invoke('host', { channel: 'maker:set-session-model-pref', args: [preference] });
  assert.equal(savedPreference.ok, true, JSON.stringify(savedPreference));
  assert.deepEqual(sessionPreferenceStages, ['preference.prepareSessionModel', 'preference.applySessionModel']);
  const chosen = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-draft-pref', args: [{
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3.1-pro', active: true,
    markModelChoice: true, selectDraftAgent: true, effort: 'max', fast: true, thinking: false,
  }] });
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(chosen.result.model, 'kimi-k3.1-pro');
  assert.equal(chosen.result.providerId, 'inferx');
  assert.equal(chosen.result.effort, 'max');
  assert.equal(chosen.result.fastMode, true);
  const worktree = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-pref', args: [{ worktreeEnabled: true }] });
  assert.equal(worktree.ok, true, JSON.stringify(worktree));
  assert.equal(worktree.result.pi.worktreeEnabled, true);
  const branchEvents = [];
  const remoteBranchPushes = [];
  let branchFenceSeen = false;
  let branchPluginFenceSeen = false;
  const offBranchHub = hub.subscribe(event => {
    if (event?.type === 'new_maker_worktree_branch_changed') branchEvents.push(event);
  });
  const offRemoteBranch = clients[2].onFrame(frame => {
    if (frame.kind === 'push' && frame.src === 'host' && frame.payload?.channel === 'maker:new-maker-worktree-branch:changed') {
      remoteBranchPushes.push(frame.payload.payload);
    }
    if (frame.kind === 'push' && frame.src === 'host' && frame.payload?.channel === 'local-db:session:error-persisted'
      && frame.payload?.payload?.persistId === 'branch-owner-fence') {
      branchFenceSeen = true;
    }
    if (frame.kind === 'push' && frame.src === 'host' && frame.payload?.channel === 'local-db:session:error-persisted'
      && frame.payload?.payload?.persistId === 'branch-plugin-owner-fence') {
      branchPluginFenceSeen = true;
    }
  });
  let branch;
  try {
    const expectedBranchOwner = broadcastTap.captureDataOwnerBroadcastScope().ownerStamp;
    assert.ok(expectedBranchOwner?.dataOwnerId);
    branch = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-branch-pref', args: [{ baseRepo: '/project', sourceBranch: 'main' }] });
    assert.equal(branch.ok, true, JSON.stringify(branch));
    assert.equal(branch.result.sourceBranch, 'main');
    await waitFor(() => remoteBranchPushes.length >= 1);
    assert.deepEqual(remoteBranchPushes, [branch.result]);
    assert.equal(branchEvents.length, 1);
    assert.deepEqual(branchEvents[0].snapshot, branch.result);
    assert.deepEqual(branchEvents[0].ownerStamp, expectedBranchOwner);
    hub.publish({
      type: 'new_maker_worktree_branch_changed',
      snapshot: { baseRepo: '/project', sourceBranch: 'stale-owner-branch', revision: 99 },
      ownerStamp: { ...expectedBranchOwner, ownerGeneration: expectedBranchOwner.ownerGeneration + 99 },
    });
    hub.publish({ type: 'error_persisted', sessionId: 'task', persistId: 'branch-owner-fence' });
    await waitFor(() => branchFenceSeen);
    assert.deepEqual(remoteBranchPushes, [branch.result]);
    const localRelease = { baseRepo: '/project', sourceBranch: 'release/v2', revision: 2 };
    const localMain = { baseRepo: '/project', sourceBranch: 'main', revision: 3 };
    const staleBranchOwner = { ...expectedBranchOwner, ownerGeneration: expectedBranchOwner.ownerGeneration + 99 };
    hub.publish({ type: 'plugin_push', channel: 'maker:new-maker-worktree-branch:changed',
      payload: { baseRepo: '/project', sourceBranch: 'missing-stamp-branch', revision: 97 } });
    hub.publish({ type: 'plugin_push', channel: 'maker:new-maker-worktree-branch:changed',
      payload: { baseRepo: '/project', sourceBranch: 'stale-owner-branch', revision: 98 }, ownerStamp: staleBranchOwner });
    hub.publish({ type: 'plugin_push', channel: 'maker:new-maker-worktree-branch:changed',
      payload: localRelease, ownerStamp: expectedBranchOwner });
    hub.publish({ type: 'plugin_push', channel: 'maker:new-maker-worktree-branch:changed',
      payload: { baseRepo: '/project', sourceBranch: 'other-account-branch', revision: 99 },
      ownerStamp: { dataOwnerId: 'another-account', ownerGeneration: expectedBranchOwner.ownerGeneration } });
    hub.publish({ type: 'plugin_push', channel: 'maker:new-maker-worktree-branch:changed',
      payload: localMain, ownerStamp: expectedBranchOwner });
    hub.publish({ type: 'error_persisted', sessionId: 'task', persistId: 'branch-plugin-owner-fence' });
    await waitFor(() => branchPluginFenceSeen);
    assert.deepEqual(remoteBranchPushes, [branch.result, localRelease, localMain]);
  } finally {
    offBranchHub();
    offRemoteBranch();
  }
  const branchRead = await clients[0].invoke('host', { channel: 'maker:get-new-maker-worktree-branch-pref', args: [{ baseRepo: '/project' }] });
  assert.equal(branchRead.ok, true, JSON.stringify(branchRead));
  assert.equal(branchRead.result.sourceBranch, 'main');
  const relativeBranch = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-branch-pref', args: [{ baseRepo: 'relative/repo', sourceBranch: 'main' }] });
  assert.equal(relativeBranch.ok, false, JSON.stringify(relativeBranch));
  assert.match(relativeBranch.error?.message ?? '', /baseRepo must be absolute/);
  const emptyBranch = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-worktree-branch-pref', args: [{ baseRepo: '/project', sourceBranch: '' }] });
  assert.equal(emptyBranch.ok, false, JSON.stringify(emptyBranch));
  assert.match(emptyBranch.error?.message ?? '', /sourceBranch is invalid/);
  const safety = await clients[0].invoke('host', { channel: 'maker:git-safety:get', args: [] });
  assert.equal(safety.ok, true, JSON.stringify(safety));
  assert.equal(safety.result.mode, 'existing-git');
  for (const [channel, args] of [
    ['maker:set-effort', ['task', 'low']],
    ['maker:set-permission-mode', ['task', 'auto']],
    ['maker:set-plan-mode', ['task', true]],
    ['maker:set-fast-mode', ['task', true]],
    ['maker:set-thinking-enabled', ['task', false]],
  ]) {
    const reply = await clients[0].invoke('host', { channel, args });
    assert.equal(reply.ok, true, `${channel}: ${JSON.stringify(reply)}`);
  }
  const extraDirs = await clients[0].invoke('host', { channel: 'maker:set-extra-dirs', args: ['task', ['/project/library']] });
  assert.equal(extraDirs.ok, true, JSON.stringify(extraDirs));
  assert.deepEqual(extraDirs.result, ['/project/library']);
  const projectArchive = input => clients[2].invoke('host', { channel: 'local-db:sessions:project-archive',
    args: [{ directory: '/project', ...input }] });
  const removal = await projectArchive({ action: 'archiveOnRemoval', operation: 'apply', sessionId: 'task' });
  assert.equal(removal.ok, false, 'project removal is local to the owning desktop');
  const preview = await projectArchive({ action: 'archive', operation: 'preview' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.deepEqual(preview.result, [{ id: 'task', hasWorktree: false, blocked: null }]);
  sqlite.prepare("UPDATE sessions SET last_turn_inbox_policy = 'silent' WHERE id = 'task'").run();
  const projectPatches = [];
  const offProjectStatus = hub.subscribe(event => {
    if (event.type === 'session_changed' && event.sessionId === 'task') projectPatches.push(event.patch);
  });
  for (const [action, expected] of [['archive', 'archived'], ['unarchive', 'active']]) {
    const result = await projectArchive({ action, operation: 'apply', sessionId: 'task' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.result, 'updated');
    assert.equal(sqlite.prepare("SELECT status FROM sessions WHERE id='task'").pluck().get(), expected);
  }
  offProjectStatus();
  assert.equal(sqlite.prepare("SELECT last_turn_inbox_policy FROM sessions WHERE id = 'task'").pluck().get(), null);
  assert.deepEqual(projectPatches, [{ status: 'archived' }, { status: 'active', lastTurnInboxPolicy: null }]);
  await t.test('refuses remote Worker worktrees on a Host without writing the Worker task', async () => {
    const counts = sqlite.prepare('SELECT COUNT(*) AS count FROM sessions');
    const before = counts.get();
    const reply = await clients[0].invoke('host', { channel: 'maker:orca:remote-worker:worktree:v1', args: [{
      action: 'open', sessionId: 'worktree-worker-target', workerId: 'worktree-worker',
      leadSessionId: 'task', teamId: 'team', workingDir: '/project', title: 'Worker',
      agentKind: 'codex', permissionMode: 'auto',
      lead: { leadSessionId: 'task', leadTitle: 'Lead', workerLabel: 'dev' },
    }] });
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.match(reply.error.message, /UNSUPPORTED_CAPABILITY/);
    assert.deepEqual(counts.get(), before);
  });
  await t.test('project archive allows previews while held and refuses writes at entry and after preflight', async () => {
    const before = sqlite.serialize();
    const assertRefused = async action => {
      const reply = await projectArchive({ action, operation: 'apply', sessionId: 'task' });
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.match(JSON.stringify(reply.error), /PRECONDITION_FAILED.*HOST_PROFILE_IN_USE_BY_DESKTOP/);
      assert.deepEqual(sqlite.serialize(), before);
    };
    try {
      held = projectHold;
      const whileHeld = await projectArchive({ action: 'archive', operation: 'preview' });
      assert.equal(whileHeld.ok, true, JSON.stringify(whileHeld));
      assert.deepEqual(whileHeld.result, preview.result);
      await assertRefused('archive');
      await assertRefused('unarchive');
      held = null;
      holdBeforeProjectWrite = true;
      await assertRefused('archive');
    } finally {
      holdBeforeProjectWrite = false;
      held = null;
    }
  });
  const numericSelections = [
    { channel: 'maker:set-model', args: ['task', 'small', null, null, { effort: null, fastMode: false, confirmedContextWindow: 100 }] },
    { channel: 'maker:switch-session-agent', args: ['task', 'claude-code', 'small', null, null, false, { confirmedContextWindow: 100 }] },
    { channel: 'maker:session:prewarm', args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project', model: 'pi-test', pendingPiRoute: {}, confirmedContextWindow: 100 }] },
  ];
  for (const selection of numericSelections) {
    const rejected = await clients[0].invoke('host', selection);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error.message, /PRECONDITION_FAILED/);
  }
  assert.deepEqual(modelChoices, []);
  const stage = await clients[0].invoke('host', { channel: 'maker:set-model', args: ['task', 'small'] });
  assert.deepEqual(stage.result, { deferred: true });
  assert.deepEqual(modelChoices, [{ id: 'task', model: 'small', origin: 'owner' }]);

  const prepared = await clients[2].invoke('host', { channel: 'maker:session:prewarm',
    args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project' }] });
  assert.deepEqual(prepared.result, { accepted: true, piRuntimePrepared: true }, JSON.stringify(prepared));
  const switched = await clients[2].invoke('host', { channel: 'maker:session:prewarm',
    args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project', model: 'pi-test', pendingPiRoute: { nextInputChars: 45_000 } }] });
  assert.deepEqual(switched.result, { accepted: true, piRuntimePrepared: true, pendingRouteApplied: true });
  const unsupported = await clients[2].invoke('host', { channel: 'maker:session:prewarm',
    args: ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project', model: 'pi-test', pendingPiRoute: { agentDeviceId: 'other' } }] });
  assert.equal(unsupported.ok, false);

  const editOpts = { expectedClearBoundaryMs: null };
  const editArgs = ['task', 'queued'];
  const controller = clients[2];
  const fullEdit = await controller.invoke('host', { channel: 'maker:input:update-content', args: [...editArgs, { text: 'edited' }] });
  assert.equal(fullEdit.error?.code, 'CHANNEL_NOT_ALLOWED');
  const editLock = await controller.invoke('host', { channel: 'maker:input:set-edit-lock', args: [...editArgs, true, editOpts] });
  assert.deepEqual(editLock.result, { sessionId: 'task', clientId: 'queued', locked: true, opts: editOpts });
  const edit = await controller.invoke('host', { channel: 'maker:input:update-text', args: [...editArgs, 'edited', null, null, editOpts] });
  assert.deepEqual(edit.result, { sessionId: 'task', clientId: 'queued', text: 'edited', opts: editOpts });

  const v1 = await clients[0].invoke('host', { channel: 'maker:usage:model-pricing', args: [] });
  assert.deepEqual(v1.result, { 'usd-model': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 } }, JSON.stringify(v1));
  const received = clients.map(() => []);
  clients.forEach((client, i) => client.onFrame(frame => { if (frame.kind === 'push') received[i].push(frame); }));
  duplicateNext = true;
  const queued = await clients[0].invoke('host', { channel: 'maker:input:enqueue', args: ['task', { clientId: 'single', text: 'one' }] });
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.equal(writes, 1, 'a retransmitted frame must not execute twice');
  assert.equal(source.deviceId, 'ios');
  assert.equal(source.platform, 'mobile');
  await waitFor(() => received.every(frames => frames.some(frame => frame.payload.channel === 'maker:input:projection')));
  hub.publish({ type: 'error_persisted', sessionId: 'task', persistId: 'err' });
  await waitFor(() => received.every(frames => frames.some(frame => frame.payload.channel === 'local-db:session:error-persisted')));
  const tapScope = broadcastTap.captureDataOwnerBroadcastScope();
  const forwardedUsageProbes = [
    'usage:session-spend-changed',
    'usage:session-tokens-changed',
    'usage:message-turn-cost',
    'usage:codex-account-changed',
    'usage:claude-subscription-changed',
  ];
  for (const channel of forwardedUsageProbes) broadcastTap.tapWindowBroadcast(channel, { sessionId: 'task' }, tapScope.ownerStamp);
  broadcastTap.tapWindowBroadcast('local-db:session:error-persisted', { sessionId: 'task', persistId: 'tap-probe' }, tapScope.ownerStamp);
  await waitFor(() => received.every(frames => frames.some(frame => JSON.stringify(frame).includes('tap-probe'))));
  await waitFor(() => received.every(frames => {
    const receivedUsageChannels = frames.filter(frame => String(frame.payload?.channel ?? '').startsWith('usage:')).map(frame => frame.payload.channel);
    return forwardedUsageProbes.every(channel => receivedUsageChannels.includes(channel));
  }));
  for (const frames of received) {
    const receivedUsageChannels = frames.filter(frame => String(frame.payload?.channel ?? '').startsWith('usage:')).map(frame => frame.payload.channel);
    for (const channel of forwardedUsageProbes) {
      assert.ok(receivedUsageChannels.includes(channel), `expected ${channel} to be forwarded`);
    }
  }
  const browserEvent = { type: 'tool_use', sessionTurnGeneration: 3, sessionInstanceId: 'fixture-runtime', turnAttemptToken: 'fixture-attempt',
    data: { toolUseId: 'browse-remote', toolName: 'mcp__cindy_browser__call_tool',
      input: { name: 'browser', args: { action: 'open', proxyServer: 'http://fixture-user:fixture-pass@proxy.test:8080' } } } };
  publishAgentEvent(hub, 'task', browserEvent, { inputClientId: 'single' });
  const carries = frame => JSON.stringify(frame).includes('browse-remote');
  await waitFor(() => received.every(frames => frames.some(carries)));
  for (const frames of received) {
    const pushed = frames.filter(carries);
    assert.equal(JSON.stringify(pushed).includes('fixture-pass'), false);
    assert.equal(JSON.stringify(pushed).includes('fixture-attempt'), false);
    assert.ok(JSON.stringify(pushed).includes(JSON.stringify(redactEventForRenderer(browserEvent).data)));
  }
  hold = new Promise(resolve => { release = resolve; });
  const mobileWrite = clients[0].invoke('host', { channel: 'maker:input:enqueue', args: ['task', { clientId: 'during-handoff', text: 'still connected' }] });
  await waitFor(() => writes === 2);
  const startedAt = Date.now() - 252000;
  sqlite.prepare('UPDATE sessions SET active_turn_started_at=? WHERE id=?').run(startedAt, 'task');
  clients[2].stop();
  await waitFor(() => !sockets.has('desktop'));
  release();
  assert.equal((await mobileWrite).ok, true);
  await waitFor(() => received[0].some(frame => frame.payload.channel === 'maker:input:projection'
    && frame.payload.payload.pendingQueue?.[0]?.clientId === 'during-handoff'));
  assert.equal(host.state().status, 'online');
  assert.equal(clients[0].getStatus(), 'online');
  clients[2] = await connect('desktop');
  const clock = await clients[2].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] });
  assert.equal(clock.result.activeTurnStartedAt, startedAt);
  assert.ok(clock.result.turnElapsedMs >= 252000 && clock.result.turnElapsedMs <= Date.now() - startedAt);
  sqlite.prepare('UPDATE sessions SET last_turn_ended_at=? WHERE id=?').run(startedAt + 252731, 'task');
  assert.equal(writes, 2, 'reattaching the desktop must not replay mobile writes');
  hold = undefined;
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held for this test';
  for (const [channel, args] of [['maker:input:enqueue', ['task', { clientId: 'held', text: 'refused' }]],
    ['maker:send', ['task', 'held']], ['maker:set-extra-dirs', ['task', []]], ['maker:create-session', [{}]], ['fs:mkdir-p', [{ path: path.join(profile, 'held-project') }]], ['maker:session:prewarm', ['task', { purpose: 'pi-skill-dispatch', workingDir: '/project' }]],
    [MCP_APPS_INVOKE, ['task', {}]], [PLUGIN_OAUTH_CHANNEL, [{}]]]) {
    const reply = await clients[0].invoke('host', { channel, args });
    assert.equal(reply.ok, false, `${channel}: ${JSON.stringify(reply)}`);
    if (channel !== PLUGIN_OAUTH_CHANNEL)
      assert.ok(JSON.stringify(reply.error).includes('HOST_PROFILE_IN_USE_BY_DESKTOP'), `${channel}: ${JSON.stringify(reply)}`);
  }
  assert.deepEqual([writes, created, appCalls, oauthCalls, piPrewarms], [2, 0, 0, 0, 2], 'nothing reached a handler while held');
  assert.equal((await clients[0].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] })).ok, true, 'reads still answer');
  clients[2].closeLink('host', 'user');
  await waitFor(() => oauthCancelled.includes('desktop'));
  await clients[2].openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  held = null;
  assert.equal((await clients[0].invoke('host', { channel: PLUGIN_OAUTH_CHANNEL, args: [{}] })).ok, true);
  assert.equal(oauthCalls, 1);
  await t.test('keeps a context recovery notice off Device Link and in attached windows and history', async t => {
    const [ios, android] = clients;
    const subscribe = (client, topics) => client.invoke('host', {
      channel: 'device-link:subscribe', args: [{ topics }],
    });
    assert.equal((await subscribe(ios, ['session:task'])).ok, true);
    assert.equal((await subscribe(android, ['session:other-task'])).ok, true);
    const viewTopic = botGroupViewTopic(groupId);
    const readsBeforeView = groupReads.length;
    assert.equal((await subscribe(ios, [viewTopic])).ok, true);
    assert.equal(hasGroupViewer(groupId), true);
    assert.equal(hasGroupViewer(), false, 'a detail hold does not keep the list alive');
    canRegister = false;
    try { assert.equal(hasGroupViewer(groupId), false); } finally { canRegister = true; }
    assert.equal((await ios.invoke('host', { channel: 'device-link:unsubscribe',
      args: [{ topics: [viewTopic] }] })).ok, true);
    assert.equal(hasGroupViewer(groupId), false);
    assert.equal(groupReads.length, readsBeforeView);

    const events = [[], []];
    const readers = [ios, android].map((client, index) => client.onFrame(env => {
      if (env.kind === 'push' && env.src === 'host') events[index].push(env.payload);
    }));
    t.after(() => readers.forEach(off => off()));

    const attached = [];
    let connected = false;
    const server = createHostServer({ instanceId: 'fixture', token: 'synthetic-stream', events: hub, service });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const stop = startHostEventBridge({
      baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'synthetic-stream',
      onConnectionState: state => { connected = state.status === 'connected'; },
      broadcast() {},
      onMessageCreated: event => attached.push(event),
    });
    t.after(async () => {
      stop();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    await waitFor(() => connected);

    sqlite.prepare(`INSERT INTO messages
      (id, session_id, client_id, role, content, agent_meta, created_at)
        VALUES ('fixed-row', 'task', 'original', 'user', '"继续"', '{}', ?)`)
      .run(Date.parse('2026-01-01T00:00:01.000Z'));
    const [stored] = await db.drizzle.select().from(messages).where(eq(messages.id, 'fixed-row'));
    const original = messageToCamel(stored);
    const publish = (row) => hub.publish({ type: 'message_created', sessionId: row.sessionId, messageId: row.id, message: row });
    publish(original);
    const writes = [];
    const logger = { info() {}, warn() {} };
    const recovery = createHostContextRecoveryRollover({ publish: hub.publish, log: logger }, {
      assertCurrent: () => assert.equal(getCurrentDbClientSnapshot()?.client, db),
      drainHistories: () => assert.fail('the pending queue owns recovery'),
      behindDurableWrites: (_id, _label, write) => {
        const pending = Promise.resolve().then(write);
        writes.push(pending);
        return pending;
      },
      coordinator: {
        hasPendingQueuedWork: () => true,
        skippedOversizedInputClientId: (_id, claim) => claim.inputClientId,
        clearError() {},
      },
    });
    const claim = { instanceId: 'fixture', generation: 3, inputClientId: 'original' };
    assert.equal(recovery.claim('task', claim), 'claimed');
    assert.equal(await recovery.tryRecover('task', { reason: 'context-overflow' }, claim), true);
    await Promise.all(writes);

    const next = { ...original, id: 'next-row', clientId: 'next', content: 'the actual question',
      createdAt: '2026-01-01T00:00:03.000Z' };
    publish(next);
    publish({ ...original, id: 'other-row', clientId: 'other-input', sessionId: 'other-task' });
    await waitFor(() => events[0].some(event => event.payload?.message?.id === next.id)
      && events[1].some(event => event.payload?.sessionId === 'other-task')
      && attached.some(event => event.messageId === next.id));
    const forSessions = list => list.filter(event => ['task', 'other-task'].includes(event.payload?.sessionId));
    const mobileFrames = forSessions(events[0]);
    t.diagnostic('L343 Device Link rows ' + JSON.stringify(mobileFrames));
    const attachedRows = attached.filter(event => event.sessionId === 'task');
    const refreshed = { ...original, agentMeta: { inputNotice: 'oversized-input-skipped' } };
    assert.deepEqual(attachedRows.map(({ messageId, message }) => [messageId, message]),
      [[original.id, original], [original.id, refreshed], [next.id, next]]);
    assert.deepEqual(Object.keys(attachedRows[1]).sort(), ['message', 'messageId', 'seq', 'sessionId', 'type']);
    const history = await ios.invoke('host', { channel: 'local-db:messages:list', args: ['task'] });
    assert.equal(history.ok, true);
    assert.deepEqual(history.result.map(({ id, clientId, agentMeta }) => [id, clientId, agentMeta]),
      [[original.id, original.clientId, refreshed.agentMeta]]);
    assert.deepEqual(mobileFrames.map(({ channel, payload }) => [channel, payload.message]), [
      ['local-db:messages:created', original], ['local-db:messages:created', next],
    ]);
    assert.deepEqual(forSessions(events[1]).map(({ channel, payload }) => [channel, payload.sessionId]), [
      ['local-db:messages:created', 'other-task'],
    ]);
  });
  await t.test('source control-off is explained for older targets and does not block a one-way send to a current one', async () => {
    const connectPeer = (id, enabled) => new DeviceLinkClient({ getWsUrl: () => url,
      getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: 'test', remoteControlEnabled: enabled }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    const source = connectPeer('receipt-source', false);
    const desktop = connectPeer('receipt-desktop', true);
    let sourceValidators = 0;
    let desktopWrites = 0;
    let acceptWrites = false;
    const bindDesktop = (peer, remoteControlEnabled, deps) => {
      const registry = createInvokeRegistry();
      registerSessionHandoffHandlers({
        handle: (channel, handler) => registry.register(channel, args => handler(undefined, ...args)),
      }, deps);
      const readDeviceLinkSettings = () => ({
        remoteControlEnabled, remoteDesktopEnabled: false, revokedControllers: [],
        disabledControlDeviceIds: [], lastKnownDeviceNames: {}, keepAwake: false,
      });
      const dispatch = createInboundDispatch({
        app: { getVersion: () => 'test' }, readDeviceLinkSettings,
        ...createRemoteControlAccess({ readDeviceLinkSettings }),
        ...botBoundary, ...sharedTaskDispatch, broadcastTap, setBroadcastTapListener: () => {},
        hasLocalChannel: registry.has,
        dispatchLocalInvoke(channel, args) {
          if (peer === source && args[0]?.action === 'validate-task-action') sourceValidators++;
          return registry.dispatch(channel, args);
        },
      });
      return dispatch.wireInboundDispatch(peer);
    };
    const write = async () => {
      desktopWrites++;
      if (!acceptWrites) throw new Error('receipt refusal must precede writing');
      return { ok: true, agentKind: 'codex', wakeKind: 'queued', targetTitle: null, targetLastUserSendAt: null };
    };
    const offSource = bindDesktop(source, false, { send: write });
    const offDesktop = bindDesktop(desktop, true, {
      send: write, sessionControl: { steerSession: write, updateQueuedMessage: write },
      validate: (device, input, _assertAccess, explainSourceControlDisabled) => verifyTaskActionReceiptRemotely(
        () => desktop.invoke(device, { channel: DL_SESSION_HANDOFF_CHANNEL, args: [{ action: 'validate-task-action', ...input }] }),
        input.release,
        explainSourceControlDisabled,
      ),
    });
    try {
      desktop.start();
      source.start();
      await Promise.all([source.waitUntilOnline(4000), desktop.waitUntilOnline(4000)]);
      let denials = 0;
      sockets.get('receipt-source').on('message', raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.kind === 'invoke-result' && frame.payload?.error?.code === 'REMOTE_DISABLED') denials++;
      });
      const invoke = (deviceId, channel, args, options) => {
        options?.preSend?.();
        return source.invoke(deviceId, { channel, args });
      };
      const legacyInvoke = (...input) => withoutTaskActionLease(input[2], invoke(...input));
      const sender = async () => ({ sessionId: 'receipt-source-task', title: 'Receipt test' });
      const send = createRemoteSessionHandoff({ captureAccess: () => () => {}, invoke: legacyInvoke });
      const remote = createRemoteSessionControl({ captureAccess: () => () => {}, resolveSender: sender, invoke: legacyInvoke });
      const sqliteChanges = () => sqlite.prepare('SELECT total_changes() AS count').get().count;
      const before = { sqlite: sqliteChanges(), control: controlMutations.length, writes };
      async function expectSourceControlOff() {
        for (const deviceId of ['host', 'receipt-desktop']) {
          const target = { kind: 'remote', deviceId, sessionId: 'task' };
          const results = [
            await send(target, { sender, message: 'Remote input' }),
            await remote.steerSession({ ...target, message: 'Remote intervention' }),
            await remote.updateQueuedMessage({ ...target, queuedMessageId: 'fixture-item', message: 'Replacement' }),
          ];
          for (const result of results) assert.deepEqual(result, {
            ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
            message: 'Remote control is off on the computer that started this action. To continue, open the target task and perform the action there.',
          });
        }
      }
      await expectSourceControlOff();
      assert.equal(denials, 6, 'with stale presence the source admission rejects each reverse request');
      for (const target of ['host', 'receipt-desktop']) {
        sockets.get(target).send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: {
          deviceId: 'receipt-source', platform: 'darwin', online: true, remoteControlEnabled: false,
        } }));
      }
      await expectSourceControlOff();
      assert.equal(denials, 6, 'with fresh control-off presence the client rejects before sending a reverse request');
      assert.equal(sourceValidators, 0);
      assert.deepEqual({ sqlite: sqliteChanges(), control: controlMutations.length, writes }, before);
      assert.equal(desktopWrites, 0);

      acceptWrites = true;
      const oneWay = createRemoteSessionHandoff({ captureAccess: () => () => {}, invoke, inboundAccessBlock: () => 'remote-control' });
      const delivered = await oneWay({ kind: 'remote', deviceId: 'receipt-desktop', sessionId: 'task' }, { sender, message: 'One way' });
      assert.equal(delivered.ok, true, JSON.stringify(delivered));
      assert.equal(delivered.replyAccess, 'remote-control');
      assert.equal(desktopWrites, 1);
      assert.equal(sourceValidators, 0);
      assert.equal(denials, 6, 'a leased send never calls the source back');
    } finally {
      offSource(); offDesktop(); source.stop(); desktop.stop();
    }
  });
  await t.test('desktop handoff negotiates catalogs, creates and queues with a live reverse receipt', async t => {
    const desktop = clients[2];
    const releases = [];
    const denyNextValidation = new Set();
    let validateFrames = 0;
    let beforeReceiptValidation = () => {};
    const off = desktop.onFrame(frame => {
      if (frame.kind === 'link-open') desktop.sendLinkAccept(frame.src, frame.id, {
        appVersion: 'test', allowlistHash: 'test', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
      if (frame.kind !== 'invoke' || frame.payload.channel !== DL_SESSION_HANDOFF_CHANNEL) return;
      const [input] = frame.payload.args;
      assert.equal(input.action, 'validate-task-action');
      validateFrames++;
      if (!input.release) beforeReceiptValidation(input.targetSessionId);
      const validation = !input.release && denyNextValidation.delete(input.targetSessionId)
        ? Promise.resolve(false)
        : validateRemoteTaskActionReceipt(frame.src, input);
      void validation.then(valid => {
        if (input.release) releases.push({ target: input.targetSessionId, valid, held: Boolean(held) });
        desktop.sendInvokeResult(frame.src, frame.id, {
          ok: true, result: { valid, ...(input.release ? { released: valid } : {}) },
        });
      });
    });
    try {
      const handoff = args => desktop.invoke('host', { channel: DL_SESSION_HANDOFF_CHANNEL, args });
      const support = await handoff([{ action: 'task-action-capability' }]);
      assert.equal(support.ok, true, JSON.stringify(support));
      assert.equal(support.result.ordinaryCreateVersion, 1);
      assert.equal(support.result.ordinaryCreatePluginEngine, undefined);
      assert.equal(support.result.projectCatalogVersion, 1);
      assert.equal(support.result.taskActionVersion, 1);
      assert.equal(support.result.sessionControlVersion, 1);

      await t.test('a deleted task with an unmatched start has no interruption in the Host runtime probe', async () => {
        await db.drizzle.insert(sessions).values({
          id: 'deleted-control', source: 'desktop', status: 'deleted', agentKind: 'pi',
          createdAt: 1, updatedAt: 302, activeTurnStartedAt: 301, lastTurnEndedAt: 300,
        });
        const result = await handoff([{ action: 'get-runtime', sessionId: 'deleted-control' }]);
        assert.equal(result.result?.ok, true, JSON.stringify(result));
        const { recordStatus, phase, currentTurnActive, attention } = result.result.runtime;
        assert.deepEqual({ recordStatus, phase, currentTurnActive, attention },
          { recordStatus: 'deleted', phase: 'idle', currentTurnActive: false, attention: false });
      });

      await t.test('does not flag a deleted task with a retained error in the Host runtime probe', async () => {
        const sessionId = 'deleted-with-error';
        await db.drizzle.insert(sessions).values({
          id: sessionId, source: 'desktop', status: 'deleted', agentKind: 'pi',
          createdAt: 1, updatedAt: 201, activeTurnStartedAt: 100, lastTurnEndedAt: 200,
        });
        await db.drizzle.insert(messages).values({
          id: 'historical-error', clientId: 'historical-error', sessionId,
          role: 'error', content: '{"message":"historical"}', createdAt: 200,
        });
        const result = await handoff([{ action: 'get-runtime', sessionId }]);
        assert.equal(result.result?.ok, true, JSON.stringify(result));
        const { recordStatus, phase, currentTurnActive, attention, currentActionSummary, lastActivityAtMs } = result.result.runtime;
        assert.deepEqual({ recordStatus, phase, currentTurnActive, attention, currentActionSummary, lastActivityAtMs }, {
          recordStatus: 'deleted', phase: 'idle', currentTurnActive: false,
          attention: false, currentActionSummary: null, lastActivityAtMs: 200,
        });
      });

      await t.test('Desktop Agent controls all ten Host v1 actions through Device Link', async () => {
        const directRuntime = await handoff([{ action: 'get-runtime', sessionId: 'task' }]);
        assert.equal(directRuntime.ok, true, JSON.stringify(directRuntime));
        const remote = createRemoteSessionControl({
          captureAccess: () => () => {},
          resolveSender: async () => ({ sessionId: 'source-task', title: 'Desktop task' }),
          invoke: (_deviceId, channel, args, options) => {
            options?.preSend?.();
            return desktop.invoke('host', { channel, args });
          },
        });
        visibleQueueBlock = { code: 'NOT_FOUND', queuedMessageId: 'queue-head', nextAction: 'list_session_queue' };
        const read = await remote.getSessionRuntime('host', 'task');
        assert.deepEqual(read.runtime?.queueBlock, visibleQueueBlock);
        visibleQueueBlock = undefined;
        assert.equal((await remote.getSessionRuntime('host', 'task')).runtime?.queueBlock, undefined);
        assert.equal(read.ok, true, JSON.stringify(read));
        assert.equal(read.runtime.effectiveProfile.model, 'fixture-model');
        const written = await remote.setSessionRuntime({ deviceId: 'host', sessionId: 'task',
          expectedGeneration: read.runtime.runtimeGeneration, patch: { model: 'fixture-next', agentDeviceId: 'host' } });
        assert.equal(written.ok, true, JSON.stringify(written));
        assert.equal((await remote.getSessionRuntime('host', 'task')).runtime.effectiveProfile.model, 'fixture-next');
        assert.equal(controlProfile.agentDeviceId, null, 'the Host device ID normalizes to local execution');
        assert.equal((await remote.stopSessionTurn('host', 'task')).status, 'requested');
        for (const action of ['pause', 'resume', 'retry', 'compact']) {
          const result = await remote.controlSession({ deviceId: 'host', sessionId: 'task', action });
          assert.equal(result.ok, true, `${action}: ${JSON.stringify(result)}`);
        }
        const queued = { clientId: 'control-q1', text: 'First queued input', persistedContent: 'First queued input',
          origin: { kind: 'session', senderSessionId: 'desktop::source-task', displayText: 'First queued input' },
          chatMessage: { clientId: 'control-q1', role: 'user', content: 'First queued input', createdAt: new Date().toISOString() } };
        controlItems.push(queued);
        const listed = await remote.listSessionQueue('host', 'task');
        assert.equal(listed.ok, true, JSON.stringify(listed));
        assert.deepEqual(listed.messages.map(row => row.queuedMessageId), ['control-q1']);
        assert.equal((await remote.updateQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1', message: 'Edited queued input' })).ok, true);
        assert.equal(controlItems[0].text, 'Edited queued input');
        assert.equal((await remote.moveQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1', position: 0 })).ok, true);
        assert.equal((await remote.steerQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1' })).delivery, 'steered');
        assert.equal((await remote.cancelQueuedMessage({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          queuedMessageId: 'control-q1' })).ok, true);
        assert.equal(controlItems.length, 0);
        const steered = await remote.steerSession({ deviceId: 'host', sessionId: 'task', callerSessionId: 'source-task',
          message: 'Current-turn intervention' });
        assert.equal(steered.ok, true, JSON.stringify(steered));
        assert.deepEqual(controlMutations, ['set-runtime', 'stop-turn', 'pause', 'resume', 'interaction-resume', 'retry', 'compact',
          'queue-update', 'queue-move', 'queue-steer', 'queue-cancel', 'steer']);
        await db.drizzle.insert(sessions).values({ id: 'worker-control', source: 'desktop', status: 'active',
          orcaRole: 'worker', agentKind: 'pi', model: 'fixture-model', title: 'Worker fixture',
          workingDir: '/project', createdAt: 1, updatedAt: 1 }).run();
        const workerRead = await remote.getSessionRuntime('host', 'worker-control');
        assert.equal(workerRead.ok, true, JSON.stringify(workerRead));
        const workerWrite = await remote.setSessionRuntime({ deviceId: 'host', sessionId: 'worker-control',
          expectedGeneration: workerRead.runtime.runtimeGeneration, patch: { effort: 'high' } });
        assert.equal(workerWrite.ok, true, JSON.stringify(workerWrite));
        assert.deepEqual(read.runtime.routeSource, {
          kind: 'local', providerDeviceId: 'local', providerDeviceName: readHostDeviceName(), managedBy: null,
        });
        await db.drizzle.insert(sessions).values({ id: 'acp-control', source: 'desktop', status: 'active',
          agentKind: 'acp', model: 'fixture-model', title: 'Plugin engine fixture',
          workingDir: '/project', createdAt: 1, updatedAt: 1 }).run();
        const writesBefore = controlMutations.length;
        const pluginWrite = await remote.setSessionRuntime({ deviceId: 'host', sessionId: 'acp-control',
          patch: { effort: 'high' } });
        assert.equal(pluginWrite.ok, true, JSON.stringify(pluginWrite));
        assert.equal(controlMutations.length, writesBefore + 1, 'runtime write reaches the plugin-engine task');
      });

      await t.test('a held profile serves v1 reads without restoring or writing the queue', async () => {
        const item = { clientId: 'held-item', text: 'Saved queue input', persistedContent: 'Saved queue input',
          createOpts: { agentKind: 'pi' }, chatMessage: { role: 'user', content: 'Saved queue input' } };
        const legacyItems = ['bot-dm:old', 'bot-delegation-start:old', 'bot-delegation-resume:old',
          'bot-delegation-unpause:old', 'bot-delegation-interject:old', 'bot-delegation-completion:valid']
          .map(clientId => ({ ...item, clientId }));
        await db.drizzle.insert(agentInputQueueSnapshots).values({
          sessionId: 'task', payload: JSON.stringify([item, ...legacyItems]), updatedAt: 1,
        }).run();
        await writeAccountBindings(['task:task'], 'openai', 'default');
        const previousProfile = controlProfile;
        controlProfile = { ...controlProfile, providerId: 'openai' };
        controlProviderGroupBound = true;
        const modelBindings = ownerScopedPath('model-group-session-bindings.json');
        assert.equal(bindModelGroupSession('task', { type: 'route', id: 'fixture-route' }, 'fixture-model'), true);
        fs.renameSync(modelBindings, `${modelBindings}.bak`);
        const sqliteChanges = () => sqlite.prepare('SELECT total_changes() AS count').get().count;
        const beforeSql = sqliteChanges();
        const before = controlMutations.length;
        controlQueueRestored = false;
        try {
          const assertSnapshotQueue = async () => {
            const queue = await handoff([{ action: 'list-queue', sessionId: 'task' }]);
            assert.equal(queue.result?.ok, true, JSON.stringify(queue));
            assert.deepEqual(queue.result.messages.map(({ queuedMessageId, content }) => [queuedMessageId, content]),
              [['held-item', 'Saved queue input'], ['bot-delegation-completion:valid', 'Saved queue input']]);
            assert.equal(controlQueueRestored, false, 'the read does not restore the cold coordinator');
          };
          await assertSnapshotQueue();
          assert.equal(sqliteChanges(), beforeSql);
          held = projectHold;
          const runtime = await handoff([{ action: 'get-runtime', sessionId: 'task' }]);
          assert.equal(runtime.result?.ok, true, JSON.stringify(runtime));
          assert.equal(runtime.result.runtime.routeSource.accountId, 'default');
          assert.equal(runtime.result.runtime.routeSource.managedBy, 'model-group', 'model group takes precedence');
          assert.equal(fs.existsSync(modelBindings), false, 'the read does not restore the model binding file');
          assert.equal(fs.existsSync(`${modelBindings}.bak`), true);
          await assertSnapshotQueue();
          const result = await handoff([{ action: 'control-session', sessionId: 'task', control: { action: 'pause' } }]);
          assert.equal(result.result?.ok, false, JSON.stringify(result));
          assert.equal(result.result.errorCode, 'TASK_ACTION_AUTHORIZATION_EXPIRED');
          assert.equal(controlMutations.length, before);
          assert.equal(sqliteChanges(), beforeSql);
        } finally {
          held = null;
          controlQueueRestored = true;
          controlProfile = previousProfile;
          controlProviderGroupBound = false;
          await db.drizzle.delete(agentInputQueueSnapshots).where(eq(agentInputQueueSnapshots.sessionId, 'task')).run();
        }
      });

      await t.test('a v1 runtime change admitted under an old owner cannot write after account switch', async () => {
        const before = controlGeneration;
        const storedEffort = () => sqlite.prepare('SELECT effort FROM sessions WHERE id = ?').get('worker-control').effort;
        const beforeEffort = storedEffort();
        beforeControlMetaRead = () => {
          beforeControlMetaRead = undefined;
          setCurrentDbClient(db, 'switched-owner');
        };
        try {
          const reply = await handoff([{ action: 'set-runtime', sessionId: 'worker-control', patch: { effort: 'low' } }]);
          assert.equal(reply.result?.errorCode, 'PRECONDITION_FAILED', JSON.stringify(reply));
          assert.equal(controlGeneration, before);
          assert.equal(storedEffort(), beforeEffort);
        } finally {
          beforeControlMetaRead = undefined;
          setCurrentDbClient(db, 'test-headless-owner');
        }
      });

      await t.test('a Worker proxy cannot accept v1 settings as a local execution task', async () => {
        await db.drizzle.insert(sessions).values({ id: 'proxy-control', source: 'desktop', status: 'active',
          orcaRole: 'worker', agentKind: 'pi', model: 'fixture-model', title: 'Worker proxy fixture',
          workingDir: '/project', createdAt: 1, updatedAt: 1 }).run();
        await db.drizzle.insert(orcaTeams).values({ id: 'proxy-control-team', leadSessionId: 'task', createdAt: 1, updatedAt: 1 }).run();
        await db.drizzle.insert(orcaWorkers).values({ id: 'proxy-control-worker', teamId: 'proxy-control-team',
          sessionId: 'proxy-control', executionDeviceId: 'another-device', remoteSessionId: 'actual-worker',
          createdAt: 1, updatedAt: 1 }).run();
        const before = controlGeneration;
        const storedEffort = () => sqlite.prepare('SELECT effort FROM sessions WHERE id = ?').get('proxy-control').effort;
        const beforeEffort = storedEffort();
        const reply = await handoff([{ action: 'set-runtime', sessionId: 'proxy-control', patch: { effort: 'low' } }]);
        assert.equal(reply.result?.errorCode, 'UNSUPPORTED_CAPABILITY', JSON.stringify(reply));
        assert.equal(controlGeneration, before);
        assert.equal(storedEffort(), beforeEffort);
      });

      await t.test('a lost v1 write reply remains unknown and never replays', async () => {
        let submitted = 0;
        const remote = createRemoteSessionControl({ captureAccess: () => () => {},
          resolveSender: async () => ({ sessionId: 'source-task' }),
          invoke: async (_deviceId, channel, args, options) => {
            options?.preSend?.();
            const result = await desktop.invoke('host', { channel, args });
            if (args[0].action === 'control-session') {
              submitted++;
              assert.equal(result.ok, true, JSON.stringify(result));
              throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'reply lost after Host commit'), { inFlight: true });
            }
            return result;
          },
        });
        const result = await remote.controlSession({ deviceId: 'host', sessionId: 'task', action: 'pause' });
        assert.equal(result.errorCode, 'REMOTE_RESULT_UNKNOWN');
        assert.equal(submitted, 1);
        assert.equal(controlPaused, true, 'the committed state is recovered by reading rather than resending');
      });

      await db.drizzle.insert(recentWorkdirs).values({ path: profile, lastUsedAt: 1 }).run();
      const projects = await handoff([{ action: 'list-projects', options: { limit: 1 } }]);
      assert.equal(projects.result?.projects?.[0]?.workingDir, profile, JSON.stringify(projects));
      const models = await desktop.invoke('host', { channel: ORCA_REMOTE_WORKER_MODELS_CHANNEL, args: [{ agent: 'claude-code' }] });
      assert.equal(models.result?.claude_code?.[0]?.id, 'fixture-model', JSON.stringify(models));
      const worker = await desktop.invoke('host', { channel: ORCA_REMOTE_WORKER_CAPS_CHANNEL, args: [] });
      assert.equal(worker.error?.code, 'CHANNEL_NOT_ALLOWED');

      let lastWrite;
      let droppedReceiptTarget;
      let handoffWrites = 0;
      const send = createRemoteSessionHandoff({
        captureAccess: () => () => {},
        invoke: async (_id, channel, args) => {
          if (args[0].taskActionReceipt) {
            lastWrite = args[0];
            handoffWrites++;
          }
          const reply = await withoutTaskActionLease(args, desktop.invoke('host', { channel, args }));
          if (args[0].taskActionReceipt && args[0].sessionId === droppedReceiptTarget) {
            droppedReceiptTarget = undefined;
            throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'Synthetic lost acknowledgement'), { inFlight: true });
          }
          return reply;
        },
      });
      const id = randomUUID();
      const sender = async () => ({ sessionId: 'source-task', title: 'Desktop task' });
      const draft = await clients[0].invoke('host', { channel: 'maker:apply-new-maker-draft-pref', args: [{
        agent: 'claude-code', providerId: 'selected-provider', modelId: 'fixture-model',
        active: true, markModelChoice: true, selectDraftAgent: true,
      }] });
      assert.equal(draft.ok, true, JSON.stringify(draft));
      const create = await send({ deviceId: 'host', sessionId: id }, {
        sender, message: 'First delegated message',
        create: async () => ({ permissionMode: 'ask', projectDir: null }),
      });
      assert.equal(create.ok, true, JSON.stringify(create));
      assert.equal(create.wakeKind, 'created');
      assert.equal(hostHello?.deviceName, deviceName);
      assert.ok(hostHello?.deviceInfo?.osVersion);
      const [stored] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id));
      assert.equal(stored.permissionMode, 'ask');
      assert.equal(stored.model, 'fixture-model');
      assert.equal(stored.providerId, 'selected-provider');
      assert.equal(create.providerId, 'selected-provider');
      const jump = await send({ deviceId: 'host', sessionId: id }, { sender, message: 'Follow-up message' });
      assert.equal(jump.wakeKind, 'queued', JSON.stringify(jump));
      assert.deepEqual(handoffQueue.map(({ id, item, handoff }) => [id, item.text, handoff.origin.senderSessionId]), [
        [id, 'First delegated message', 'desktop::source-task'], [id, 'Follow-up message', 'desktop::source-task'],
      ]);
      await db.drizzle.insert(messages).values([
        { id: 'handoff-user', sessionId: id, role: 'user', content: JSON.stringify('First delegated message'), createdAt: 10 },
        { id: 'handoff-reply', sessionId: id, role: 'assistant', content: JSON.stringify('Result from the Host'), createdAt: 10 },
      ]).run();
      const readHistory = (sessionId, cursor = null) => readChatHistoryMessages({
        sessionIds: [`host::${sessionId}`], workdir: null, fromMs: null, toMs: null, agentKind: null,
        roles: ['user', 'assistant'], includeRewound: false, limit: 1, cursor, order: 'asc',
      }, {
        invokeRemote: (deviceId, channel, args) => desktop.invoke(deviceId, { channel, args }),
        readLocal: () => assert.fail('A qualified ID must not fall back to local history'),
      });
      const firstPage = await readHistory(id);
      assert.equal(firstPage.ok, true, JSON.stringify(firstPage));
      assert.equal(firstPage.page.hasMore, true);
      assert.deepEqual(firstPage.page.items.map(row => [row.sessionId, row.role, row.content]),
        [[`host::${id}`, 'user', 'First delegated message']]);
      const secondPage = await readHistory(id, firstPage.page.nextCursor);
      assert.equal(secondPage.ok, true, JSON.stringify(secondPage));
      assert.equal(secondPage.page.hasMore, false);
      assert.deepEqual(secondPage.page.items.map(row => [row.sessionId, row.role, row.content]),
        [[`host::${id}`, 'assistant', 'Result from the Host']]);
      assert.equal((await readHistory('missing')).errorCode, 'NOT_FOUND');

      const unsupportedPlugin = await send({ deviceId: 'host', sessionId: randomUUID() }, {
        sender, message: 'Plugin engine task',
        create: async () => ({ permissionMode: 'ask', agentKind: 'acp', providerId: 'acp-plugin:antigravity:acp', model: 'gemini-4-neon', projectDir: null }),
      });
      assert.equal(unsupportedPlugin.ok, false, JSON.stringify(unsupportedPlugin));
      assert.equal(unsupportedPlugin.errorCode, 'REMOTE_UNSUPPORTED');
      const bypassPlugin = createRemoteSessionHandoff({
        captureAccess: () => () => {},
        invoke: async (_id, channel, args) => {
          const res = await withoutTaskActionLease(args, desktop.invoke('host', { channel, args }));
          if (args[0]?.action === 'task-action-capability' && res.ok && res.result)
            return { ...res, result: { ...res.result, ordinaryCreatePluginEngine: 1 } };
          return res;
        },
      });
      const hostRejectedPlugin = await bypassPlugin({ deviceId: 'host', sessionId: randomUUID() }, {
        sender, message: 'Bypassed plugin engine task',
        create: async () => ({ permissionMode: 'ask', agentKind: 'acp', providerId: 'acp-plugin:antigravity:acp', model: 'gemini-4-neon', projectDir: null }),
      });
      assert.equal(hostRejectedPlugin.ok, false, JSON.stringify(hostRejectedPlugin));
      assert.equal(hostRejectedPlugin.errorCode, 'UNSUPPORTED_CAPABILITY');
      assert.equal(handoffQueue.length, 2);

      await handoffQueue[1].handoff.taskActionDeliveryGuard.onSettled();
      await assert.rejects(handoffQueue[1].handoff.taskActionDeliveryGuard(), /TASK_ACTION_AUTHORIZATION_EXPIRED/);
      assert.equal((await handoff([lastWrite])).result?.errorCode, 'UNSUPPORTED_CAPABILITY');
      assert.equal(handoffQueue.length, 2);

      await t.test('a leased send reaches the Host without calling the desktop back, and the desktop can revoke it', async () => {
        const leased = createRemoteSessionHandoff({ captureAccess: () => () => {},
          invoke: async (_id, channel, args) => desktop.invoke('host', { channel, args }) });
        const queued = handoffQueue.length;
        const validationsBefore = validateFrames;
        try {
          const delivered = await leased({ deviceId: 'host', sessionId: id }, { sender, message: 'One way to the Host' });
          assert.equal(delivered.ok, true, JSON.stringify(delivered));
          const [{ handoff: item }] = handoffQueue.slice(queued);
          const receipt = item.clientId.replace('remote-task-action:', '');
          await item.taskActionDeliveryGuard();
          const revoked = await handoff([{ action: 'task-action-lease', renew: [], revoke: [receipt] }]);
          assert.deepEqual(revoked.result, { settled: [], unknown: [] });
          await assert.rejects(item.taskActionDeliveryGuard(), /TASK_ACTION_AUTHORIZATION_EXPIRED/);
          assert.equal(validateFrames, validationsBefore);
        } finally {
          handoffQueue.splice(queued);
        }
      });

      await t.test('a visible buddy target reports unsupported without enqueueing', async () => {
        const targets = [
          { id: 'visible-buddy', source: 'bot', hiddenAt: null },
          { id: 'legacy-buddy', source: 'desktop', hiddenAt: null },
          { id: 'hidden-buddy', source: 'bot', hiddenAt: 1 },
        ];
        await db.drizzle.insert(sessions).values(targets.map(target => ({
          ...target, title: 'Fixture buddy', status: 'active', agentKind: 'cc', createdAt: 1, updatedAt: 1,
        }))).run();
        await db.drizzle.insert(botProfiles).values({
          id: 'fixture-buddy', displayName: 'Fixture buddy', status: 'active', createdAt: 1, updatedAt: 1,
        }).run();
        await db.drizzle.insert(botSessionLinks).values(targets.map(target => ({
          id: `link-${target.id}`, botId: 'fixture-buddy', sessionId: target.id, role: 'delegation', createdAt: 1,
          archivedAt: target.id === 'legacy-buddy' ? 1 : null,
        }))).run();
        bindHostUiText(() => ['zh-CN']);
        try {
          for (const sessionId of ['visible-buddy', 'legacy-buddy']) {
            const result = await send({ deviceId: 'host', sessionId }, { sender, message: 'A buddy delegation' });
            assert.deepEqual(result, {
              ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: '当前服务器或电脑暂不支持此操作。',
            }, sessionId);
          }
          for (const sessionId of ['hidden-buddy', 'no-such-buddy']) {
            const result = await send({ deviceId: 'host', sessionId }, { sender, message: 'A buddy delegation' });
            assert.equal(result.errorCode, 'NOT_FOUND');
          }
          assert.equal(handoffQueue.length, 2);
        } finally {
          configureUiText((_key, fallback) => fallback);
        }
      });

      await t.test('delivers to a buddy canonical task only at its registered home', async () => {
        const sessionId = 'b2-home-canonical';
        const persisted = [];
        const previousEnqueue = enqueueHandoff;
        await db.drizzle.insert(sessions).values({ id: sessionId, title: 'Fixture buddy', source: 'bot',
          status: 'active', agentKind: 'cc', createdAt: 1, updatedAt: 1 }).run();
        await db.drizzle.insert(botSessionLinks).values({ id: 'b2-home-link', botId: 'home-bot',
          sessionId, role: 'canonical', createdAt: 1 }).run();
        const input = createInputQueue({
          hub,
          getMaker: () => ({ getSession: () => undefined }),
          getOwner: getCurrentDbClientSnapshot,
          readSession: async id => {
            const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
            return { ...row, companionReady: id === sessionId && homeBotDeviceId === 'host' };
          },
          persistQueueSnapshot: (_id, snapshot) => { persisted.push(snapshot); },
        });
        enqueueHandoff = input.enqueue;
        try {
          await input.setInteractionLock(sessionId, 'test-runtime-busy', true);
          const delivered = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Continue the buddy task',
          });
          assert.equal(delivered.ok, true, JSON.stringify(delivered));
          assert.deepEqual(input.projection(sessionId).pendingQueue.map(item => item.text), ['Continue the buddy task']);
          assert.ok(persisted.length > 0, 'the queue was saved before success returned');
          const afterFirst = persisted.length;
          const repeat = await handoff([lastWrite]);
          assert.equal(repeat.result?.ok, false);
          assert.equal(persisted.length, afterFirst, 'the same receipt cannot enqueue twice');

          droppedReceiptTarget = sessionId;
          const beforeUncertain = handoffWrites;
          const uncertain = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Acknowledge this only once',
          });
          assert.equal(uncertain.errorCode, 'DELIVERY_UNKNOWN', JSON.stringify(uncertain));
          const afterDelivery = persisted.length;
          const history = await readHistory(sessionId);
          assert.equal(history.ok, true, JSON.stringify(history));
          assert.deepEqual(history.page.items, [], 'a queued message is not yet proved by history');
          assert.equal(handoffWrites, beforeUncertain + 1, 'the sender reads without replaying the write');
          assert.equal(persisted.length, afterDelivery);
          assert.deepEqual(input.projection(sessionId).pendingQueue.map(item => item.text),
            ['Continue the buddy task', 'Acknowledge this only once']);

          homeBotDeviceId = 'laptop';
          companionEntry.invalidate();
          const remote = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Do not run the other home’s buddy',
          });
          assert.equal(remote.errorCode, 'UNSUPPORTED_CAPABILITY');
          assert.equal(persisted.length, afterDelivery);

          homeBotDeviceId = 'host';
          companionEntry.invalidate();
          let validations = 0;
          beforeReceiptValidation = target => {
            if (target === sessionId && ++validations === 2) {
              homeBotDeviceId = 'laptop';
              companionEntry.invalidate();
            }
          };
          const moved = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Home moves before the durable queue write',
          });
          assert.equal(moved.errorCode, 'HOST_NOT_READY', JSON.stringify(moved));
          assert.equal(persisted.length, afterDelivery);
          assert.ok(releases.some(release => release.target === sessionId && release.valid), 'refusal releases the receipt');

          homeBotDeviceId = 'host';
          companionEntry.invalidate();
          validations = 0;
          beforeReceiptValidation = target => {
            if (target === sessionId && ++validations === 2) companionProfileHoldGeneration++;
          };
          const heldDuringAdmission = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Profile ownership changes before the durable queue write',
          });
          assert.equal(heldDuringAdmission.errorCode, 'HOST_NOT_READY', JSON.stringify(heldDuringAdmission));
          assert.equal(persisted.length, afterDelivery);

          beforeReceiptValidation = () => {};
          companionEntry.invalidate();
          onChatActors = () => { beginAppSessionBoundary()(); };
          const retired = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Account boundary invalidates the in-flight home check',
          });
          assert.equal(retired.errorCode, 'HOST_NOT_READY', JSON.stringify(retired));
          assert.equal(persisted.length, afterDelivery);
        } finally {
          beforeReceiptValidation = () => {};
          onChatActors = () => {};
          droppedReceiptTarget = undefined;
          homeBotDeviceId = 'host';
          enqueueHandoff = previousEnqueue;
          await input.dispose();
          await db.drizzle.delete(botSessionLinks).where(eq(botSessionLinks.id, 'b2-home-link')).run();
          await db.drizzle.delete(sessions).where(eq(sessions.id, sessionId)).run();
        }
      });

      await t.test('a hold after creation refuses the first message and releases the receipt', async () => {
        const sessionId = randomUUID();
        holdAfterHandoffCreation = sessionId;
        try {
          const result = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Refused after creation',
            create: async () => ({ permissionMode: 'ask', projectDir: null }),
          });
          assert.equal(result.errorCode, 'CREATED_NOT_DELIVERED', JSON.stringify(result));
          assert.deepEqual(releases.filter(entry => entry.target === sessionId), [
            { target: sessionId, valid: true, held: true },
          ]);
        } finally {
          held = null;
          holdAfterHandoffCreation = undefined;
        }

        const createdRows = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
        assert.equal(createdRows.length, 1);
        assert.equal(handoffQueue.some(entry => entry.id === sessionId), false);
        const history = await readHistory(sessionId);
        assert.equal(history.ok, true, JSON.stringify(history));
        assert.deepEqual(history.page.items, []);
        assert.equal((await handoff([lastWrite])).result?.errorCode, 'UNSUPPORTED_CAPABILITY');
      });

      await t.test('creates the task worktree from the requested base and reports what took effect', async () => {
        assert.equal(support.result.ordinaryCreateBaseRef, 1);
        assert.equal(support.result.ordinaryCreateSparseProfile, 1);
        const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-base-')));
        const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
          cwd: repo, stdio: 'ignore', env: { ...process.env,
            GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull,
            GIT_CONFIG_NOSYSTEM: '1' },
        });
        fs.mkdirSync(path.join(profile, 'created-worktree'), { recursive: true });
        try {
          git('init', '--initial-branch=main');
          git('commit', '--allow-empty', '-m', 'base');
          git('branch', 'release/2.x');
          const sessionId = randomUUID();
          const created = await send({ deviceId: 'host', sessionId }, {
            sender, message: 'Work on the release branch',
            create: async () => ({ permissionMode: 'ask', projectDir: null, workingDir: repo, useWorktree: true, baseRef: 'release/2.x' }),
          });
          assert.equal(created.ok, true, JSON.stringify(created));
          assert.equal(created.wakeKind, 'created');
          assert.equal(worktreeCreates.at(-1).request.sourceBranch, 'release/2.x');
          assert.equal(worktreeCreates.at(-1).request.sessionId, sessionId);
          assert.equal(created.worktreeBaseRef, 'release/2.x');
          assert.equal(created.worktreePath, path.join(profile, 'created-worktree'));
          assert.equal(created.agentDeviceId, null);
          const [stored] = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
          assert.equal(stored.worktreePath, path.join(profile, 'created-worktree'));

          fs.mkdirSync(path.join(repo, '.cindy'));
          fs.writeFileSync(path.join(repo, '.cindy', 'worktree-profiles.json'), JSON.stringify({
            default_profile: 'docs', profiles: { docs: { sparse_paths: ['docs/'], lfs_exclude: ['*'] } },
          }));
          const list = (includeDetails, baseRepo = repo) => desktop.invoke('host', {
            channel: 'worktree:list-sparse-profiles', args: [{ baseRepo, ...(includeDetails ? { includeDetails } : {}) }],
          });
          assert.deepEqual((await list(false)).result, { defaultProfile: 'docs', profiles: [{ id: 'docs', pathCount: 1 }] });
          const details = await list(true);
          assert.deepEqual(details.result?.profiles, [{ id: 'docs', pathCount: 1, sparsePaths: ['docs'], skipLfsSmudge: true }]);
          const linked = path.join(repo, '.cindy-worktrees', 'linked');
          git('worktree', 'add', '--detach', linked, 'main');
          const subdir = path.join(linked, 'docs');
          fs.mkdirSync(subdir);
          const registry = path.join(profile, 'worktrees.json');
          const backup = JSON.stringify({ worktrees: { [sessionId]: { sessionId, baseRepo: repo, path: linked } } });
          assert.equal(fs.existsSync(registry), false);
          fs.writeFileSync(registry + '.bak', backup, { flag: 'wx' });
          try {
            assert.deepEqual((await list(true, subdir)).result, details.result);
            assert.equal(fs.existsSync(registry), false);
            assert.equal(fs.readFileSync(registry + '.bak', 'utf8'), backup);
          } finally {
            fs.rmSync(registry + '.bak', { force: true });
          }
          const sparse = await send({ deviceId: 'host', sessionId: randomUUID() }, {
            sender, message: 'Work on documentation',
            create: async () => ({ permissionMode: 'ask', projectDir: null, workingDir: repo, useWorktree: true,
              baseRef: 'release/2.x', sparseProfile: details.result.defaultProfile }),
          });
          assert.equal(sparse.worktreeSparseProfile, 'docs', JSON.stringify(sparse));
          assert.equal(worktreeCreates.at(-1).request.sparseProfile, 'docs');
          assert.equal(worktreeCreates.at(-1).request.sourceBranch, 'release/2.x');

          const attempts = worktreeCreates.length;
          for (const create of [
            { sparseProfile: 'docs' },
            { useWorktree: true, baseRef: '--upload-pack=evil' },
            { baseRef: 'release/2.x' },
          ]) {
            const refusedId = randomUUID();
            const refused = await send({ deviceId: 'host', sessionId: refusedId }, {
              sender, message: 'Refused base',
              create: async () => ({ permissionMode: 'ask', projectDir: null, workingDir: repo, ...create }),
            });
            assert.equal(refused.errorCode, 'INVALID_ARGS', JSON.stringify(refused));
            assert.equal((await db.drizzle.select().from(sessions).where(eq(sessions.id, refusedId))).length, 0);
          }
          assert.equal(worktreeCreates.length, attempts);
        } finally {
          fs.rmSync(repo, { recursive: true, force: true });
        }
      });

      await t.test('settles pre-acceptance rejections but retains receipts after uncertain queue writes', async () => {
        let failure;
        let stopping;
        const originalEnqueue = enqueueHandoff;
        const input = createInputQueue({
          hub,
          getMaker: () => ({ getSession: () => undefined }),
          getOwner: getCurrentDbClientSnapshot,
          readSession: async sessionId => {
            const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
            if (failure === 'precondition') throw createIpcError('PRECONDITION_FAILED', 'Before admission');
            if (failure === 'cancelled') stopping = input.stop(sessionId);
            if (failure === 'expired') denyNextValidation.add(sessionId);
            return row;
          },
          persistQueueSnapshot: async () => {
            if (failure === 'after acceptance') throw createIpcError('PRECONDITION_FAILED', 'Queue write was not confirmed');
          },
        });
        enqueueHandoff = input.enqueue;
        try {
          for (const boundary of ['precondition', 'cancelled', 'expired', 'after acceptance']) {
            const sessionId = randomUUID();
            failure = boundary;
            const result = await send({ deviceId: 'host', sessionId }, {
              sender, message: 'First message at the queue boundary',
              create: async () => ({ permissionMode: 'ask', projectDir: null }),
            });
            await stopping;
            const uncertain = boundary === 'after acceptance';
            assert.equal(result.errorCode, uncertain ? 'DELIVERY_UNKNOWN' : 'CREATED_NOT_DELIVERED', boundary);
            assert.deepEqual(releases.filter(entry => entry.target === sessionId),
              uncertain ? [] : [{ target: sessionId, valid: true, held: false }], boundary);
            assert.equal(input.projection(sessionId).pendingQueue.length, uncertain ? 1 : 0, boundary);
            assert.equal((await handoff([lastWrite])).result?.errorCode,
              uncertain ? 'DELIVERY_UNKNOWN' : 'UNSUPPORTED_CAPABILITY', boundary);
          }
        } finally {
          failure = undefined;
          enqueueHandoff = originalEnqueue;
          await input.dispose();
        }
      });
    } finally { off(); }
  });
  await t.test('serves message windows and buddy threads over an authorized device link', async () => {
    const mobile = clients[0];
    const windowChannel = 'local-db:messages:around';
    const threadChannel = 'maker:bot-direct-message-thread:get';
    const invoke = (channel, ...args) => mobile.invoke('host', { channel, args });
    sqlite.prepare('INSERT INTO sessions(id, source, status, created_at, updated_at, cleared_at) VALUES (?,?,?,?,?,?)')
      .run('window-task', 'desktop', 'active', 1, 1, 20);
    insertMessage.run('window-cleared', 'window-task', 'window-c0', 'user', 'old', 10);
    insertMessage.run('window-anchor', 'window-task', 'window-c1', 'user', 'first', 30);
    insertMessage.run('window-after', 'window-task', 'window-c2', 'assistant', 'second', 40);
    const window = await invoke(windowChannel, 'window-task', 'window-anchor', { radius: 1 });
    assert.equal(window.ok, true, JSON.stringify(window));
    assert.deepEqual(window.result.map(message => message.id), ['window-anchor', 'window-after']);
    const cleared = await invoke(windowChannel, 'window-task', 'window-cleared');
    assert.equal(cleared.ok, false);
    assert.match(cleared.error.message, /^\[NOT_FOUND\]/);

    const now = Date.now();
    await db.drizzle.insert(botDirectMessageThreads).values({ id: 'device-thread', botAId: 'home-bot', botBId: 'away-bot',
      status: 'active', messageCount: 1, maxMessages: 20, expiresAt: now + 60_000, createdAt: now, updatedAt: now });
    await db.drizzle.insert(botDirectMessages).values({ id: 'device-message', threadId: 'device-thread', sequence: 1,
      senderBotId: 'home-bot', recipientBotId: 'away-bot', senderName: 'Local label', recipientName: 'Away copy',
      deliveryStatus: 'delivered', content: 'hello', createdAt: now });
    const buddy = await invoke(threadChannel, 'device-thread', 'home-bot');
    assert.equal(buddy.ok, true, JSON.stringify(buddy));
    assert.equal(buddy.result.ok, true, JSON.stringify(buddy.result));
    assert.deepEqual(buddy.result.thread.messages.map(message => message.content), ['hello']);
    const nonParticipant = await invoke(threadChannel, 'device-thread', 'unclaimed-bot');
    assert.equal(nonParticipant.ok, true, JSON.stringify(nonParticipant));
    assert.equal(nonParticipant.result.errorCode, 'NOT_FOUND');
  });
  await t.test('confirms an already committed mobile input and sends the next exactly once', async t => {
    const { createDurableOutbox, createDurableOutboxDelivery, readLegacyOutboxHistory,
      invokeWithHistoryViewCapability } = loadMobileOutbox();
    const sessionId = 'outbox-task';
    const channel = 'local-db:messages:around-client-id';
    const view = 'local-db:messages:view';
    sqlite.prepare('INSERT INTO sessions(id, source, status, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(sessionId, 'desktop', 'active', 1, 1);
    const mobile = clients[0];
    const count = clientId => sqlite.prepare('SELECT count(*) AS n FROM messages WHERE session_id=? AND client_id=?')
      .get(sessionId, clientId).n;
    const rpc = (target, channel, args) => mobile.invoke(target, { channel, args });

    async function followup(target, firstState, { saved = true, suffix = '', cacheCaughtUp = () => true, includeNext = true } = {}) {
      const first = [target, suffix, 'first'].filter(Boolean).join('-');
      const next = [target, suffix, 'next'].filter(Boolean).join('-');
      const commitFirst = () => insertMessage.run(randomUUID(), sessionId, first, 'user', 'first input', 100);
      if (saved) commitFirst();
      const data = new Map();
      const store = createDurableOutbox({
        getAllKeys: async () => [...data.keys()],
        getItem: async key => data.get(key) ?? null,
        setItem: async (key, value) => { data.set(key, value); },
        removeItem: async key => { data.delete(key); },
      });
      const message = (clientId, createdAt) => ({
        version: 1, accountId: 'test-account', deviceId: target, createdAt, state: 'queued', uploads: [],
        item: { sessionId, clientId, text: 'follow-up input', attachmentSlots: [] },
      });
      await store.activate('test-account');
      await store.add({
        ...message(first, 1), state: firstState,
        prepared: { clientId: first, text: 'first input' }, enqueueStarted: true, sendAtMs: 1,
      });
      if (includeNext) await store.add(message(next, 2));
      const calls = [];
      const invoke = async (destination, name, args) => {
        calls.push([destination, name, ...args]);
        const reply = await rpc(destination, name, args);
        if (!reply.ok) throw new DeviceLinkError(reply.error.code, reply.error.message);
        return reply.result;
      };
      const enqueued = [];
      const delivery = createDurableOutboxDelivery({
        store, isCurrent: () => true, canRun: () => true,
        projection: r => invoke(target, 'maker:input:get-projection', [sessionId, { deliveryClientIds: [r.item.clientId] }]),
        prepare: async r => ({ clientId: r.item.clientId, text: r.item.text }),
        enqueue: r => {
          enqueued.push(r.item.clientId);
          return invoke(target, 'maker:input:enqueue', [sessionId, r.prepared, { sendAtMs: r.sendAtMs }]);
        },
        history: async r => (await invoke(target, channel, [sessionId, r.item.clientId, { radius: 1 }]))
          .some(row => row.clientId === r.item.clientId && row.role === 'user'),
        legacyHistory: async r => Boolean(await readLegacyOutboxHistory(r, (device, name, args) =>
          invokeWithHistoryViewCapability(name, async () => ({ capabilities: [] }),
            () => invoke(device, name, args), true))),
        cacheHistory: async r => cacheCaughtUp(r.item.clientId, first),
        bindProjection: () => () => {}, cleanup: async () => {},
        retryable: () => false, describe: error => error.message,
      });
      const run = async () => {
        delivery.wake();
        await delivery.run();
      };
      return { first, next, enqueued, store, run, commitFirst, calls, stop: delivery.stop };
    }

    const legacy = new DeviceLinkClient({
      getWsUrl: () => url, getToken: async () => 'synthetic-legacy-host',
      getHello: () => ({ deviceName: 'legacy-host', platform: 'linux', appVersion: 'test', remoteControlEnabled: true }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    t.after(() => legacy.stop());
    const legacyRoutes = new Map([
      [view, ([sid, opts]) => service('/api/messages/history-view', { sessionId: sid, opts })],
      ['maker:input:get-projection', ([sid]) => service('/api/input/projection', { sessionId: sid })],
      ['maker:input:enqueue', ([sid, item]) => service('/api/input/enqueue', { sessionId: sid, item })],
    ]);
    legacy.onFrame(async frame => {
      if (frame.kind === 'link-open') {
        legacy.sendLinkAccept(frame.src, frame.id, { appVersion: 'test', allowlistHash: '' });
      } else if (frame.kind === 'invoke') {
        const handle = legacyRoutes.get(frame.payload.channel);
        if (!handle) {
          legacy.sendInvokeResult(frame.src, frame.id,
            { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: "legacy peer does not support this channel" } });
          return;
        }
        try {
          const { body } = await handle(frame.payload.args);
          legacy.sendInvokeResult(frame.src, frame.id, { ok: true, result: body });
        } catch (error) {
          legacy.sendInvokeResult(frame.src, frame.id, { ok: false, error: { code: 'IPC_ERROR', message: error.message } });
        }
      }
    });
    legacy.start();
    await waitFor(() => legacy.getStatus() === 'online');
    const accepted = await mobile.openLink('legacy-host', { controllerName: 'ios', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
    assert.equal(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1) ?? false, false);

    await t.test('old Host confirms with one page even while local history is catching up', async t => {
      let cacheReady = false;
      const f = await followup('legacy-host', 'confirming', { cacheCaughtUp: (id, head) => id !== head || cacheReady });
      t.after(f.stop);
      await f.run();
      assert.deepEqual(f.store.getSnapshot().map(r => r.state), ['host-owned', 'queued']);
      assert.equal(f.store.getSnapshot()[0].historyConfirmed, true);
      assert.deepEqual(f.calls.filter(([, name]) => name === view), [
        ['legacy-host', view, sessionId, { lazyDetails: true }],
      ]);
      await f.run();
      assert.deepEqual(f.enqueued, [f.next]);
      assert.equal(count(f.first), 1);
      assert.equal(count(f.next), 1);
      assert.equal(f.calls.filter(([, name, , clientId]) => name === channel && clientId === f.first).length, 1);
      cacheReady = true;
      await f.run();
      assert.deepEqual(f.store.getSnapshot(), []);
    });

    await t.test('a legacy miss waits for a read-only recheck before releasing the next input', async t => {
      const f = await followup('legacy-host', 'confirming', { saved: false, suffix: 'recheck' });
      t.after(f.stop);
      await f.run();
      await f.run();
      assert.deepEqual(f.enqueued, []);
      assert.deepEqual(f.store.getSnapshot().map(r => [r.item.clientId, r.state, r.historyConfirmation]), [
        [f.first, 'failed', 'unconfirmed'], [f.next, 'queued', undefined],
      ]);
      const reads = f.calls.filter(([, name]) => name === view);
      assert.equal(reads.length, 1);
      assert.equal(count(f.first), 0);
      assert.equal(count(f.next), 0);

      await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
      await f.run();
      assert.equal(f.store.getSnapshot()[0].historyConfirmation, 'unconfirmed');
      assert.deepEqual(f.enqueued, []);
      assert.equal(count(f.first), 0);
      assert.equal(count(f.next), 0);

      f.commitFirst();
      await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
      await f.run();
      assert.deepEqual(f.enqueued, []);
      assert.equal(f.calls.filter(([, name]) => name === view).length, 3);
      assert.deepEqual(f.calls.filter(([, name]) => name === channel)
        .map(([target, , task, clientId]) => [target, task, clientId]),
      Array.from({ length: 3 }, () => ['legacy-host', sessionId, f.first]));
      await f.run();
      assert.deepEqual(f.enqueued, [f.next]);
      assert.equal(count(f.first), 1);
      assert.equal(count(f.next), 1);
    });

    for (const inQueue of [false, true]) {
      await t.test(`rechecks a missing history row ${inQueue ? 'still in' : 'absent from'} the Host queue`, async t => {
        const f = await followup('host', 'failed', { saved: false, suffix: inQueue ? 'pending' : 'missing' });
        t.after(f.stop);
        if (inQueue) outboxPending.push({ clientId: f.first });
        try {
          const miss = await rpc('host', channel, [sessionId, f.first, { radius: 1 }]);
          assert.equal(miss.ok, false);
          assert.equal(miss.error.code, 'NOT_FOUND');
          await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
          await f.run();
          if (inQueue) {
            const firstRecord = f.store.getSnapshot()[0];
            assert.equal(firstRecord.state, 'failed');
            assert.equal(firstRecord.historyConfirmation, 'unconfirmed');
            await f.run();
            assert.deepEqual(f.enqueued, []);
            assert.equal(count(f.first), 0);
            assert.equal(count(f.next), 0);
            return;
          }

          for (let pass = 0; pass < 4; ++pass) await f.run();
          assert.deepEqual(f.enqueued, [f.first, f.next]);
          assert.equal(count(f.first), 1);
          assert.equal(count(f.next), 1);
          assert.deepEqual(f.store.getSnapshot(), []);
        } finally {
          if (inQueue) outboxPending.pop();
        }
      });
    }

    await t.test('socket close distinguishes committed and undelivered mobile input', async t => {
      for (const committed of [true, false]) {
        const f = await followup('host', 'failed', {
          saved: false, includeNext: false, cacheCaughtUp: () => false,
          suffix: committed ? 'socket-committed' : 'socket-undelivered',
        });
        t.after(f.stop);
        let writeRequestId;
        const old = sockets.get('ios');
        const closedEvent = once(old, 'close');
        cutOutboxFrame = (id, frame) => {
          if (id === 'ios' && frame.kind === 'invoke') {
            const wrapped = parseTransportPayload(frame.payload);
            const payload = wrapped ? JSON.parse(wrapped.data) : frame.payload;
            if (payload.channel !== 'maker:input:enqueue' || payload.args[1]?.clientId !== f.first) return false;
            writeRequestId = frame.id;
            if (committed) return false;
          } else if (!(committed && id === 'host' && frame.kind === 'invoke-result'
              && frame.dst === 'ios' && writeRequestId && frame.id === writeRequestId)) {
            return false;
          }
          cutOutboxFrame = () => false;
          outboxDisconnectSocket = old;
          old.terminate();
          return true;
        };
        try {
          await assert.rejects(mobile.invoke('host', {
            channel: 'maker:input:enqueue',
            args: [sessionId, { clientId: f.first, text: 'socket recovery fixture' }, { sendAtMs: 1 }],
          }, 450), e => e instanceof DeviceLinkError);
          const [closeCode] = await closedEvent;
          assert.equal(closeCode, 1006);
          assert.equal(count(f.first), Number(committed));
          await waitFor(() => sockets.get('ios') && sockets.get('ios') !== old && mobile.getStatus() === 'online');
          await mobile.openLink('host', { controllerName: 'ios', protocolVersion: PROTOCOL_VERSION,
            appVersion: 'test', capabilities: [CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1] });

          const before = sqlite.prepare('SELECT total_changes() AS count').get().count;
          await f.store.update(f.store.getSnapshot()[0], { historyConfirmation: 'requested' });
          await f.run();
          const exactRead = f.calls.find(([, name]) => name === channel);
          assert.deepEqual(exactRead, ['host', channel, sessionId, f.first, { radius: 1 }]);
          const retained = f.store.getSnapshot().find(row => row.item.clientId === f.first);
          if (committed) {
            assert.ok(!retained || retained.historyConfirmed);
            assert.deepEqual(f.enqueued, []);
            assert.equal(sqlite.prepare('SELECT total_changes() AS count').get().count, before);
          } else {
            assert.notEqual(retained?.state, 'failed');
            assert.deepEqual(f.enqueued, [f.first]);
          }
          assert.equal(count(f.first), 1);
        } finally {
          cutOutboxFrame = () => false;
          outboxDisconnectSocket = undefined;
        }
      }
    });

    const f = await followup('host', 'failed');
    t.after(f.stop);
    for (let pass = 0; pass < 4; ++pass) await f.run();
    const { first, next } = f;
    assert.deepEqual(f.enqueued, [next], 'the confirmed first message must release the next FIFO entry');
    assert.equal(count(first), 1);
    assert.equal(count(next), 1);
    assert.deepEqual(f.store.getSnapshot(), []);
    assert.equal(f.calls.some(([, name]) => name === view), false);

    held = projectHold;
    try {
      const around = await rpc('host', channel, [sessionId, first, { radius: 0, contentCharLimit: 5 }]);
      assert.equal(around.ok, true, JSON.stringify(around));
      assert.deepEqual(around.result.map(row => [row.clientId, row.content]), [[first, '…nput']]);
      const notFound = async (...args) => {
        const reply = await rpc('host', channel, args);
        assert.equal(reply.ok, false);
        assert.match(reply.error.message, /^\[NOT_FOUND\]/);
      };
      await notFound('task', first);
      await notFound(sessionId, sqlite.prepare('SELECT id FROM messages WHERE client_id=?').get(next).id);
      sqlite.prepare('UPDATE messages SET rewind_at=? WHERE session_id=? AND client_id=?').run(201, sessionId, next);
      await notFound(sessionId, next);
      sqlite.prepare('UPDATE sessions SET cleared_at=? WHERE id=?').run(100, sessionId);
      await notFound(sessionId, first);
    } finally { held = null; }
    assert.equal(count(first), 1, 'confirmation reads do not mutate the stored messages');
    assert.equal(count(next), 1);
  });
  await host.revoke('ios');
  const revokedHistory = await clients[0].invoke('host', { channel: DL_HISTORY_QUERY_CHANNEL,
    args: [{ tool: 'list_sessions', args: {} }] });
  assert.equal(revokedHistory.ok, false);
  const groupReadsBeforeRevocation = groupReads.length;
  const revokedGroup = await clients[0].invoke('host', { channel: REMOTE_RESOURCE_GET_CHANNEL,
    args: [{ client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [BOT_GROUP_CHAT_PRIMITIVE] },
      ref: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group', id: groupId } }] }).catch(error => ({ ok: false, error }));
  assert.equal(revokedGroup.ok, false);
  assert.equal(groupReads.length, groupReadsBeforeRevocation, 'a revoked controller cannot read the Chat Server through Host');
  const revokedControl = await clients[0].invoke('host', { channel: DL_SESSION_HANDOFF_CHANNEL,
    args: [{ action: 'get-runtime', sessionId: 'task' }] }).catch(error => ({ denied: error }));
  assert.ok(revokedControl.denied || revokedControl.ok === false, 'revoked controllers cannot read v1 runtime');
  await t.test('the revoked controller cannot retry personal Telegram status, offline or discovery', async () => {
    const calls = telegramOfflineCalls;
    for (const request of personalTelegramInvokes()) {
      const reply = await clients[0].invoke('host', request).catch(error => ({ ok: false, error }));
      assert.equal(reply.ok, false, request.channel);
      assert.equal(reply.error.code, 'ACCESS_REVOKED', request.channel);
    }
    assert.equal(telegramOfflineCalls, calls);
  });
  const beforeDiscordRetry = discordWrites;
  const revokedDiscord = await clients[0].invoke('host', discordSettings(discordEditOp,
    { connectionId: discordConnection, access: { channels: [] } })).catch(error => ({ ok: false, error }));
  assert.equal(revokedDiscord.ok, false);
  assert.equal(revokedDiscord.error.code, 'ACCESS_REVOKED');
  assert.equal(discordWrites, beforeDiscordRetry);
  const denied = await clients[0].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] }).catch(error => ({ denied: error }));
  assert.ok(denied.denied || denied.ok === false);
  const neighbor = await clients[1].invoke('host', { channel: 'local-db:sessions:get', args: ['task'] });
  assert.equal(neighbor.ok, true);
  assert.equal(neighbor.result.id, 'task');
  assert.equal(neighbor.result.turnElapsedMs, 252731);
  const forbidden = await clients[2].invoke('host', { channel: 'host:execute-arbitrary', args: [] }).catch(error => ({ denied: error }));
  assert.ok(forbidden.denied || forbidden.ok === false);
  const disconnected = once(sockets.get('host'), 'close');
  await host.setEnabled(false);
  await disconnected;
  assert.equal(host.state().status, 'stopped');
  assert.equal(host.state().controllers.length, 0);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  const previousLongName = process.env.CINDY_HOST_DEVICE_NAME;
  process.env.CINDY_HOST_DEVICE_NAME = 'x'.repeat(100);
  try {
    hostHello = undefined;
    await host.setEnabled(false);
    await host.setEnabled(true);
    await waitFor(() => host.state().status === 'online' && typeof hostHello?.deviceName === 'string');
    assert.ok(hostHello.deviceName.length <= 64);
  } finally {
    if (previousLongName === undefined) delete process.env.CINDY_HOST_DEVICE_NAME;
    else process.env.CINDY_HOST_DEVICE_NAME = previousLongName;
  }

  await clients[1].openLink('host', { controllerName: 'android', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  hold = new Promise(resolve => { release = resolve; });
  const pendingWrites = writes + 1;
  const inFlight = clients[1].invoke('host', { channel: 'maker:input:enqueue', args: ['task', { clientId: 'pending', text: 'wait' }] }).catch(() => null);
  await waitFor(() => writes === pendingWrites);
  commitVolatileAppSession('cloud', 'another-test-owner', true);
  await assert.rejects(host.setEnabled(true), /account changed/);
  let stopped = false;
  const stopping = host.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(stopped, false, 'shutdown must retain storage while an admitted write settles');
  release();
  await stopping;
  clients[1].stop(); await inFlight;
});

test('Host device-link refuses provider-share guests and the platform features it does not wire', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-refusals-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-refusal-owner' });
  const hostKey = providerShareHostPeer('share-fixture', 'host');
  const guestKey = providerShareGuestPeer('share-fixture', 'member-fixture', 'guest');
  assert.ok(isProviderSharePeer(guestKey));
  const taskShare = 'task-fixture';
  const taskHostKey = sharedTaskHostPeer(taskShare, 'host');
  const taskGuest = sharedTaskGuestPeer(taskShare, 'member-fixture', 'guest');
  setSharedTaskDispatchHost({
    async refresh() {},
    peerStatus: peer => peer === taskGuest ? 'available' : 'unavailable',
    capturePeer: peer => peer === taskGuest ? {
      author: { sharedTaskId: taskShare, sessionId: 'task', displayName: 'Fixture guest' },
      isCurrent: () => true,
      authorize: () => true,
    } : null,
  });
  const sockets = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const reached = [];
  let chatReads = 0;
  let scopedGroupReads = 0;
  let machineReads = 0;
  let telegramCalls = 0;
  let discordCalls = 0;
  const machineStatus = {
    capturedAt: '2026-11-01T00:00:00.000Z',
    cpu: { logicalCores: 8, busyPercent: 2, loadAverage1m: 1 },
    memory: { totalBytes: 256, availableBytes: 128 },
    disk: { freeBytes: 512, totalBytes: 1024 },
    idleSeconds: 25, onBattery: false, runningTasks: 1,
  };
  let host, desktop, guest, hostDeviceInfo;
  const hostPushTargets = [];
  t.after(async () => {
    setSharedTaskDispatchHost(null);
    desktop?.stop(); guest?.stop();
    await host?.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|desktop|guest)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        if (id === 'host') hostDeviceInfo = frame.payload.deviceInfo;
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: `synthetic-${id === 'guest' ? 'other' : 'same'}-user`,
          capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY],
        } }));
        if (id === 'desktop') sockets.get('host')?.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: 'desktop', platform: 'darwin', online: true, remoteControlEnabled: true } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        if (id === 'host' && frame.kind === 'push') hostPushTargets.push(frame.dst);
        const source = id === 'guest' ? { role: 'guest', memberId: 'member-fixture' } : { role: 'host' };
        const providerShare = frame.providerShare && { ...frame.providerShare, source };
        const sharedTask = frame.sharedTask && { ...frame.sharedTask, source };
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id,
          ...(providerShare ? { providerShare } : {}), ...(sharedTask ? { sharedTask } : {}) }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({ profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false, getWsUrl: () => url,
    getToken: async () => 'synthetic-host', canRegister: () => true,
    telegram: {
      source: () => ({ getStatus: () => { telegramCalls++; return { kind: 'connected', appId: '123' }; },
        goOffline: async () => { telegramCalls++; }, goOnline: async () => false }),
      listAdoptable: async () => { telegramCalls++; return { bots: [] }; },
    },
    discord: () => { discordCalls++; return null; },
    companionEntry: createHostCompanionEntry({ selfDeviceId: () => 'host', profileHoldGeneration: () => 0,
      profileHeld: () => false, request: async () => { chatReads++; throw new Error('No scoped caller may read Chat Server'); } }),
    groupEntry: captureAccess => createHostGroupEntry({ translate: key => key, captureAccess, profileHoldGeneration: () => 0,
      profileHeld: () => false, request: async () => { scopedGroupReads++; throw new Error('No scoped caller may read groups'); } }),
    invoke: async route => { reached.push(route); return { status: 404, body: { message: `unexpected ${route}` } }; },
    readMachineStatus: async () => { machineReads++; return machineStatus; },
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    schedules: { 'maker:schedule:list': async () => { throw new Error('a scoped peer reached schedule CRUD'); } },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  assert.ok(hostDeviceInfo?.osVersion, 'the Host hello must include the OS version');
  if (os.cpus()[0]?.model.trim()) assert.ok(hostDeviceInfo.cpuLabel, 'the Host hello must include the CPU label');
  const client = id => {
    const value = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address, headers) => new WebSocket(address, { headers }),
    });
    value.start();
    return value;
  };
  desktop = client('desktop');
  guest = client('guest');
  await waitFor(() => desktop.getStatus() === 'online' && guest.getStatus() === 'online');
  const accepted = await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1] });
  assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1));
  assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1));
  assert.ok(accepted.capabilities?.includes(CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1));
  const status = await desktop.invoke('host', { channel: MACHINE_STATUS_CHANNEL, args: [] });
  assert.deepEqual(status, { ok: true, result: machineStatus });
  assert.deepEqual(parseMachineStatus(status.result), machineStatus);
  assert.deepEqual(host.state().controllers, [], 'background probe does not control the computer');

  for (const channel of [
    'maker:goal:get-status', 'maker:goal:set',
    'maker:model-context-limit:get',
  ]) {
    const reply = await desktop.invoke('host', { channel, args: [] });
    assert.deepEqual(reply, {
      ok: false,
      error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` },
    }, channel);
  }

  const filePeer = await desktop.invoke('host', { channel: FILE_PEER_CHANNEL, args: [{}] });
  assert.deepEqual(filePeer, { ok: false, error: { code: 'IPC_ERROR', message: 'FILE_PEER_UNAVAILABLE' } });
  const remoteDesktop = await desktop.invoke('host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{}] });
  assert.equal(remoteDesktop.ok, false, JSON.stringify(remoteDesktop));
  assert.equal(remoteDesktop.error.code, 'IPC_ERROR');
  assert.match(remoteDesktop.error.message, /^\[NOT_SUPPORTED\] requestRemoteDesktop /);

  for (const channel of [REMOTE_AGENT_CHANNEL, MACHINE_STATUS_CHANNEL, DL_HISTORY_MESSAGES_CHANNEL,
    'local-db:messages:around', 'local-db:messages:around-client-id', 'maker:bot-direct-message-thread:get',
    'local-db:sessions:list', 'maker:schedule:list',
    'model-groups:get', 'model-groups:resolve', SESSION_DELETE_STATUS_CHANNEL, 'host:execute-arbitrary']) {
    const reply = await guest.invoke(hostKey, { channel, args: [] });
    assert.equal(reply.ok, false, `${channel}: ${JSON.stringify(reply)}`);
    assert.equal(reply.error.code, 'ACCESS_REVOKED', `${channel}: ${JSON.stringify(reply)}`);
  }
  await t.test('a provider-scoped peer cannot manage personal Telegram or Discord', async () => {
    for (const request of [...personalTelegramInvokes(), discordSettings(discordStatusOp),
      discordSettings(discordEditOp, { connectionId: discordConnection, access: { channels: [] } })]) {
      const reply = await guest.invoke(hostKey, request);
      assert.equal(reply.ok, false, request.channel);
      assert.equal(reply.error.code, 'ACCESS_REVOKED', request.channel);
    }
  });
  await t.test('an admitted shared-task guest cannot manage personal Telegram or Discord', async () => {
    const link = await guest.openLink(taskHostKey, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test', capabilities: [
        SHARED_TASK_CAPABILITY, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
      ] });
    assert.ok(link.capabilities?.includes(SHARED_TASK_CAPABILITY));
    const groupView = await guest.invoke(taskHostKey, { channel: 'device-link:subscribe',
      args: [{ topics: [botGroupViewTopic()] }] });
    assert.equal(groupView.ok, false, 'a shared task does not grant interest in the owner’s group list');
    for (const request of [...personalTelegramInvokes(), discordSettings(discordStatusOp),
      discordSettings(discordEditOp, { connectionId: discordConnection, access: { channels: [] } })]) {
      const reply = await guest.invoke(taskHostKey, request);
      assert.equal(reply.ok, false, request.channel);
      assert.match(reply.error.message, /^\[PERMISSION_DENIED\]/, request.channel);
    }
    const history = await guest.invoke(taskHostKey, { channel: DL_HISTORY_QUERY_CHANNEL,
      args: [{ tool: 'list_sessions', args: {} }] });
    assert.equal(history.ok, false);
    assert.match(history.error.message, /PERMISSION_DENIED/);
    const deleted = await guest.invoke(taskHostKey, { channel: SESSION_DELETE_STATUS_CHANNEL, args: ['task'] });
    assert.equal(deleted.ok, false);
    assert.match(deleted.error.message, /^\[PERMISSION_DENIED\]/);
  });
  assert.equal(telegramCalls, 0, 'no scoped caller may reach the Telegram reader or writer');
  assert.equal(discordCalls, 0, 'no scoped caller may reach the Discord connection');
  const resourceClient = { protocolVersion: 1, primitives: [], locale: 'en' };
  const resourceRef = { collectionId: 'teammates', kind: 'bot', id: 'home-bot' };
  const groupResourceRef = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group',
    id: '10000000-0000-4000-8000-000000000001' };
  const statusChannel = 'local-db:sessions:get-many';
  const statusRequest = { projection: 'sidebar-status', ids: ['task'] };
  for (const [channel, request] of [
    [statusChannel, statusRequest],
    [REMOTE_RESOURCE_MANIFEST_CHANNEL, { client: resourceClient }],
    [REMOTE_RESOURCE_LIST_CHANNEL, { client: resourceClient, collectionId: 'teammates' }],
    [REMOTE_RESOURCE_GET_CHANNEL, { client: resourceClient, ref: resourceRef }],
    [REMOTE_RESOURCE_INVOKE_CHANNEL, { client: resourceClient, collectionId: 'teammates', actionId: 'read', resourceRef }],
    [REMOTE_RESOURCE_LIST_CHANNEL, { client: resourceClient, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }],
    [REMOTE_RESOURCE_GET_CHANNEL, { client: resourceClient, ref: groupResourceRef }],
    [REMOTE_RESOURCE_INVOKE_CHANNEL, { client: resourceClient, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'update', resourceRef: groupResourceRef, input: { name: 'Denied' } }],
    [REMOTE_RESOURCE_GET_CHANNEL, { client: resourceClient, ref: { collectionId: 'plugins', kind: 'plugin', id: 'jira' } }],
    [REMOTE_RESOURCE_INVOKE_CHANNEL, { client: resourceClient, collectionId: 'plugins', actionId: 'management:snapshot' }],
  ]) {
    const providerGuest = await guest.invoke(hostKey, { channel, args: [request] });
    assert.equal(providerGuest.error?.code, 'ACCESS_REVOKED', channel);
    const taskGuest = await guest.invoke(taskHostKey, { channel, args: [request] });
    assert.equal(taskGuest.ok, false, channel);
    assert.match(taskGuest.error.message, /PERMISSION_DENIED/, channel);
  }
  setSharedTaskDispatchHost(null);
  const unavailable = await guest.invoke(taskHostKey, { channel: statusChannel, args: [statusRequest] });
  assert.equal(unavailable.error?.code, 'NOT_CONNECTED', JSON.stringify(unavailable));
  assert.equal(chatReads, 0, 'scoped requests cannot refresh the companion identity cache');
  assert.equal(scopedGroupReads, 0, 'scoped requests cannot read or write group data');
  assert.equal(machineReads, 1, 'only the same-account machine status request reached the reader');
  assert.deepEqual(reached, [], 'no refused channel may reach the Host service');

  let groupPush;
  const stopPushes = desktop.onFrame(frame => {
    if (frame.kind === 'push' && frame.payload?.channel === PROVIDER_GROUP_CHANGED_CHANNEL)
      groupPush = frame.payload;
  });
  try {
    hostPushTargets.length = 0;
    broadcastTap.tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, { providerId: 'private-fixture-id' });
    await waitFor(() => groupPush !== undefined);
    assert.deepEqual(groupPush.payload, {});
    assert.deepEqual(hostPushTargets, ['desktop']);
    assert.deepEqual(host.state().controllers, []);
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    const endBoundary = beginAppSessionBoundary();
    try {
      broadcastTap.tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, {}, owner.ownerStamp);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(hostPushTargets, ['desktop']);
    } finally { endBoundary(); }
    commitVolatileAppSession('cloud', 'test-catalog-next-owner', true);
    broadcastTap.tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, {}, owner.ownerStamp);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(hostPushTargets, ['desktop']);
  } finally { stopPushes(); }
});

test('Host web pages: a remote task address opens until the task is archived or the profile is held', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-web-tunnel-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-web-owner' });
  const sqlite = new Database(':memory:');
  for (const table of [sessions, messages]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task-1','active')");
  sqlite.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES ('m1','m1','task-1','assistant',?,1)")
    .run(JSON.stringify({ text: 'Ready at http://localhost:5173/' }));
  const sockets = new Map();
  const dialed = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host, desktop, emit, held = null;
  t.after(async () => {
    desktop?.stop();
    await host?.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    clearCurrentDbClient();
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|desktop)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-same-user', capabilities: [] } }));
        if (id === 'desktop') sockets.get('host')?.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: 'desktop', platform: 'darwin', online: true, remoteControlEnabled: true } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({ profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async route => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: listener => { emit = listener; return () => {}; },
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => held,
    deviceDirectory: async () => ['desktop', 'host'],
    webTunnelMachine: {
      ownPort: port => port === 4000,
      connect: async (address, port, events) => {
        dialed.push(`${address}:${port}`);
        return { write: async data => events.data(data), pause() {}, resume() {}, destroy() {} };
      },
    },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  setCurrentDbClient(createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) }), 'test-web-owner');
  desktop = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }) });
  desktop.start();
  await waitFor(() => desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  const web = request => desktop.invoke('host', { channel: WEB_TUNNEL_CHANNEL, args: [request] });
  const authorize = (port = 5173) => web({ action: 'authorize', sessionId: 'task-1', host: 'localhost', port });
  const tunnelId = 'host-test-tunnel-0001';

  assert.match((await authorize(5174)).error.message, /^\[WEB_TUNNEL_NOT_IN_TASK\]/);
  const { grantId } = (await authorize()).result;
  assert.deepEqual((await web({ action: 'open', grantId, tunnelId })).result, { tunnelId });
  assert.deepEqual([...new Set(dialed)], ['127.0.0.1:5173']);
  assert.deepEqual((await web({ action: 'write', tunnelId, seq: 0, data: 'cGluZw==' })).result, { seq: 0 });
  assert.deepEqual((await web({ action: 'read', tunnelId, offset: 0 })).result, { offset: 0, data: 'cGluZw==', eof: false });

  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  assert.match((await authorize()).error.message, /^\[WEB_TUNNEL_UNAVAILABLE\]/);
  held = null;

  emit({ type: 'session_changed', sessionId: 'task-1', patch: { status: 'archived' } });
  assert.match((await web({ action: 'read', tunnelId, offset: 4 })).error.message, /^\[WEB_TUNNEL_CLOSED\]/);
  assert.match((await web({ action: 'open', grantId, tunnelId })).error.message, /^\[WEB_TUNNEL_CLOSED\]/);
});

test('Host SSH access: same-account enrolment, the remote commands and the profile hold', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-ssh-access-'));
  const home = path.join(profile, 'home');
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-ssh-owner' });
  const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfYPtO9L0UmsOJcs+BJ3iMNHFGtQIONiQHLRdZfuvr7';
  const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMaGP9ZBWsUOAER5H5Zf4eYmzMBURk1Zj2heBDSMKSOi';
  const sockets = new Map();
  const tunnelPorts = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host, desktop, held = null;
  t.after(async () => {
    desktop?.stop();
    await host?.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|desktop)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-same-user', capabilities: [] } }));
        if (id === 'desktop') sockets.get('host')?.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: 'desktop', platform: 'darwin', online: true, remoteControlEnabled: true } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({ profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async route => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => held,
    deviceDirectory: async () => ['desktop', 'host'],
    sshAccessMachine: {
      platform: 'linux', homeDir: () => home, detectCloudGuest: async () => false, probeSshd: async () => true,
      readEndpointFacts: async () => ({ user: 'tester', port: 22, lanAddresses: [{ kind: 'lan', host: '10.0.0.9' }], mdnsName: null, hostKeys: [KEY_B] }),
      readPublicIpv4: async () => null,
      terminator: { endsKeySessions: true, terminateFingerprints: async () => ({ supported: true, terminated: 0, unmapped: 0 }),
        terminateAll: async () => ({ supported: true, terminated: 0, unmapped: 0 }) },
      connectTunnel: async (port, events) => {
        tunnelPorts.push(port);
        return { write: async data => events.data(data), pause() {}, resume() {}, destroy() {} };
      },
    },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  desktop = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }) });
  desktop.start();
  await waitFor(() => desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  const ssh = request => desktop.invoke('host', { channel: SSH_ACCESS_CHANNEL, args: [request] });
  const tunnel = request => desktop.invoke('host', { channel: SSH_TUNNEL_CHANNEL, args: [request] });
  const tunnelId = 'host-test-tunnel-0001';
  const settingsFile = () => JSON.parse(fs.readFileSync(path.join(profile, 'device-link-settings.json'), 'utf8'));
  const authorizedKeys = () => fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8');

  const { revision: _revision, ...off } = (await ssh({ action: 'status' })).result;
  assert.deepEqual(off, { version: 1, enabled: false, blocked: null, authorized: false, endpoint: null });
  const enroll = { action: 'enroll', requestId: 'host-test-0001', publicKey: KEY_A };
  assert.match((await ssh(enroll)).error.message, /^\[SSH_ACCESS_DISABLED\]/);

  assert.deepEqual((await host.sshAccess('ssh-access-on', {})).setting, true);
  assert.equal(settingsFile().sshAccessEnabled, true);
  const enrolled = await ssh(enroll);
  assert.deepEqual({ ok: enrolled.ok, authorized: enrolled.result.authorized, endpoint: enrolled.result.endpoint },
    { ok: true, authorized: true, endpoint: { user: 'tester', port: 22, addresses: [{ kind: 'lan', host: '10.0.0.9' }], hostKeys: [KEY_B] } });
  assert.ok(authorizedKeys().includes(`${KEY_A} cindy-device:desktop\n`));
  assert.deepEqual(enrolled.result.transports, ['tunnel']);
  assert.deepEqual((await tunnel({ action: 'open', tunnelId })).result, { tunnelId });
  assert.deepEqual(tunnelPorts, [22]);
  assert.deepEqual((await tunnel({ action: 'write', tunnelId, seq: 0, data: 'cGluZw==' })).result, { seq: 0 });
  assert.deepEqual((await tunnel({ action: 'read', tunnelId, offset: 0 })).result, { offset: 0, data: 'cGluZw==', eof: false });
  const added = await host.sshAccess('ssh-key-add', { publicKey: `${KEY_B} me@laptop\n`, label: 'work' });
  assert.equal(added.state.manualKeys[0].label, 'work');
  assert.match(authorizedKeys(), /cindy-manual:work/);
  await assert.rejects(host.sshAccess('ssh-key-remove', { fingerprint: 'not-a-fingerprint' }), /SHA256 fingerprint/);

  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  assert.match((await ssh({ action: 'withdraw', requestId: 'host-test-0002' })).error.message, /^\[SSH_ACCESS_UNAVAILABLE\]/);
  assert.match((await tunnel({ action: 'read', tunnelId, offset: 4 })).error.message, /^\[SSH_TUNNEL_UNAVAILABLE\]/);
  await assert.rejects(host.sshAccess('ssh-access-off', {}));
  assert.equal((await ssh({ action: 'status' })).result.authorized, true);
  held = null;

  const restored = await host.sshAccess('ssh-access-default', {});
  assert.deepEqual({ setting: restored.setting, customized: restored.customized, enabled: restored.enabled }, { setting: false, customized: false, enabled: false });
  assert.equal('sshAccessEnabled' in settingsFile(), false);
  assert.equal(authorizedKeys(), '');
});

const PINNED_DISPATCH_PORTS = {
  read: ['sameAccountCapabilities', 'allowBotGroupViewTopics', 'TASK_TAG_CHANNEL', 'app', 'readDeviceLinkSettings', 'noteControllerAccessAllowed',
    'noteControllerAccessDenied', 'syncRemoteControlAccessGeneration', 'invalidatePluginOauth', 'hasLocalChannel',
    'assertRemoteBotInvocationAllowed', 'projectRemoteSessionResult', 'projectRemoteBotPush', 'hasRemoteBotSessionLookup',
    'setRemoteBotSessionLookup', 'captureSharedTaskPeer', 'captureSharedTaskPush', 'assertSharedTaskInvoke',
    'sharedTaskMetadataTopic', 'sharedTaskAccessFailure', 'MAX_SHARED_TASK_TOPICS', 'refreshSharedTaskPeer',
    'releaseSharedTaskWatchesOnWorkdirChange', 'admitSharedTaskFsWatchTopics', 'setBroadcastTapListener', 'broadcastTap',
    'RECOVERY_CHECKPOINT_MARKER', 'sanitizeBotAuthorizationMetaForRemote', 'projectInteractionDismissedForRemote',
    'projectInteractionRequestForRemote', 'remoteWorkingDirRejectionToIpcError', 'readTelegramRemoteStatus', 'stopFilePeers', 'fetchLocalMediaToOss', 'remoteDesktop'],
  'service-gate': ['captureMemberAccess', 'executeTaskTags', 'dispatchLocalInvoke', 'captureMessageDeleteAccess', 'receivedCatalogGuard', 'companionLiveGuard', 'requestTaskMigration'],
  'refused-at-entry': ['requestPluginOauth', 'requestFilePeer', 'sshAccessTarget', 'sshTunnel', 'webTunnel', 'setTelegramRemoteOnline',
    'supportsOwnedWorkerWorktree', 'requestRemoteDesktop'],
  unbound: ['captureMemberNotification', 'readUsageWidgetSnapshot', 'configureStandbyGuestCleanup', 'prepareShareAvailability',
    'readZhipuCodingPlanAccountUsage', 'isRemoteProviderInvocationAllowed', 'mobileBoundByok',
    'readKimiCodingAccountUsage', 'readOpenCodeGoAccountUsage',
    'delegatedProviderShareGuestAccess', 'locallyProvenProviderShareDelegation',
    'delegatedProviderShareLeases', 'invalidateProviderShareDelegation',
    'requestAiVirtualDisplay', 'remoteCredentialHost', 'transcribeRemoteVoiceInput',
    'adviseAndRecordVoiceInputDictionaryLearning',
    'buildMobileDictionarySnapshot', 'mutateMobileDictionary', 'remoteVoiceCall', 'remoteTerminal', 'sharedGuestPluginEngineDisplay'],
};

test('every port the Host passes the inbound dispatch has the class pinned here', () => {
  const pinned = Object.fromEntries(Object.entries(PINNED_DISPATCH_PORTS).flatMap(([kind, names]) => names.map(name => [name, kind])));
  const sorted = value => Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  assert.deepEqual(sorted(HOST_DISPATCH_PORTS_WHILE_HELD), sorted(pinned));
});

test('keeps compatibility app callers alive when only the Agent-Net connection drops', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-app-routes-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-app-routes' });
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,title,source,status,created_at,updated_at) VALUES ('session','Fixture','desktop','active',1,1)");
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'test-app-routes');

  class Wire extends EventEmitter {
    sent = [];
    bufferedAmount = 0;
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.kind === 'hello') queueMicrotask(() => this.push({ kind: 'hello-ack', payload: {
        serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'host', userId: 'test-app-routes',
      } }));
    }
    push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
    close(code = 1000) { this.emit('close', code); }
    knowsPeer(peer) { return peer === 'desktop'; }
    supports(peer) { return this.knowsPeer(peer); }
  }
  const wire = () => {
    const socket = new Wire();
    setImmediate(() => socket.emit('open'));
    return socket;
  };
  const { root, bootstrap } = createPrivateNetwork('Test Host network', generateIdentity('root-test'));
  const secrets = new Map();
  const releasedApps = [], releasedAuth = [];
  let primary, compatibility;
  t.mock.method(AgentNetWorkerSocket, 'open', async () => (primary = wire()));
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    createWebSocket: () => (compatibility = wire()),
    releaseAuthCaller: caller => releasedAuth.push(caller),
    mcpApps: { invoke: async caller => caller, releaseCaller: async caller => { releasedApps.push(caller); } },
    agentNet: {
      base: () => 'https://test-agent-net.invalid', subject: () => 'test-app-routes',
      deviceId: () => 'host', deviceName: () => 'Test Host',
      readSecret: async key => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, identity) => ({ rootPublicKey: bootstrap.rootPublicKey,
        certificate: issueCertificate(root, { networkId: 'account:test', subject: 'test-app-routes', identity, role: 'member' }) }),
      fetch: async () => new Response(null, { status: 404 }),
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => 'fixture-worker.mjs', coreModule: async () => ({}), log: { info() {}, warn() {} },
    },
  });
  t.after(async () => {
    await host.stop();
    clearCurrentDbClient(db); sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await host.setAgentNetEnabled(true);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && compatibility?.sent.some(frame => frame.kind === 'hello'));
  for (const [socket, peer] of [[primary, 'desktop'], [compatibility, 'phone']]) {
    socket.push({ kind: 'link-open', src: peer, id: 'link-' + peer,
      payload: { controllerName: peer, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' } });
    await waitFor(() => socket.sent.some(frame => frame.kind === 'link-accept'));
    socket.push({ kind: 'invoke', src: peer, id: 'app-' + peer,
      payload: { channel: 'maker:mcp-apps:v1', args: ['session', {}] } });
    await waitFor(() => socket.sent.some(frame => frame.kind === 'invoke-result'));
    assert.deepEqual(socket.sent.find(frame => frame.kind === 'invoke-result')?.payload, { ok: true, result: 'device:' + peer });
  }
  primary.close(1006);
  assert.deepEqual(releasedApps, ['device:desktop']);
  assert.deepEqual(releasedAuth, ['device:desktop']);

  await host.setEnabled(false);
  assert.deepEqual(releasedApps, ['device:desktop', 'device:phone']);
  assert.deepEqual(releasedAuth, ['device:desktop', 'device:phone']);
});

test('routes same-region received provider catalog reads over the official relay while Agent-Net is active', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agentnet-share-catalog-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-agentnet-share' });

  const inboundShareScope = { shareId: 'share-a', source: { role: 'host' }, target: { role: 'guest', memberId: 'member-1' } };
  const isShareHostFrame = frame => frame.dst === 'peer-host'
    && frame.providerShare?.shareId === 'share-a'
    && frame.providerShare?.target?.role === 'host';
  class Wire extends EventEmitter {
    sent = [];
    bufferedAmount = 0;
    closed = false;
    constructor(capabilities) {
      super();
      this.capabilities = capabilities;
    }
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.kind === 'hello') {
        queueMicrotask(() => this.push({
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: 'host',
            userId: 'test-agentnet-share',
            capabilities: this.capabilities,
          },
        }));
      }
      if (frame.kind === 'link-open' && isShareHostFrame(frame)) {
        queueMicrotask(() => this.push({
          kind: 'link-accept',
          src: 'peer-host',
          dst: 'host',
          id: frame.id,
          providerShare: inboundShareScope,
          payload: {
            hostName: 'Peer Host',
            protocolVersion: PROTOCOL_VERSION,
            appVersion: 'test',
            allowlistHash: 'test-hash',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      }
      if (frame.kind === 'invoke' && isShareHostFrame(frame)) {
        queueMicrotask(() => this.push({
          kind: 'invoke-result',
          src: 'peer-host',
          dst: 'host',
          id: frame.id,
          providerShare: inboundShareScope,
          payload: {
            ok: true,
            result: {
              providers: [{ id: 'anthropic', name: 'Anthropic', enabled: true }],
              channel: frame.payload?.channel,
            },
          },
        }));
      }
    }
    push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
    close(code = 1000) {
      if (this.closed) return;
      this.closed = true;
      this.emit('close', code);
    }
    knowsPeer(peer) { return peer === 'desktop'; }
    supports(peer) { return this.knowsPeer(peer); }
  }
  const openWire = capabilities => {
    const socket = new Wire(capabilities);
    setImmediate(() => socket.emit('open'));
    return socket;
  };
  const { root, bootstrap } = createPrivateNetwork('Test Host network', generateIdentity('root-share-test'));
  const secrets = new Map();
  let primary;
  const relaySockets = [];
  t.mock.method(AgentNetWorkerSocket, 'open', async () => (primary = openWire([])));
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    receivedShareHost: shareId => (shareId === 'share-a' ? 'peer-host' : null),
    createWebSocket: () => {
      const socket = openWire([SHARED_TASK_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY]);
      relaySockets.push(socket);
      return socket;
    },
    agentNet: {
      base: () => 'https://test-agent-net.invalid',
      subject: () => 'test-agentnet-share',
      deviceId: () => 'host',
      deviceName: () => 'Test Host',
      readSecret: async key => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, identity) => ({
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: issueCertificate(root, { networkId: 'account:test', subject: 'test-agentnet-share', identity, role: 'member' }),
      }),
      fetch: async () => new Response(null, { status: 404 }),
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => 'fixture-worker.mjs',
      coreModule: async () => ({}),
      log: { info() {}, warn() {} },
    },
  });
  t.after(async () => {
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await host.setAgentNetEnabled(true);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online'
    && relaySockets.length === 1
    && relaySockets[0].sent.some(frame => frame.kind === 'hello'));
  assert.equal(relaySockets.length, 1);

  const invokeCatalog = host.createReceivedCatalogInvoke();
  const first = await invokeCatalog('share:share-a', 'maker:provider:list', [{ includeCatalog: true }]);
  assert.deepEqual(first, {
    ok: true,
    result: {
      providers: [{ id: 'anthropic', name: 'Anthropic', enabled: true }],
      channel: 'maker:provider:list',
    },
  });
  assert.equal(primary.sent.some(frame => frame.providerShare !== undefined), false);
  const linkOpen = relaySockets[0].sent.find(frame => frame.kind === 'link-open' && isShareHostFrame(frame));
  assert.ok(linkOpen);
  assert.equal(linkOpen.payload?.transportAttestation, undefined);
  assert.equal(relaySockets[0].sent.some(frame => frame.kind === 'invoke' && isShareHostFrame(frame)), true);
  assert.equal(relaySockets.length, 1);

  relaySockets[0].push({ kind: 'link-close', src: 'peer-host', dst: 'host', providerShare: inboundShareScope, payload: { reason: 'revoked' } });
  const second = await invokeCatalog('share:share-a', 'maker:provider:list', [{ includeCatalog: true }]);
  assert.deepEqual(second, {
    ok: true,
    result: {
      providers: [{ id: 'anthropic', name: 'Anthropic', enabled: true }],
      channel: 'maker:provider:list',
    },
  });
  assert.equal(relaySockets[0].sent.filter(frame => frame.kind === 'link-open' && isShareHostFrame(frame)).length, 2);

  await host.setAgentNetEnabled(false);
  await waitFor(() => relaySockets[0].closed
    && relaySockets.length === 2
    && relaySockets[1].sent.some(frame => frame.kind === 'hello')
    && host.state().status === 'online');
  const afterDisable = await invokeCatalog('share:share-a', 'maker:provider:list', [{ includeCatalog: true }]);
  assert.deepEqual(afterDisable, {
    ok: true,
    result: {
      providers: [{ id: 'anthropic', name: 'Anthropic', enabled: true }],
      channel: 'maker:provider:list',
    },
  });
  assert.equal(relaySockets[1].sent.some(frame => frame.kind === 'invoke' && isShareHostFrame(frame)), true);
});

test('deactivates compatibility scoped controllers when Agent-Net is disabled while primary is reconnecting', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-agentnet-scoped-cleanup-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-agentnet-scoped-cleanup' });

  const guestPeer = sharedTaskGuestPeer('task-fixture', 'member-fixture', 'guest');
  const sharedTaskScope = {
    sharedTaskId: 'task-fixture',
    source: { role: 'guest', memberId: 'member-fixture' },
    target: { role: 'host' },
  };
  setSharedTaskDispatchHost({
    async refresh() {},
    peerStatus: peer => (peer === guestPeer ? 'available' : 'unavailable'),
    capturePeer: peer => (peer === guestPeer ? {
      author: { sharedTaskId: 'task-fixture', sessionId: 'session-shared', displayName: 'Fixture guest' },
      isCurrent: () => true,
      authorize: () => true,
    } : null),
  });

  class Wire extends EventEmitter {
    sent = [];
    bufferedAmount = 0;
    closed = false;
    constructor(capabilities) {
      super();
      this.capabilities = capabilities;
    }
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.kind === 'hello') {
        queueMicrotask(() => this.push({
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: 'host',
            userId: 'test-agentnet-scoped-cleanup',
            capabilities: this.capabilities,
          },
        }));
      }
    }
    push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
    close(code = 1000) {
      if (this.closed) return;
      this.closed = true;
      this.emit('close', code);
    }
    knowsPeer(peer) { return peer === 'desktop'; }
    supports(peer) { return this.knowsPeer(peer); }
  }
  const openWire = capabilities => {
    const socket = new Wire(capabilities);
    setImmediate(() => socket.emit('open'));
    return socket;
  };
  const { root, bootstrap } = createPrivateNetwork('Test Host network', generateIdentity('root-scoped-cleanup'));
  const secrets = new Map();
  let primary;
  const relaySockets = [];
  t.mock.method(AgentNetWorkerSocket, 'open', async () => (primary = openWire([])));
  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    createWebSocket: () => {
      const socket = openWire([SHARED_TASK_RELAY_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY]);
      relaySockets.push(socket);
      return socket;
    },
    agentNet: {
      base: () => 'https://test-agent-net.invalid',
      subject: () => 'test-agentnet-scoped-cleanup',
      deviceId: () => 'host',
      deviceName: () => 'Test Host',
      readSecret: async key => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, identity) => ({
        rootPublicKey: bootstrap.rootPublicKey,
        certificate: issueCertificate(root, { networkId: 'account:test', subject: 'test-agentnet-scoped-cleanup', identity, role: 'member' }),
      }),
      fetch: async () => new Response(null, { status: 404 }),
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => 'fixture-worker.mjs',
      coreModule: async () => ({}),
      log: { info() {}, warn() {} },
    },
  });
  t.after(async () => {
    setSharedTaskDispatchHost(null);
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await host.setAgentNetEnabled(true);
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online'
    && relaySockets.length === 1
    && relaySockets[0].sent.some(frame => frame.kind === 'hello'));

  relaySockets[0].push({
    kind: 'link-open',
    src: 'guest',
    dst: 'host',
    id: 'link-guest',
    sharedTask: sharedTaskScope,
    payload: { controllerName: 'Guest', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] },
  });
  await waitFor(() => relaySockets[0].sent.some(frame => frame.kind === 'link-accept' && frame.id === 'link-guest'));
  relaySockets[0].push({
    kind: 'invoke',
    src: 'guest',
    dst: 'host',
    id: 'sub-guest',
    sharedTask: sharedTaskScope,
    payload: { channel: 'device-link:subscribe', args: [{ topics: ['session:session-shared'] }] },
  });
  await waitFor(() => relaySockets[0].sent.some(frame => frame.kind === 'invoke-result' && frame.id === 'sub-guest'));
  assert.equal(host.state().controllers.some(controller => controller.deviceId === guestPeer), true);

  primary.close(1006);
  await waitFor(() => host.state().status !== 'online');
  assert.equal(host.state().controllers.some(controller => controller.deviceId === guestPeer), true);

  await host.setAgentNetEnabled(false);
  await waitFor(() => relaySockets[0].closed
    && relaySockets.length === 2
    && relaySockets[1].sent.some(frame => frame.kind === 'hello')
    && host.state().status === 'online');
  assert.equal(host.state().controllers.some(controller => controller.deviceId === guestPeer), false);
});

for (const offlineSignal of ['presence', 'relay error']) {
  test(`Host outbox skips an offline controller after ${offlineSignal} and flushes it on relink`, async t => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-offline-outbox-'));
    configureAppDataDir(profile);
    configureHostOwner({ userDataDir: profile, ownerId: 'test-offline-outbox' });
    const sockets = [];
    const attempts = [];
    const released = [];
    class Wire extends EventEmitter {
      sent = [];
      bufferedAmount = 0;
      send(data) {
        const frame = JSON.parse(data);
        if (frame.kind === 'invoke-result') {
          attempts.push(frame.id);
          if ((frame.id === 'waiting-a' || frame.id === 'waiting-b')
            && attempts.filter(id => id === frame.id).length === 1)
            throw new DeviceLinkError('BACKPRESSURE', 'fixture write is full');
        }
        this.sent.push(frame);
        if (frame.kind === 'hello') queueMicrotask(() => this.push({ kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'host', userId: 'test-offline-outbox' } }));
      }
      push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
      close(code = 1000) { this.emit('close', code); }
    }
    const host = createHostDeviceLink({
      profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
      getWsUrl: () => 'ws://127.0.0.1:9', getToken: async () => 'synthetic-host', canRegister: () => true,
      invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
      createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
      releaseAuthCaller: caller => released.push(caller),
      createWebSocket: () => {
        const socket = new Wire();
        sockets.push(socket);
        setImmediate(() => socket.emit('open'));
        return socket;
      },
    });
    t.after(async () => {
      await host.stop();
      commitVolatileAppSession('signed-out', null, true);
      fs.rmSync(profile, { recursive: true, force: true });
    });

    await host.setEnabled(true);
    await waitFor(() => host.state().status === 'online');
    const [relay] = sockets;
    const open = (src, id) => relay.push({ kind: 'link-open', src, id,
      payload: { controllerName: src, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' } });
    const subscribe = (src, id, topics = ['sessions']) => relay.push({ kind: 'invoke', src, id,
      payload: { channel: 'device-link:subscribe', args: [{ topics }] } });
    const reply = id => relay.sent.find(frame => frame.kind === 'invoke-result' && frame.id === id);
    const settle = () => new Promise(resolve => setImmediate(resolve));
    open('peer-a', 'a-open');
    open('peer-b', 'b-open');
    await waitFor(() => relay.sent.filter(frame => frame.kind === 'link-accept').length === 2);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    subscribe('peer-a', 'a-probe');
    subscribe('peer-a', 'waiting-a');
    await settle();
    assert.equal(reply('a-probe')?.payload.ok, true);
    assert.deepEqual(attempts, ['a-probe', 'waiting-a']);

    if (offlineSignal === 'presence') {
      relay.push({ kind: 'presence-changed', payload: { deviceId: 'peer-a', online: false } });
    } else {
      relay.push({ kind: 'relay-error', id: 'a-probe',
        payload: { dst: 'peer-a', code: 'DEVICE_OFFLINE', message: 'device offline' } });
    }
    t.mock.timers.tick(500);
    await settle();
    assert.equal(attempts.filter(id => id === 'waiting-a').length, 1, 'no blind outbox write while offline');
    assert.deepEqual(released, ['device:peer-a']);
    subscribe('peer-b', 'b-live');
    await settle();
    assert.equal(reply('b-live')?.payload.ok, true);

    open('peer-a', 'a-reopen');
    await settle();
    assert.equal(reply('waiting-a')?.payload.ok, true);
    t.mock.timers.tick(500);
    assert.deepEqual(attempts, ['a-probe', 'waiting-a', 'b-live', 'waiting-a']);
    assert.deepEqual(sockets, [relay]);
    assert.equal(relay.sent.filter(frame => frame.kind === 'link-accept' && frame.dst === 'peer-b').length, 1);

    if (offlineSignal === 'presence') {
      relay.push({ kind: 'presence-changed', payload: { deviceId: 'peer-b', online: true, platform: 'ios' } });
      assert.equal(getControllerPlatform('peer-b'), 'ios');
      subscribe('peer-b', 'waiting-b', ['session:task']);
      await settle();
      assert.equal(attempts.filter(id => id === 'waiting-b').length, 1);
      assert.equal(host.state().controllers.some(controller => controller.deviceId === 'peer-b'), true);
      const endBoundary = beginAppSessionBoundary();
      try {
        relay.push({ kind: 'presence-changed', payload: { deviceId: 'peer-b', online: false } });
        await settle();
        assert.equal(getControllerPlatform('peer-b'), undefined);
        assert.deepEqual(released, ['device:peer-a', 'device:peer-b']);
        assert.equal(host.state().controllers.some(controller => controller.deviceId === 'peer-b'), false);
      } finally {
        endBoundary();
      }
      t.mock.timers.tick(500);
      await settle();
      assert.equal(attempts.filter(id => id === 'waiting-b').length, 2,
        'a pending owner boundary must not record an offline outbox gate');
    }
  });
}

test('routes project writes by their authenticated caller', async () => {
  const writes = [];
  const service = createHostService({ updateProjectInfo: (...args) => { writes.push(args); return {}; } });
  const input = { create: true, projectKey: 'local:', repositoryUrl: 'https://gitlab.com/team/demo' };
  const envelope = { requestId: 'from-main', input };
  for (const caller of ['web:paired', 'device:phone']) {
    assert.equal((await service('/api/project-info/desktop-set', envelope, { caller })).status, 403);
    assert.equal((await service('/api/project-info/set', input, { caller })).status, 200);
    assert.deepEqual(writes.pop(), [input, { legacyDesktop: false }]);
  }
  const local = { caller: 'local-api:host' };
  await service('/api/project-info/set', input, local);
  assert.deepEqual(writes.pop(), [input, { legacyDesktop: true }]);
  await service('/api/project-info/desktop-set', envelope, local);
  assert.deepEqual(writes.pop(), [input, { desktopRequest: 'from-main' }]);
});

test('Agent-Net control refuses profile hold and rechecks the owner inside the settings lock', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-agent-net-setting-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'first-owner' });
  const file = path.join(profile, 'device-link-settings.json');
  const initial = '{"agentNetEnabled":false,"remoteControlEnabled":false}';
  fs.writeFileSync(file, initial);
  const holdMessage = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  let held = holdMessage;
  let canRegister = false;
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => null, canRegister: () => canRegister, profileHold: () => held,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    agentNet: { base: () => null, subject: () => null, deviceId: () => null },
  });
  const server = createHostServer({ instanceId: 'fixture', token: 'fake-token',
    remoteControl: action => action === 'enable' ? host.setEnabled(true)
      : host.setAgentNetEnabled(action === 'agent-net-on') });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const control = action => fetch(`http://127.0.0.1:${server.address().port}/control/remote`, {
    method: 'POST',
    headers: { authorization: 'Bearer fake-token', 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId: 'fixture', action }),
  });
  await t.test('CLI commands that turn something on, or Agent-Net off, refuse a held profile', async () => {
    canRegister = true;
    for (const action of ['enable', 'agent-net-on', 'agent-net-off']) {
      const response = await control(action);
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] ' + holdMessage });
      assert.equal(fs.readFileSync(file, 'utf8'), initial);
    }
  });
  held = null;
  await t.test('turning remote control on works again once the hold clears', async () => {
    const response = await control('enable');
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).remoteControlEnabled, true);
  });
  canRegister = false;
  await t.test('queued switch does not write once the owner changes', async t => {
    const before = fs.readFileSync(file, 'utf8');
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      const fd = open(target, ...args);
      if (target === file + '.lock' && args[0] === 'wx')
        configureHostOwner({ userDataDir: profile, ownerId: 'next-owner' });
      return fd;
    });
    await assert.rejects(host.setAgentNetEnabled(false), /Host account changed/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.existsSync(file + '.lock'), false);
  });
});

for (const unattended of [false, true]) test(unattended
  ? 'cindy-host unattended remote rejoin points to service login when registration or rejoin is unavailable'
  : 'cindy-host remote rejoin reports why it could not rejoin, and asks the official service only when it may', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-rejoin-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'rejoin-owner' });
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), '{"agentNetEnabled":false,"remoteControlEnabled":false}');
  let registered = true;
  let held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
  const requests = [];
  let answer = async () => ({ deviceId: 'host', rejoined: true });
  const host = createHostDeviceLink({
    unattended, profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => null, canRegister: () => registered, profileHold: () => held,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    agentNet: { base: () => null, subject: () => null, deviceId: () => null },
    officialDeviceLinkFetch: async (route, opts) => { requests.push([route, opts]); return answer(); },
  });
  const server = createHostServer({ instanceId: 'fixture', token: 'fake-token', remoteControl: () => host.rejoin() });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const rejoin = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/control/remote`, { method: 'POST',
      headers: { authorization: 'Bearer fake-token', 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId: 'fixture', action: 'rejoin' }) });
    assert.equal(response.status, 200);
    return (await response.json()).rejoin;
  };
  assert.deepEqual(await rejoin(), { result: 'failed', hint: `Could not rejoin: [PRECONDITION_FAILED] ${held}` });
  assert.equal(requests.length, 0);
  held = null;
  answer = async () => { throw new ServerApiError('NOT_FOUND', 404, 'Not Found'); };
  if (unattended) {
    const unsupported = await rejoin();
    assert.equal(unsupported.result, 'unsupported');
    assert.match(unsupported.hint, /cindy-host help unattended/);
    registered = false;
    assert.match((await rejoin()).hint, /cindy-host help unattended/);
    await assert.rejects(host.setEnabled(true), /cindy-host help unattended/);
    return;
  }
  assert.deepEqual(await rejoin(), { result: 'unsupported',
    hint: 'The Cindy service does not support rejoining yet. Sign in again with cindy-host login.' });
  answer = async () => ({ deviceId: 'host', rejoined: true });
  assert.deepEqual(await rejoin(), { result: 'rejoined', agentNet: 'skipped' });
  assert.deepEqual(requests.map(([route, opts]) => [route, opts.method, opts.body]),
    [['/api/device-link/rejoin', 'POST', {}], ['/api/device-link/rejoin', 'POST', {}]]);
});

for (const unattended of [false, true]) test(unattended
  ? 'cindy-host unattended remote rejoin keeps the service profile in Agent-Net approval instructions'
  : 'cindy-host remote agent-net-on rejoins a Host removed from the account before turning Agent-Net on', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-agent-net-on-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'agent-net-on-owner' });
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), '{"agentNetEnabled":true,"remoteControlEnabled":false}');
  const { root, bootstrap } = createPrivateNetwork('Test Host network', generateIdentity('root-agent-net-on'));
  const secrets = new Map(), rejoins = [], enrollments = [];
  let directory = async () => new Response(JSON.stringify({ rootPublicKey: bootstrap.rootPublicKey, devices: [] }), { status: 200 });
  let directoryReads = 0, listed = null, enrollmentNeedsApproval = false;
  const host = createHostDeviceLink({
    unattended, profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => null, canRegister: () => true, profileHold: () => null,
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
    agentNet: {
      base: () => 'https://test-agent-net.invalid', subject: () => 'agent-net-on-owner', deviceId: () => 'host', deviceName: () => 'Test Host',
      readSecret: async key => secrets.get(key) ?? null,
      writeSecret: async (key, value) => { secrets.set(key, value); },
      enroll: async (_base, body) => {
        enrollments.push(body.rejoin === true ? 'rejoin' : 'enroll');
        if (enrollmentNeedsApproval) throw new ServerApiError('DEVICE_REENROLLMENT_REQUIRES_APPROVAL', 403, 'Approval required');
        return { rootPublicKey: bootstrap.rootPublicKey,
          certificate: issueCertificate(root, { networkId: 'account:test', subject: 'agent-net-on-owner', identity: body, role: 'member' }) };
      },
      fetch: async url => { if (String(url).endsWith('/directory')) directoryReads++; return directory(); },
      createWebSocket: async () => { throw new Error('No real Agent-Net relay in this test'); },
      workerFile: () => null, coreModule: async () => { throw new Error('No Agent-Net core in this test'); }, log: { info() {}, warn() {} },
      deviceLinkDeviceIds: async () => listed,
    },
    officialDeviceLinkFetch: async route => { rejoins.push(route); return { deviceId: 'host', rejoined: true }; },
  });
  t.after(async () => {
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  if (unattended) {
    enrollmentNeedsApproval = true;
    const { rejoin } = await host.rejoin();
    assert.equal(rejoin.agentNet, 'requires-approval');
    assert.match(rejoin.hint, /cindy-host unattended remote rejoin/);
    return;
  }
  const turnOn = async () => { await host.setAgentNetEnabled(false); const result = await host.setAgentNetEnabled(true); return result.rejoin; };

  await host.setAgentNetEnabled(false);
  secrets.clear();
  assert.equal(await turnOn(), undefined);
  assert.equal(directoryReads, 0);
  assert.equal((await host.rejoin()).rejoin.agentNet, 'rejoined');
  rejoins.length = 0; enrollments.length = 0;

  directory = async () => new Response(JSON.stringify({ error: { code: 'DEVICE_REVOKED' } }), { status: 401 });
  assert.deepEqual(await turnOn(), { result: 'rejoined', agentNet: 'rejoined' });
  assert.deepEqual([rejoins, enrollments], [['/api/device-link/rejoin'], ['rejoin']]);
  assert.equal(host.state().agentNet.enabled, true);

  directory = async () => new Response(JSON.stringify({ rootPublicKey: bootstrap.rootPublicKey, devices: [] }), { status: 200 });
  rejoins.length = 0; enrollments.length = 0; listed = ['desktop']; secrets.clear();
  assert.deepEqual(await turnOn(), { result: 'rejoined', agentNet: 'rejoined' });
  assert.deepEqual([rejoins, enrollments], [['/api/device-link/rejoin'], ['rejoin']]);
  listed = ['desktop', 'host'];

  for (const answer of [async () => { throw new TypeError('fetch failed'); },
    async () => new Response(JSON.stringify({ rootPublicKey: bootstrap.rootPublicKey, devices: [] }), { status: 200 })]) {
    directory = answer;
    assert.equal(await turnOn(), undefined);
    assert.equal(host.state().agentNet.enabled, true);
  }
  assert.deepEqual([rejoins, enrollments], [['/api/device-link/rejoin'], ['rejoin']]);

  enrollmentNeedsApproval = true;
  assert.deepEqual((await host.rejoin()).rejoin, {
    result: 'rejoined',
    agentNet: 'requires-approval',
    hint: 'Rejoined on Device Link. Agent-Net needs approval. Remove this Host from My Devices on another signed-in device, then run cindy-host remote rejoin again.',
  });
});

test('Node Host parses CINDY_AGENT_NET_UDP_PORT and pairs only official Agent-Net regions', () => {
  const warnings = [];
  const log = { warn: msg => warnings.push(msg) };
  assert.equal(parseAgentNetUdpPort(undefined, log), undefined);
  assert.equal(parseAgentNetUdpPort('', log), undefined);
  assert.equal(parseAgentNetUdpPort('0', log), undefined);
  assert.equal(parseAgentNetUdpPort('1', log), 1);
  assert.equal(parseAgentNetUdpPort(' 41641 ', log), 41641);
  assert.equal(parseAgentNetUdpPort('65535', log), 65535);
  assert.equal(warnings.length, 0);

  for (const invalid of ['-1', '65536', '70000', '41641.5', 'abc', '41641px']) {
    assert.equal(parseAgentNetUdpPort(invalid, log), undefined);
  }
  assert.equal(warnings.length, 6);

  assert.equal(getOfficialAgentNetPeerBase('https://agent-net.cindy.com.cn'), 'https://agent-net.cindy.app');
  assert.equal(getOfficialAgentNetPeerBase('https://agent-net.cindy.app/'), 'https://agent-net.cindy.com.cn');
  assert.equal(getOfficialAgentNetPeerBase('https://self-hosted.example.test'), null);
  assert.equal(getOfficialAgentNetPeerBase('http://127.0.0.1:8787'), null);
});

test('Node Host checks source checkout agent-net runtime assets before enabling agent-net', () => {
  const sourceLayout = { packaged: false, agentNetWorker: '/w.mjs', agentNetCore: '/c.wasm' };
  assert.equal(hasAgentNetRuntimeAssets(sourceLayout, () => false), false);
  assert.equal(hasAgentNetRuntimeAssets(sourceLayout, p => p === '/w.mjs'), false);
  assert.equal(hasAgentNetRuntimeAssets(sourceLayout, p => p === '/c.wasm'), false);
  assert.equal(hasAgentNetRuntimeAssets(sourceLayout, () => true), true);
  assert.equal(hasAgentNetRuntimeAssets({ ...sourceLayout, packaged: true }, () => false), true);
});

test('Host device-link pushes session activity, turn-ended patches, and serves history view-intent and work-details', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-status-history-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-status-history-owner' });
  commitVolatileAppSession('cloud', 'test-status-history-owner', true);
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, recentWorkdirs, projectAliases]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec(`
    INSERT INTO sessions(id, source, title, working_dir, agent_kind, status, created_at, updated_at, active_turn_started_at)
    VALUES ('task-1', 'desktop', 'Status Task', '/repo', 'cc', 'active', 1000, 1000, 1000);
    INSERT INTO messages(id, client_id, session_id, role, content, tool_use_id, created_at) VALUES
      ('m-user', 'c-user', 'task-1', 'user', '"run check"', NULL, 1000),
      ('m-tool-use', 'c-tu', 'task-1', 'tool_use', '{"toolUseId":"tu-1","toolName":"Read","input":{"file_path":"/repo/a.ts"}}', 'tu-1', 1100),
      ('m-tool-res', 'c-tr', 'task-1', 'tool_result', '{"toolUseId":"tu-1","summary":"ok","fullText":"const a = 1;"}', 'tu-1', 1200),
      ('m-reply', 'c-reply', 'task-1', 'assistant', '"done"', NULL, 1300),
      ('m-err', 'c-err', 'task-1', 'error', '{"message":"boom","sdkError":"rate_limit"}', NULL, 1400);
  `);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'test-status-history-owner');
  const reader = createHostHistoryReader({ running: () => false, live: () => [] });
  setHistoryWorkPageReader((sid, onShape) => reader.page(sid, undefined, true, { workLines: true, onShape }));
  const hub = createEventHub();
  setOnSessionTurnEndedPersisted(
    (sessionId, patch, capturedScope) => {
      if (capturedScope && !broadcastTap.isDataOwnerBroadcastScopeCurrent(capturedScope)) return;
      hub.publish({ type: 'session_changed', sessionId, patch });
    },
    broadcastTap.captureDataOwnerBroadcastScope,
  );

  const sockets = new Map();
  const platforms = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  const clients = [];
  t.after(async () => {
    clients.forEach(c => c.stop());
    await host?.stop();
    setOnSessionTurnEndedPersisted(null);
    setHistoryWorkPageReader(null);
    for (const s of wss.clients) s.terminate();
    await new Promise(resolve => wss.close(resolve));
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  wss.on('connection', (socket, request) => {
    const match = /^Bearer synthetic-(host|ctrl-1|ctrl-2)$/.exec(request.headers.authorization ?? '');
    if (!match) { socket.close(1008); return; }
    const id = match[1];
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        platforms.set(id, frame.payload.platform);
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-user', capabilities: [],
        } }));
        for (const [peer, target] of sockets) for (const [deviceId, platform] of platforms) {
          if (peer !== deviceId && target.readyState === WebSocket.OPEN) {
            target.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId, platform, online: true, remoteControlEnabled: true } }));
          }
        }
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
    socket.once('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;

  const service = createHostService({
    getSession: async id => {
      const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
      return row ? { id: row.id, title: row.title, status: row.status, workingDir: row.workingDir } : null;
    },
    historyView: (id, before, opts) => readHostHistoryView(reader, id, before, opts),
    workDetails: (id, ref, after) => readHostWorkDetails(reader, id, ref, after),
    listRunningSessions: options => {
      const rows = [
        { sessionId: 'task-1', agentKind: 'claude-code', workDir: '/repo', capabilities: {}, isTurnRunning: false },
        { sessionId: 'task-idle', agentKind: 'claude-code', workDir: '/repo', capabilities: {}, isTurnRunning: false },
      ];
      return options?.summary === true && options?.snapshotVersion === 2
        ? { format: 'active-sessions-v2', sessions: rows }
        : rows;
    },
    clearSessionAttention: async (id, intent, expectedCompletionToken) => {
      await host.acknowledgeSessionRead(id, intent, expectedCompletionToken);
      return { ok: true };
    },
    markSessionUnread: async id => host.markSessionUnread(id),
    listManualUnread: async () => host.listManualUnreadSessionIds(),
    ackInterrupted: async id => { await ackSessionTurnEndedDurable(String(id)); return { ok: true }; },
    dismissError: (id, cid) => dismissHostErrorMessage(
      id,
      cid,
      message => {
        hub.publish({ type: 'message_created', sessionId: message.sessionId, messageId: message.id, message });
      },
      async (sid, clientId) => {
        if (sid === 'task-1' && clientId === 'c-deferred-err') {
          await new Promise(resolve => setTimeout(resolve, 20));
          await db.drizzle.insert(messages).values({
            id: 'm-deferred-err', clientId: 'c-deferred-err', sessionId: 'task-1', role: 'error',
            content: JSON.stringify({ message: 'overflow', sdkError: 'context_length' }), createdAt: 1500,
          }).run();
        }
      },
    ),
  });
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: service,
    subscribe: hub.subscribe,
    publish: hub.publish,
    createWebSocket: (u, headers) => new WebSocket(u, { headers }),
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  const attached = [];
  const server = createHostServer({ instanceId: 'fixture', token: 'synthetic-stream', events: hub, service });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let connected = false;
  const stop = startHostEventBridge({
    baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'synthetic-stream',
    onConnectionState: state => { connected = state.status === 'connected'; },
    broadcast() {},
    onPluginPush(channel, payload) {
      if (channel === 'agent-island:session-snapshots') attached.push(payload);
    },
  });
  t.after(async () => {
    stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await waitFor(() => connected);

  const mkClient = id => {
    const c = new DeviceLinkClient({
      getWsUrl: () => url,
      getToken: async () => `synthetic-${id}`,
      getHello: () => ({ platform: 'darwin', deviceName: id, appVersion: 'test', remoteControlEnabled: false, busy: false, capabilities: [] }),
      createWebSocket: (u, headers) => new WebSocket(u, { headers }),
    });
    clients.push(c);
    return c;
  };
  const c1 = mkClient('ctrl-1');
  const c2 = mkClient('ctrl-2');
  const c1Pushes = [];
  const c2Pushes = [];
  const off1 = c1.onFrame(frame => {
    if (frame.kind === 'push' && frame.src === 'host') c1Pushes.push({ ch: frame.payload.channel, payload: frame.payload.payload });
  });
  const off2 = c2.onFrame(frame => {
    if (frame.kind === 'push' && frame.src === 'host') c2Pushes.push({ ch: frame.payload.channel, payload: frame.payload.payload });
  });
  t.after(() => { off1(); off2(); });

  c1.start();
  await waitFor(() => c1.getStatus() === 'online');
  await c1.openLink('host', { controllerName: 'Mac 1', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  assert.equal((await c1.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions', 'session:task-1'] }] })).ok, true);

  hub.publish({ sessionId: 'task-1', event: { type: 'status', data: { isRunning: true } } });
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-1' && p.payload?.phase === 'running'));

  hub.publish({
    type: 'interaction_request',
    sessionId: 'task-1',
    request: { kind: 'permission', requestId: 'perm-1', toolName: 'Bash', input: { command: 'pwd' } },
  });
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.phase === 'needs-interaction' && p.payload?.interactionKind === 'permission'));

  hub.publish({ type: 'interaction_dismissed', sessionId: 'task-1', requestId: 'perm-1', reason: 'resolved' });
  const beforeWithdrawn = c1Pushes.length;
  hub.publish({
    type: 'interaction_dismissed',
    sessionId: 'task-1',
    requestId: 'ask-withdrawn-1',
    reason: 'question_withdrawn',
    resolvedAs: 'deny',
    withdrawalReason: '已从日志确认',
    decision: { kind: 'ask_user_question', answers: { q1: 'private-draft' } },
  });
  hub.publish({
    type: 'interaction_dismissed',
    sessionId: 'task-1',
    requestId: 'ask-withdrawn-empty',
    reason: 'question_withdrawn',
    withdrawalReason: '',
  });
  hub.publish({
    type: 'interaction_dismissed',
    sessionId: 'task-1',
    requestId: 'ask-withdrawn-nonstring',
    reason: 'question_withdrawn',
    withdrawalReason: 123,
  });
  await waitFor(() => c1Pushes.slice(beforeWithdrawn).some(
    p => p.ch === 'maker:interaction-dismissed' && p.payload?.requestId === 'ask-withdrawn-nonstring',
  ));
  assert.deepEqual(
    c1Pushes.slice(beforeWithdrawn)
      .filter(p => p.ch === 'maker:interaction-dismissed' && p.payload?.requestId?.startsWith('ask-withdrawn-'))
      .map(p => p.payload),
    [
      {
        sessionId: 'task-1',
        requestId: 'ask-withdrawn-1',
        reason: 'question_withdrawn',
        resolvedAs: 'deny',
        withdrawalReason: '已从日志确认',
      },
      {
        sessionId: 'task-1',
        requestId: 'ask-withdrawn-empty',
        reason: 'question_withdrawn',
        withdrawalReason: '',
      },
      {
        sessionId: 'task-1',
        requestId: 'ask-withdrawn-nonstring',
        reason: 'question_withdrawn',
      },
    ],
  );
  hub.publish({ sessionId: 'task-1', event: { type: 'done', data: {} } });
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.phase === 'completed' && p.payload?.attention === true));

  const ownerStamp = broadcastTap.captureDataOwnerBroadcastScope().ownerStamp;
  assert.ok(ownerStamp?.dataOwnerId);
  const staleStamp = { ...ownerStamp, ownerGeneration: ownerStamp.ownerGeneration - 1 };
  const beforeSessionAction = c1Pushes.length;
  for (const [stamp, sentAt] of [[staleStamp, 300], [ownerStamp, 400]]) {
    hub.publish({ type: 'session_changed', sessionAction: true, ownerStamp: stamp,
      sessionId: 'task-1', patch: { userSendAt: new Date(sentAt).toISOString() } });
  }
  await waitFor(() => c1Pushes.slice(beforeSessionAction).some(p => p.payload?.patch?.userSendAt === new Date(400).toISOString()));
  assert.deepEqual(c1Pushes.slice(beforeSessionAction).filter(p => p.ch === 'local-db:sessions:patched' && p.payload?.patch?.userSendAt)
    .map(p => p.payload), [{ sessionId: 'task-1', patch: { userSendAt: new Date(400).toISOString() } }]);

  markSessionTurnEnded('task-1', 2000);
  await drainSessionActiveTurnWrites('task-1');
  await waitFor(() => c1Pushes.some(p => p.ch === 'local-db:sessions:patched' && p.payload?.sessionId === 'task-1' && p.payload?.patch?.lastTurnEndedAt === 2000));

  c2.start();
  await waitFor(() => c2.getStatus() === 'online');
  await c2.openLink('host', { controllerName: 'Mac 2', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  assert.equal((await c2.invoke('host', { channel: 'device-link:subscribe', args: [{ topics: ['sessions'] }] })).ok, true);
  await waitFor(() => c2Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-1' && p.payload?.phase === 'completed' && p.payload?.attention === true));

  const fg = await c2.invoke('host', { channel: TASK_ACTIVITY_SNAPSHOT, args: [] });
  assert.equal(fg.ok, true, JSON.stringify(fg));
  assert.equal(fg.result.schemaVersion, 1);
  assert.equal(fg.result.unreadCount, 1);

  const active = await c2.invoke('host', { channel: 'maker:list-active', args: [{ summary: true, snapshotVersion: 2 }] });
  assert.equal(active.ok, true, JSON.stringify(active));
  assert.equal(active.result.format, 'active-sessions-v2');
  const activeMap = new Map(active.result.sessions.map(s => [s.sessionId, s]));
  assert.equal(activeMap.get('task-1')?.activityPhase, 'completed');
  assert.equal(activeMap.get('task-1')?.activityAttention, true);
  assert.equal(activeMap.get('task-idle')?.activityPhase, 'idle');
  assert.equal(activeMap.get('task-idle')?.activityAttention, false);

  hub.publish({ sessionId: 'task-closed-unread', event: { type: 'status', data: { isRunning: true } } });
  hub.publish({ sessionId: 'task-closed-unread', event: { type: 'done', data: {} } });
  const activeWithClosed = await c2.invoke('host', { channel: 'maker:list-active', args: [{ summary: true, snapshotVersion: 2 }] });
  assert.equal(activeWithClosed.ok, true, JSON.stringify(activeWithClosed));
  assert.equal(activeWithClosed.result.sessions.find(s => s.sessionId === 'task-closed-unread')?.activityPhase, 'completed');
  assert.equal(activeWithClosed.result.sessions.find(s => s.sessionId === 'task-closed-unread')?.activityAttention, true);
  const legacyWithClosed = await c2.invoke('host', { channel: 'maker:list-active', args: [] });
  assert.equal(legacyWithClosed.ok, true, JSON.stringify(legacyWithClosed));
  assert.equal(legacyWithClosed.result.some(s => s.sessionId === 'task-closed-unread'), false);
  await c1.invoke('host', { channel: 'notification:clear-session-attention', args: ['task-closed-unread', 'explicit'] });

  await waitFor(() => attached.at(-1)?.some(item => item.sessionId === 'task-1' && item.phase === 'completed' && item.attention));
  const cleared = await c1.invoke('host', { channel: 'notification:clear-session-attention', args: ['task-1', 'explicit'] });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  await waitFor(() => c1Pushes.some(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-1' && p.payload?.attention === false));

  await waitFor(() => !attached.at(-1).some(item => item.sessionId === 'task-1' && item.attention));

  hub.publish({ sessionId: 'task-1', event: { type: 'status', data: { isRunning: true },
    turnOrigin: { kind: 'scheduler', scheduleId: 'watch', runId: 'run-1' } } });
  const activeRun = await c2.invoke('host', { channel: 'maker:list-active', args: [{ summary: true, snapshotVersion: 2 }] });
  const runRow = activeRun.result.sessions.find(s => s.sessionId === 'task-1');
  assert.equal(runRow?.activityPhase, 'running');
  hub.publish({ sessionId: 'task-1', event: { type: 'done', data: {} } });
  await waitFor(() => attached.at(-1)?.some(item => item.sessionId === 'task-1' && item.attention));
  const clearResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/notifications/clear-session-attention`, {
    method: 'POST', headers: { authorization: 'Bearer synthetic-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'task-1', intent: 'explicit' }),
  });
  assert.equal(clearResponse.status, 200);
  await waitFor(() => !attached.at(-1).some(item => item.sessionId === 'task-1' && item.attention));

  const c2BeforeManual = c2Pushes.length;
  const marked = await c1.invoke('host', { channel: 'notification:mark-session-unread', args: ['task-1'] });
  assert.equal(marked.ok, true, JSON.stringify(marked));
  assert.equal(marked.result?.marked, true);
  assert.equal(typeof marked.result?.completionToken, 'string');
  const manualToken = marked.result.completionToken;
  await waitFor(() => c2Pushes.slice(c2BeforeManual).some(
    p => p.ch === SESSION_ACTIVITY_CHANNEL
      && p.payload?.sessionId === 'task-1'
      && p.payload?.phase === 'completed'
      && p.payload?.attention === true
      && p.payload?.completionToken === manualToken
      && p.payload?.completionNotification === 'silent',
  ));
  const activeAfterManual = await c2.invoke('host', { channel: 'maker:list-active', args: [{ summary: true, snapshotVersion: 2 }] });
  assert.equal(activeAfterManual.ok, true);
  const manualRow = activeAfterManual.result.sessions.find(s => s.sessionId === 'task-1');
  assert.equal(manualRow?.activityPhase, 'completed');
  assert.equal(manualRow?.activityAttention, true);
  assert.equal(manualRow?.activityCompletionToken, manualToken);

  const listManualRes = await fetch(`http://127.0.0.1:${server.address().port}/api/notifications/list-manual-unread`, {
    method: 'POST', headers: { authorization: 'Bearer synthetic-stream', 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(listManualRes.status, 200);
  assert.deepEqual(await listManualRes.json(), ['task-1']);

  await c2.invoke('host', {
    channel: 'notification:clear-session-attention',
    args: ['task-1', 'explicit'],
  });
  assert.equal(host.getSessionActivityMap().get('task-1')?.attention, true);

  await c2.invoke('host', {
    channel: 'notification:clear-session-attention',
    args: ['task-1', 'explicit', 'stale-token-from-before-mark'],
  });
  assert.equal(host.getSessionActivityMap().get('task-1')?.attention, true);

  const askedStale = await c2.invoke('host', {
    channel: 'notification:clear-session-attention',
    args: ['task-1', 'passive', 'stale-token-from-before-mark', { reportCleared: true }],
  });
  assert.deepEqual(askedStale.result, { cleared: false });
  assert.equal(host.getSessionActivityMap().get('task-1')?.attention, true);

  const c1BeforeReadSync = c1Pushes.length;
  const askedCurrent = await c2.invoke('host', {
    channel: 'notification:clear-session-attention',
    args: ['task-1', 'explicit', manualToken, { reportCleared: true }],
  });
  assert.deepEqual(askedCurrent.result, { cleared: true });
  const askedAgain = await c2.invoke('host', {
    channel: 'notification:clear-session-attention',
    args: ['task-1', 'explicit', manualToken, { reportCleared: true }],
  });
  assert.deepEqual(askedAgain.result, { cleared: false });
  const notAsked = await c2.invoke('host', {
    channel: 'notification:clear-session-attention',
    args: ['task-1', 'explicit', manualToken],
  });
  assert.equal(notAsked.ok, true);
  assert.equal(notAsked.result ?? null, null);
  await waitFor(() => c1Pushes.slice(c1BeforeReadSync).some(
    p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-1' && p.payload?.attention === false,
  ));
  assert.equal(host.listManualUnreadSessionIds().includes('task-1'), false);

  const completeReceiptTask = async () => {
    const mark = c1Pushes.length;
    const find = () => c1Pushes.slice(mark).find(p => p.ch === SESSION_ACTIVITY_CHANNEL && p.payload?.sessionId === 'task-receipt'
      && p.payload?.phase === 'completed' && p.payload?.attention === true && p.payload?.completionToken);
    hub.publish({ sessionId: 'task-receipt', event: { type: 'status', data: { isRunning: true } } });
    hub.publish({ sessionId: 'task-receipt', event: { type: 'done', data: {} } });
    await waitFor(find);
    return find().payload.completionToken;
  };
  const readReceipt = token => c1.invoke('host', {
    channel: 'notification:clear-session-attention',
    args: ['task-receipt', 'passive', token, { reportCleared: true }],
  });
  const firstBatch = await completeReceiptTask();
  const secondBatch = await completeReceiptTask();
  assert.notEqual(firstBatch, secondBatch);
  assert.deepEqual((await readReceipt(firstBatch)).result, { cleared: false });
  assert.equal(host.getSessionActivityMap().get('task-receipt')?.attention, true);
  assert.deepEqual((await readReceipt(secondBatch)).result, { cleared: true });
  const thirdBatch = await completeReceiptTask();
  const handMarked = await c1.invoke('host', { channel: 'notification:mark-session-unread', args: ['task-receipt'] });
  assert.notEqual(handMarked.result?.completionToken, secondBatch);
  assert.deepEqual((await readReceipt(secondBatch)).result, { cleared: false });
  assert.equal(host.getSessionActivityMap().get('task-receipt')?.attention, true);
  assert.equal(typeof thirdBatch, 'string');

  const view = await c1.invoke('host', { channel: 'local-db:messages:view', args: ['task-1', { lazyDetails: true, workLines: true }] });
  assert.equal(view.ok, true, JSON.stringify(view));
  const workItem = view.result.items.find(item => item.type === 'work');
  assert.ok(workItem, JSON.stringify(view.result.items));

  const intentOk = await c1.invoke('host', { channel: 'local-db:messages:view-intent', args: ['task-1', [{ key: workItem.key }]] });
  assert.equal(intentOk.ok, true, JSON.stringify(intentOk));
  const intentBad = await c1.invoke('host', { channel: 'local-db:messages:view-intent', args: ['task-1', 'not-an-array'] });
  assert.equal(intentBad.ok, false);
  assert.match(intentBad.error?.message ?? '', /INVALID_PARAMS/);

  const legacyView = await c1.invoke('host', { channel: 'local-db:messages:view', args: ['task-1', {}] });
  assert.equal(legacyView.ok, true, JSON.stringify(legacyView));
  assert.ok(legacyView.result.items.some(item => item.type === 'work'));

  const workRef = {
    key: workItem.key,
    firstMessageId: workItem.summary.firstMessageId,
    lastMessageId: workItem.summary.lastMessageId,
    ...(workItem.summary.firstStoredMessageId ? { firstStoredMessageId: workItem.summary.firstStoredMessageId } : {}),
    ...(workItem.summary.lastStoredMessageId ? { lastStoredMessageId: workItem.summary.lastStoredMessageId } : {}),
  };
  const details = await c1.invoke('host', { channel: 'local-db:messages:work-details', args: ['task-1', workRef, {}] });
  assert.equal(details.ok, true, JSON.stringify(details));
  assert.deepEqual(details.result.messages.map(m => m.id), ['m-tool-use', 'm-tool-res']);

  const beforeAckCount = c1Pushes.length;
  const ack = await c1.invoke('host', { channel: 'local-db:sessions:ack-interrupted', args: ['task-1'] });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  await waitFor(() => c1Pushes.slice(beforeAckCount).some(p => p.ch === 'local-db:sessions:patched' && p.payload?.sessionId === 'task-1' && typeof p.payload?.patch?.lastTurnEndedAt === 'number'));

  const dismissed = await c1.invoke('host', { channel: 'local-db:messages:dismiss-error', args: ['task-1', 'c-err'] });
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed));
  const dismissedContent = typeof dismissed.result.content === 'string' ? JSON.parse(dismissed.result.content) : dismissed.result.content;
  assert.equal(dismissedContent.dismissed, true);
  assert.equal(dismissedContent.sdkError, 'rate_limit');
  await waitFor(() => c1Pushes.some(p => p.ch === 'local-db:messages:created' && p.payload?.message?.clientId === 'c-err'));

  const deferredDismiss = await c1.invoke('host', { channel: 'local-db:messages:dismiss-error', args: ['task-1', 'c-deferred-err'] });
  assert.equal(deferredDismiss.ok, true, JSON.stringify(deferredDismiss));
  const deferredContent = typeof deferredDismiss.result.content === 'string' ? JSON.parse(deferredDismiss.result.content) : deferredDismiss.result.content;
  assert.equal(deferredContent.dismissed, true);

  const dismissMissing = await c1.invoke('host', { channel: 'local-db:messages:dismiss-error', args: ['task-1', 'c-reply'] });
  assert.equal(dismissMissing.ok, false);
  assert.match(dismissMissing.error?.message ?? '', /NOT_FOUND/);
});

test('Host stop() prioritizes active executing remote-agent controller for shutdown notice over 64 idle peers', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-shutdown-priority-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-shutdown-priority-owner' });
  const sockets = new Map();
  const shutdownTargets = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  let activeClient;
  t.after(async () => {
    activeClient?.stop();
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-close' && id === 'host' && frame.payload?.reason === 'shutdown') {
        shutdownTargets.push(frame.dst);
        if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
          sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
        }
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
    remoteAgentPluginEngines: {
      isOffered: () => true,
      checkHostedReserve: async () => 'ok',
      getMaker: () => ({
        startHostedAgentSession: async (_kind, options) => ({
          id: options.sessionId || 'hosted-session-1',
          model: 'fixture-model',
          onEvent: () => () => {},
          send: async () => {},
          abort: async () => {},
          close: async () => {},
        }),
      }),
    },
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  const hostSocket = sockets.get('host');
  assert.ok(hostSocket);
  for (let i = 0; i < 64; i += 1) {
    hostSocket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: `link-idle-${i}`,
      src: `idle-${i}`,
      dst: 'host',
      payload: { controllerName: `idle-${i}`, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
    }));
  }
  await waitFor(() => host.state().controllers.length >= 64);

  activeClient = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-active-ctrl',
    getHello: () => ({ deviceName: 'active-ctrl', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  activeClient.start();
  await waitFor(() => activeClient.getStatus() === 'online');
  await activeClient.openLink('host', { controllerName: 'active-ctrl', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  const opened = await activeClient.invoke('host', {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{
      op: 'open',
      runId: randomUUID(),
      agentKind: 'acp',
      payload: {
        json: {
          sessionId: 'sess-shutdown-1',
          virtualWorkspace: true,
          workspace: {
            workingDir: profile,
            platform: process.platform,
          },
          options: {
            providerId: 'plugin-engine-1',
            model: 'fixture-model',
            permissionMode: 'ask',
            workingDir: profile,
          },
        },
      },
    }],
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  await host.stop();
  assert.ok(
    shutdownTargets.includes('active-ctrl'),
    `expected active-ctrl in shutdown targets (got ${shutdownTargets.length} targets, first 3: ${shutdownTargets.slice(0, 3).join(',')})`,
  );
});

test('Host runs built-in engines for a same-account computer only on providers opened to remote use', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-builtin-hosting-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-builtin-hosting-owner' });
  const sockets = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  let controller;
  t.after(async () => {
    controller?.stop();
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-same-user', capabilities: [] },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const starts = [];
  const providerView = id => ({
    id,
    name: id,
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'apiKey' },
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' } },
    connected: true,
    models: { 'claude-code': [{ id: 'model-a', name: 'Model A' }] },
  });
  const maker = {
    listAvailableAgents: () => ['claude-code'],
    startHostedAgentSession: async (kind, options) => {
      starts.push({ kind, options });
      const end = Promise.withResolvers();
      return {
        id: options.sessionId,
        agentKind: kind,
        requestSessionId: `claude-sdk-${options.sessionId}`,
        model: options.model,
        onEvent: () => () => {},
        events: () => ({ async *[Symbol.asyncIterator]() { await end.promise; } }),
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {},
        send: async () => {},
        steer: async () => {},
        abort: async () => {},
        close: async () => { end.resolve(); },
      };
    },
    forkSdkSession: async () => { throw new Error('unused'); },
  };
  let draining = false;
  const maintenance = {
    get closed() { return draining; },
    assertAccepting() { if (draining) throw new Error('maintenance'); },
    invalidate() {},
  };
  let generating;
  const finish = Promise.withResolvers();
  host = createHostDeviceLink({
    maintenance,
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
    remoteAgentPluginEngines: {
      isOffered: () => false,
      supportsHostToolsOnly: () => false,
      checkHostedReserve: async () => 'ok',
      getMaker: () => maker,
    },
    remoteAgentBuiltinHosting: createHostBuiltinRemoteHosting({
      textAdmission: { holdGeneration: () => 0, assertWritable() {}, assertAccepting: maintenance.assertAccepting },
      getOneShot: () => ({
        async requestExplicitUtilityText(_prompt, options) {
          if (!await options.beforeDispatch()) return { ok: false };
          generating = options;
          return finish.promise;
        },
      }),
      getMaker: () => maker,
      readProviders: async () => [providerView('provider-open'), providerView('provider-closed')],
      isRemoteProviderInvocationAllowed: providerId => providerId === 'provider-open',
      modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: null }) }),
      readInheritedReserve: () => 0,
      readBoundSubscriptionBelowReserve: async () => undefined,
      readBoundPluginEngineBelowReserve: async () => undefined,
      piAgentHome: () => path.join(profile, 'pi-agent-home'),
      purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
    }),
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  controller = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-same-account-ctrl',
    getHello: () => ({ deviceName: 'same-account-ctrl', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  controller.start();
  await waitFor(() => controller.getStatus() === 'online');
  await controller.openLink('host', { controllerName: 'same-account-ctrl', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });

  const caps = await controller.invoke('host', { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] });
  assert.equal(caps.ok, true, JSON.stringify(caps));
  assert.deepEqual(caps.result.agents, [
    { kind: 'claude-code', available: true },
    { kind: 'codex', available: false },
    { kind: 'pi', available: false },
  ]);
  assert.equal(caps.result.nativeFork, true);
  assert.equal(caps.result.runtimeSelectionReceipt, true);

  await t.test('maintenance drains accepted text but rejects a new start', async () => {
    const requestId = randomUUID();
    const send = payload => controller.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'text', requestId, ...payload }],
    });
    const start = {
      action: 'start', providerId: 'provider-open', agentKind: 'claude-code', model: 'model-a',
      prompt: 'sample', maxTokens: 128,
    };
    try {
      assert.deepEqual(await send(start), { ok: true, result: { accepted: true } });
      await waitFor(() => !!generating);
      draining = true;
      assert.equal((await send({ ...start, requestId: randomUUID() })).ok, false);
      generating.onText('one');
      assert.deepEqual(await send({ action: 'read', offset: 0 }), { ok: true, result: { text: 'one', done: false } });
      finish.resolve({ ok: true, text: 'one two' });
      assert.deepEqual(await send({ action: 'read', offset: 3 }), { ok: true, result: { text: ' two', done: true } });
      assert.deepEqual(await send({ action: 'release' }), { ok: true, result: { released: true } });
    } finally {
      draining = false;
      finish.resolve({ ok: false });
    }
  });

  const open = (sessionId, providerId) => controller.invoke('host', {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{
      op: 'open',
      runId: randomUUID(),
      agentKind: 'claude-code',
      payload: {
        json: {
          sessionId,
          virtualWorkspace: true,
          workspace: { workingDir: profile, platform: process.platform },
          options: { providerId, model: 'model-a', permissionMode: 'ask', workingDir: profile },
        },
      },
    }],
  });

  const denied = await open('sess-builtin-closed', 'provider-closed');
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.match(JSON.stringify(denied), /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
  assert.equal(starts.length, 0);

  const opened = await open('sess-builtin-open', 'provider-open');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  await waitFor(() => starts.length === 1);
  assert.equal(starts[0].kind, 'claude-code');
  assert.equal(starts[0].options.providerId, 'provider-open');
  assert.equal(starts[0].options.model, 'model-a');
  assert.ok(starts[0].options.deviceHosted, 'hosted session must carry the controller workspace bridge');
  assert.equal(starts[0].options.deviceHosted.guest, undefined);

  const hostSessionId = starts[0].options.sessionId;
  await waitFor(() => host.resolveRemoteAgentClaudeSessionId(`claude-sdk-${hostSessionId}`) === hostSessionId);
  assert.equal(host.resolveRemoteAgentClaudeSessionId('claude-sdk-unknown'), null);
  await host.stop();
  assert.equal(host.resolveRemoteAgentClaudeSessionId(`claude-sdk-${hostSessionId}`), null);
});

test('Host maintenance drain allows poll and push for active remote runs while rejecting new work', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-maintenance-remote-run-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-maintenance-remote-run-owner' });
  const sockets = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  let controller;
  t.after(async () => {
    controller?.stop();
    await host?.stop().catch(() => {});
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-same-user', capabilities: [] },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const starts = [];
  const sentMessages = [];
  const emitters = [];
  const provider = {
    id: 'provider-open',
    name: 'provider-open',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'apiKey' },
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' } },
    connected: true,
    models: { 'claude-code': [{ id: 'model-a', name: 'Model A' }] },
  };
  const maker = {
    listAvailableAgents: () => ['claude-code'],
    startHostedAgentSession: async (kind, options) => {
      starts.push({ kind, options });
      const queuedEvents = [];
      let nextEvent = null;
      let closed = false;
      const emitEvent = event => {
        if (closed) return;
        if (nextEvent) {
          const resolve = nextEvent;
          nextEvent = null;
          resolve(event);
        } else {
          queuedEvents.push(event);
        }
      };
      emitters.push(emitEvent);
      return {
        id: options.sessionId,
        agentKind: kind,
        requestSessionId: `claude-sdk-${options.sessionId}`,
        model: options.model,
        onEvent: () => () => {},
        events: () => ({
          async *[Symbol.asyncIterator]() {
            while (!closed) {
              if (queuedEvents.length) {
                yield queuedEvents.shift();
                continue;
              }
              const event = await new Promise(resolve => { nextEvent = resolve; });
              if (event) yield event;
            }
          },
        }),
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {},
        send: async message => { sentMessages.push(message); },
        steer: async () => {},
        abort: async () => {},
        close: async () => {
          closed = true;
          const resolve = nextEvent;
          nextEvent = null;
          resolve?.(null);
        },
      };
    },
    forkSdkSession: async () => { throw new Error('unused'); },
  };
  let draining = false;
  let held = null;
  const maintenance = {
    get closed() { return draining; },
    assertAccepting() { if (draining) throw new Error('maintenance'); },
    invalidate() {},
  };
  host = createHostDeviceLink({
    maintenance,
    businessWriteHold: () => held,
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
    remoteAgentPluginEngines: {
      isOffered: () => false,
      supportsHostToolsOnly: () => false,
      checkHostedReserve: async () => 'ok',
      getMaker: () => maker,
    },
    remoteAgentBuiltinHosting: createHostBuiltinRemoteHosting({
      textAdmission: { holdGeneration: () => 0, assertWritable() {}, assertAccepting: maintenance.assertAccepting },
      getOneShot: () => ({
        async requestExplicitUtilityText(_prompt, options) {
          if (!await options.beforeDispatch()) return { ok: false };
          return { ok: true, text: 'ok' };
        },
      }),
      getMaker: () => maker,
      readProviders: async () => [provider],
      isRemoteProviderInvocationAllowed: providerId => providerId === 'provider-open',
      modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: null }) }),
      readInheritedReserve: () => 0,
      readBoundSubscriptionBelowReserve: async () => undefined,
      readBoundPluginEngineBelowReserve: async () => undefined,
      piAgentHome: () => path.join(profile, 'pi-agent-home'),
      purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
    }),
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  controller = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-same-account-ctrl',
    getHello: () => ({ deviceName: 'same-account-ctrl', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  controller.start();
  await waitFor(() => controller.getStatus() === 'online');
  await controller.openLink('host', { controllerName: 'same-account-ctrl', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });

  const openRun = (runId, sessionId) => controller.invoke('host', {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{
      op: 'open',
      runId,
      agentKind: 'claude-code',
      payload: {
        json: {
          sessionId,
          virtualWorkspace: true,
          workspace: { workingDir: profile, platform: process.platform },
          options: { providerId: 'provider-open', model: 'model-a', permissionMode: 'ask', workingDir: profile },
        },
      },
    }],
  });

  const runId = randomUUID();
  let cursor = 0;
  let buffered = '';
  const pendingEvents = [];
  const pollUntil = async match => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const existingIndex = pendingEvents.findIndex(match);
      if (existingIndex >= 0) return pendingEvents.splice(existingIndex, 1)[0];
      const polled = await controller.invoke('host', {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 50 }],
      });
      assert.equal(polled.ok, true, JSON.stringify(polled));
      const run = polled.result.runs[0];
      if (!run) continue;
      assert.ok(!run.missing, JSON.stringify(polled));
      cursor = run.cursor;
      if (run.data) {
        buffered += Buffer.from(run.data, 'base64').toString('utf8');
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) pendingEvents.push(JSON.parse(line));
        }
      }
    }
    throw new Error(`timed out waiting for remote agent event: ${JSON.stringify(pendingEvents)}`);
  };

  assert.equal(host.maintenanceActivity().count, 0);
  const opened = await openRun(runId, 'sess-maintenance-active');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  await pollUntil(event => event.t === 'started');
  assert.equal(starts.length, 1);
  assert.equal(host.maintenanceActivity().count, 1);

  try {
    draining = true;

    emitters[0]({ type: 'text', source: 'claude-code', data: { text: 'during-drain' } });
    const drainEvent = await pollUntil(event => event.t === 'event' && event.event?.data?.text === 'during-drain');
    assert.equal(drainEvent.event.data.text, 'during-drain');

    const pushDuringDrain = await controller.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'push', runId, seq: 1, frames: [{ connId: 'c1', kind: 'message', data: '{"ok":true}' }] }],
    });
    assert.deepEqual(pushDuringDrain, { ok: true, result: {} });
    assert.equal(host.maintenanceActivity().count, 1);

    const openDuringDrain = await openRun(randomUUID(), 'sess-maintenance-rejected');
    assert.equal(openDuringDrain.ok, false, JSON.stringify(openDuringDrain));
    assert.equal(starts.length, 1);

    const sendDuringDrain = await controller.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [{ content: 'blocked-during-drain', attachments: [] }] } }],
    });
    assert.equal(sendDuringDrain.ok, false, JSON.stringify(sendDuringDrain));
    assert.equal(sentMessages.length, 0);

    const textDuringDrain = await controller.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{
        op: 'text',
        requestId: randomUUID(),
        action: 'start',
        providerId: 'provider-open',
        agentKind: 'claude-code',
        model: 'model-a',
        prompt: 'sample',
        maxTokens: 128,
      }],
    });
    assert.equal(textDuringDrain.ok, false, JSON.stringify(textDuringDrain));

    draining = false;

    const sendCallId = randomUUID();
    const sendAfterDrain = await controller.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId, callId: sendCallId, method: 'send', payload: { json: [{ content: 'after-drain', attachments: [] }] } }],
    });
    assert.equal(sendAfterDrain.ok, true, JSON.stringify(sendAfterDrain));
    const sendResult = await pollUntil(event => event.t === 'result' && event.callId === sendCallId);
    assert.equal(sendResult.ok, true, JSON.stringify(sendResult));
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].content, 'after-drain');

    held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held';

    const pushWhileHeld = await controller.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'push', runId, seq: 2, frames: [{ connId: 'c1', kind: 'message', data: '{"ok":true}' }] }],
    });
    assert.equal(pushWhileHeld.ok, false, JSON.stringify(pushWhileHeld));

    emitters[0]({ type: 'text', source: 'claude-code', data: { text: 'during-hold' } });
    const heldEvent = await pollUntil(event => event.t === 'event' && event.event?.data?.text === 'during-hold');
    assert.equal(heldEvent.event.data.text, 'during-hold');
  } finally {
    draining = false;
    held = null;
  }

  const closed = await controller.invoke('host', {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId, mode: 'close', reason: 'navigation' }],
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  await waitFor(() => host.maintenanceActivity().count === 0);
  await host.stop();
});

test('Host confirms mid-task remote model, effort and fastMode switches for same-account controllers while rejecting shared guests', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-runtime-selection-receipt-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-runtime-selection-owner' });
  const sockets = new Map();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  let controller;
  let guest;
  t.after(async () => {
    controller?.stop();
    guest?.stop();
    await host?.stop().catch(() => {});
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: id === 'guest' ? 'synthetic-other-user' : 'synthetic-same-user',
            capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        const source = id === 'guest' ? { role: 'guest', memberId: 'member-fixture' } : { role: 'host' };
        const providerShare = frame.providerShare && { ...frame.providerShare, source };
        sockets.get(frame.dst).send(JSON.stringify({ ...frame, src: id, ...(providerShare ? { providerShare } : {}) }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const starts = [];
  const models = [
    { id: 'model-a', name: 'Model A', efforts: ['medium', 'high'], supportsFastMode: true },
    { id: 'model-b', name: 'Model B', efforts: ['medium', 'high'], supportsFastMode: true },
  ];
  const provider = {
    id: 'provider-open',
    name: 'provider-open',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'apiKey' },
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' } },
    connected: true,
    models: { 'claude-code': models },
  };
  const maker = {
    listAvailableAgents: () => ['claude-code'],
    startHostedAgentSession: async (kind, options) => {
      starts.push({ kind, options });
      const end = Promise.withResolvers();
      let currentModel = options.model;
      let currentEffort = options.effort ?? null;
      let currentFastMode = options.fastMode ?? false;
      return {
        id: options.sessionId,
        agentKind: kind,
        requestSessionId: `claude-sdk-${options.sessionId}`,
        get model() { return currentModel; },
        getEffort: () => currentEffort,
        getFastMode: () => currentFastMode,
        setModel: async next => { currentModel = next; },
        setEffort: async next => { currentEffort = next; },
        setFastMode: async next => { currentFastMode = next; },
        applyHostedRuntimeSelection: async (nextModel, { effort, fastMode }) => {
          currentModel = nextModel;
          currentEffort = effort;
          currentFastMode = fastMode;
          return { model: currentModel, effort: currentEffort, fastMode: currentFastMode };
        },
        onEvent: () => () => {},
        events: () => ({ async *[Symbol.asyncIterator]() { await end.promise; } }),
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {},
        send: async () => {},
        steer: async () => {},
        abort: async () => {},
        close: async () => { end.resolve(); },
      };
    },
    forkSdkSession: async () => { throw new Error('unused'); },
  };
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
    remoteAgentPluginEngines: {
      isOffered: () => false,
      supportsHostToolsOnly: () => false,
      checkHostedReserve: async () => 'ok',
      getMaker: () => maker,
    },
    remoteAgentBuiltinHosting: createHostBuiltinRemoteHosting({
      getMaker: () => maker,
      readProviders: async () => [provider],
      isRemoteProviderInvocationAllowed: providerId => providerId === 'provider-open',
      modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: null }) }),
      readInheritedReserve: () => 0,
      readBoundSubscriptionBelowReserve: async () => undefined,
      readBoundPluginEngineBelowReserve: async () => undefined,
      piAgentHome: () => path.join(profile, 'pi-agent-home'),
      purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
    }),
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');

  controller = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-same-account-ctrl',
    getHello: () => ({ deviceName: 'same-account-ctrl', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  controller.start();
  await waitFor(() => controller.getStatus() === 'online');
  await controller.openLink('host', { controllerName: 'same-account-ctrl', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });

  const caps = await controller.invoke('host', { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] });
  assert.equal(caps.ok, true, JSON.stringify(caps));
  assert.equal(caps.result.runtimeSelectionReceipt, true);

  const runId = randomUUID();
  let cursor = 0;
  let buffered = '';
  const pendingEvents = [];
  const pollUntil = async match => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const existingIndex = pendingEvents.findIndex(match);
      if (existingIndex >= 0) return pendingEvents.splice(existingIndex, 1)[0];
      const polled = await controller.invoke('host', {
        channel: REMOTE_AGENT_CHANNEL,
        args: [{ op: 'poll', runs: [{ runId, cursor }], waitMs: 50 }],
      });
      assert.equal(polled.ok, true, JSON.stringify(polled));
      const run = polled.result.runs[0];
      if (!run) continue;
      assert.ok(!run.missing, JSON.stringify(polled));
      cursor = run.cursor;
      if (run.data) {
        buffered += Buffer.from(run.data, 'base64').toString('utf8');
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) pendingEvents.push(JSON.parse(line));
        }
      }
    }
    throw new Error(`timed out waiting for remote agent event: ${JSON.stringify(pendingEvents)}`);
  };

  const opened = await controller.invoke('host', {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{
      op: 'open',
      runId,
      agentKind: 'claude-code',
      payload: {
        json: {
          sessionId: 'sess-runtime-selection',
          virtualWorkspace: true,
          requireRuntimeSelection: true,
          workspace: { workingDir: profile, platform: process.platform },
          options: { providerId: 'provider-open', model: 'model-a', effort: 'medium', fastMode: false, permissionMode: 'ask', workingDir: profile },
        },
      },
    }],
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const started = await pollUntil(event => event.t === 'started');
  assert.deepEqual(started.handle.runtimeSelectionReceipt, {
    deviceId: 'host',
    providerId: 'provider-open',
    requestedModel: 'model-a',
    model: 'model-a',
    effort: 'medium',
    fastMode: false,
  });

  const applySelection = async (model, effort, fastMode) => {
    const callId = randomUUID();
    const called = await controller.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{
        op: 'call',
        runId,
        callId,
        method: 'setModel',
        payload: { json: [model, { providerId: 'provider-open', remoteRuntimeAxes: { effort, fastMode } }] },
      }],
    });
    assert.equal(called.ok, true, JSON.stringify(called));
    const result = await pollUntil(event => event.t === 'result' && event.callId === callId);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.value, {
      deviceId: 'host',
      providerId: 'provider-open',
      requestedModel: model,
      model,
      effort,
      fastMode,
    });
  };

  await applySelection('model-b', 'medium', false);
  await applySelection('model-b', 'high', false);
  await applySelection('model-b', 'high', true);
  await applySelection('model-b', 'high', false);

  guest = new DeviceLinkClient({
    getWsUrl: () => url,
    getToken: async () => 'synthetic-guest',
    getHello: () => ({ deviceName: 'guest', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  guest.start();
  await waitFor(() => guest.getStatus() === 'online');
  const hostSharePeer = providerShareHostPeer('share-fixture', 'host');
  await assert.rejects(
    guest.openLink(hostSharePeer, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY] }),
    /closed|revoked|denied|rejected/i,
  );
  const guestCaps = await guest.invoke(hostSharePeer, { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] }).catch(error => ({ ok: false, error }));
  assert.equal(guestCaps.ok, false);
  assert.equal(starts.length, 1);

  await controller.invoke('host', { channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId, mode: 'close', reason: 'navigation' }] });
  await host.stop();
});

test('Host syncs online peer WOL profile on connect and persists it to profileDir registry', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-sync-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-sync-owner' });
  const sockets = new Map();
  let profileRequested = false;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    sockets.set(id, socket);
    socket.on('close', () => { if (sockets.get(id) === socket) sockets.delete(id); });
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && frame.dst === 'peer-pc') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: 'peer-pc',
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.dst === 'peer-pc' && frame.payload?.channel === WOL_WAKE_CHANNEL) {
        if (frame.payload?.args?.[0]?.op === 'profile') {
          profileRequested = true;
          socket.send(JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: frame.id,
            src: 'peer-pc',
            dst: id,
            payload: {
              ok: true,
              result: {
                version: 1,
                interfaces: [
                  { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
                ],
                remotePowerEnabled: false,
              },
            },
          }));
        }
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => ({
      devices: [
        { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
        { deviceId: 'peer-pc', name: 'Peer PC', platform: 'win32', online: true, remoteControlEnabled: true },
      ],
    }),
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online');
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => profileRequested && fs.existsSync(registryPath));
  const saved = fs.readFileSync(registryPath, 'utf8');
  assert.ok(saved.includes('peer-pc'), 'expected peer-pc to be persisted in Host WOL registry');
  assert.ok(saved.includes('A4:83:E7:12:34:56'), 'expected peer-pc MAC profile to be persisted');
  await host.stop();
});

test('Host applies the signed-in account remote control setting before connecting', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-control-account-'));
  const file = path.join(profile, 'device-link-settings.json');
  configureAppDataDir(profile);
  fs.writeFileSync(file, JSON.stringify({ remoteControlEnabled: true }));
  let host;
  const connections = [];
  t.after(async () => {
    await host?.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });

  const switchAccount = async id => {
    await host?.stop();
    configureHostOwner({ userDataDir: profile, ownerId: id });
    host = createHostDeviceLink({
      profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
      getWsUrl: () => 'ws://unused.invalid', canRegister: () => true,
      getToken: async () => { connections.push(id); return null; },
      getRemoteControlAccount: getRemoteControlAccountForSession,
      invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    });
    assert.equal(host.state().enabled, false);
  };

  await switchAccount('account-a');
  await waitFor(() => host.state().enabled);
  await host.setEnabled(false);
  await switchAccount('account-b');
  await waitFor(() => host.state().enabled && connections.includes('account-b'));
  await host.setEnabled(true);
  const before = connections.filter(id => id === 'account-a').length;
  await switchAccount('account-a');
  await waitFor(() => JSON.parse(fs.readFileSync(file, 'utf8')).remoteControlEnabled === false);
  assert.equal(host.state().enabled, false);
  assert.equal(connections.filter(id => id === 'account-a').length, before);
});

test('Host scopes trusted WOL proxy grants by ownerId so switching accounts denies same proxy deviceId', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-account-scope-'));
  configureAppDataDir(profile);
  const trustedByAccount = updateTrustedWolProxyMapForAccount(undefined, 'wol-owner-a', 'proxy-pc', true);
  fs.writeFileSync(
    path.join(profile, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, wolTrustedProxyDeviceIdsByAccount: trustedByAccount }, null, 2),
  );

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  let hostSocket = null;
  const invokeResults = new Map();
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'invoke-result' && frame.id) {
        invokeResults.set(frame.id, frame.payload);
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;

  const invokeProfileFromProxy = async (ownerId, reqId) => {
    configureHostOwner({ userDataDir: profile, ownerId });
    hostSocket = null;
    host = createHostDeviceLink({
      profileDir: profile,
      worktree: createHostWorktreeLifecycle(profile),
      version: 'test',
      sessionInTurn: () => false,
      getWsUrl: () => url,
      getToken: async () => 'synthetic-host',
      canRegister: () => true,
      listAccountDeviceViews: async () => ({
        devices: [
          { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
          { deviceId: 'proxy-pc', name: 'Proxy PC', platform: 'darwin', online: true, remoteControlEnabled: true },
        ],
      }),
      invoke: async () => ({ status: 404, body: {} }),
      subscribe: () => () => {},
      createRuntimeSession: async () => { throw new Error('unused'); },
      closeRuntimeSession: async () => {},
    });
    await host.setEnabled(true);
    await waitFor(() => host.state().status === 'online' && hostSocket !== null);
    hostSocket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: `open-${reqId}`,
      src: 'proxy-pc',
      dst: 'host',
      payload: { protocolVersion: PROTOCOL_VERSION, appVersion: 'test', platform: 'darwin' },
    }));
    hostSocket.send(JSON.stringify({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: reqId,
      src: 'proxy-pc',
      dst: 'host',
      payload: { channel: WOL_WAKE_CHANNEL, args: [{ op: 'profile' }] },
    }));
    await waitFor(() => invokeResults.has(reqId));
    const payload = invokeResults.get(reqId);
    await host.stop();
    host = undefined;
    return payload;
  };

  const ownerAResult = await invokeProfileFromProxy('wol-owner-a', 'req-owner-a');
  assert.equal(ownerAResult.ok, true, `expected Owner A profile request to succeed, got: ${JSON.stringify(ownerAResult)}`);
  assert.equal(ownerAResult.result?.version, 1);

  const ownerBResult = await invokeProfileFromProxy('wol-owner-b', 'req-owner-b');
  assert.equal(ownerBResult.ok, false, 'expected Owner B to deny proxy-pc by default');
  assert.match(String(ownerBResult.error?.message ?? ownerBResult.error?.code ?? ''), /WOL_PROFILE_FORBIDDEN/);
});

test('Host onPresenceChanged purges WOL profile on authenticated online-disabled presence and retains normal offline peer', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-presence-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-presence-owner' });
  let hostSocket = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && (frame.dst === 'peer-disabled' || frame.dst === 'peer-normal')) {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        const mac = frame.dst === 'peer-disabled' ? 'A4:83:E7:12:34:56' : 'A4:83:E7:12:34:57';
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke-result',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: {
            ok: true,
            result: {
              version: 1,
              interfaces: [
                { mac, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
              ],
              remotePowerEnabled: false,
            },
          },
        }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => ({
      devices: [
        { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
        { deviceId: 'peer-disabled', name: 'Peer Disabled', platform: 'win32', online: true, remoteControlEnabled: true },
        { deviceId: 'peer-normal', name: 'Peer Normal', platform: 'win32', online: true, remoteControlEnabled: true },
      ],
    }),
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => {
    if (!fs.existsSync(registryPath)) return false;
    const raw = fs.readFileSync(registryPath, 'utf8');
    return raw.includes('peer-disabled') && raw.includes('peer-normal');
  });

  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-disabled', online: true, remoteControlEnabled: false, platform: 'win32' },
  }));
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-disabled', online: false, platform: 'win32' },
  }));
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-normal', online: false, platform: 'win32' },
  }));

  await waitFor(() => {
    const raw = fs.readFileSync(registryPath, 'utf8');
    return !raw.includes('peer-disabled') && raw.includes('peer-normal');
  });
  const afterPresence = fs.readFileSync(registryPath, 'utf8');
  assert.ok(!afterPresence.includes('peer-disabled'), 'expected peer-disabled WOL profile to be purged immediately on online-disabled presence');
  assert.ok(afterPresence.includes('peer-normal'), 'expected peer-normal WOL profile to be retained on normal offline presence');
  await host.stop();
});

test('Host same-account presence announces a computer coming online once per offline-to-online change, ignores scoped, own and revoked devices, and closes with the owner', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-same-account-presence-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-same-account-presence-owner' });
  let hostSocket = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id, userId: 'synthetic-same-user', capabilities: [],
        } }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); }, closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  await host.revoke('peer-revoked');
  const presence = host.sameAccountPresence();
  assert.ok(presence, 'the current owner exposes same-account presence');
  const seen = [];
  const off = presence.onPeerOnline(id => seen.push(id));
  const send = payload => hostSocket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload }));
  const scoped = providerShareHostPeer('share-presence', 'peer-share');
  send({ deviceId: 'peer-a', online: true, platform: 'darwin', remoteControlEnabled: true });
  send({ deviceId: 'peer-a', online: true, platform: 'darwin', remoteControlEnabled: true, busy: true });
  send({ deviceId: scoped, online: true, platform: 'darwin', remoteControlEnabled: true });
  send({ deviceId: 'host', online: true, platform: 'linux', remoteControlEnabled: true });
  send({ deviceId: 'peer-revoked', online: true, platform: 'darwin', remoteControlEnabled: true });
  send({ deviceId: 'peer-z', online: true, platform: 'win32', remoteControlEnabled: false });
  await waitFor(() => seen.includes('peer-z'));
  assert.deepEqual(seen, ['peer-a', 'peer-z'], 'one announcement per change, only for same-account computers that are not revoked');
  assert.equal(presence.isOnline('peer-a'), true);
  assert.equal(presence.isOnline(scoped), false, 'a provider-share peer of another account never counts');
  assert.equal(presence.isOnline('host'), false, 'the Host itself never counts');
  send({ deviceId: 'peer-a', online: false, platform: 'darwin' });
  send({ deviceId: 'peer-y', online: true, platform: 'darwin', remoteControlEnabled: true });
  await waitFor(() => seen.includes('peer-y'));
  assert.equal(presence.isOnline('peer-a'), false, 'an offline computer is no longer reachable');
  send({ deviceId: 'peer-a', online: true, platform: 'darwin', remoteControlEnabled: true });
  await waitFor(() => seen.length === 4);
  assert.deepEqual(seen, ['peer-a', 'peer-z', 'peer-y', 'peer-a'], 'coming back online after going offline is announced again');
  off();
  send({ deviceId: 'peer-a', online: false, platform: 'darwin' });
  send({ deviceId: 'peer-a', online: true, platform: 'darwin', remoteControlEnabled: true });
  const after = [];
  presence.onPeerOnline(id => after.push(id));
  send({ deviceId: 'peer-x', online: true, platform: 'darwin', remoteControlEnabled: true });
  await waitFor(() => after.includes('peer-x'));
  assert.equal(seen.length, 4, 'an unsubscribed listener hears nothing more');
  configureHostOwner({ userDataDir: profile, ownerId: 'test-same-account-presence-other-owner' });
  assert.equal(host.sameAccountPresence(), null, 'another owner gets no presence from this link');
  assert.equal(presence.isOnline('peer-x'), false, 'and the old presence reads nothing');
  await host.stop();
  configureHostOwner({ userDataDir: profile, ownerId: 'test-same-account-presence-owner' });
  assert.equal(host.sameAccountPresence(), null, 'a stopped link exposes no presence even under its own owner again');
  assert.equal(presence.isOnline('peer-x'), false);
});

test('Host preserves cached WOL profiles when listAccountDeviceViews returns a partial directory', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-partial-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-partial-owner' });
  let hostSocket = null;
  let partialMode = false;
  let peerOtherSyncCount = 0;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && (frame.dst === 'peer-missing' || frame.dst === 'peer-other')) {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        if (frame.dst === 'peer-other') peerOtherSyncCount += 1;
        const mac = frame.dst === 'peer-missing' ? 'A4:83:E7:12:34:56' : 'A4:83:E7:12:34:58';
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke-result',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: {
            ok: true,
            result: {
              version: 1,
              interfaces: [
                { mac, broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
              ],
              remotePowerEnabled: false,
            },
          },
        }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => partialMode
      ? {
          partial: true,
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-other', name: 'Peer Other', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        }
      : {
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-missing', name: 'Peer Missing', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        },
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => fs.existsSync(registryPath) && fs.readFileSync(registryPath, 'utf8').includes('peer-missing'));

  partialMode = true;
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-other', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => peerOtherSyncCount >= 1 && fs.readFileSync(registryPath, 'utf8').includes('peer-other'));
  const saved = fs.readFileSync(registryPath, 'utf8');
  assert.ok(saved.includes('peer-missing'), 'expected partial directory to preserve cached peer-missing WOL profile');
  assert.ok(saved.includes('peer-other'), 'expected newly synced peer-other WOL profile to be persisted');
  await host.stop();
});

test('Host reads fresh authoritative empty directory while first-time WOL profile sync is hung and blocks late write-back', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-hung-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-hung-owner' });
  let hostSocket = null;
  let dirMode = 'existing';
  let dirReadCount = 0;
  let hungProfileFrame = null;
  let pongCount = 0;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'ping') {
        pongCount += 1;
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      } else if (frame.kind === 'link-open' && (frame.dst === 'peer-existing' || frame.dst === 'peer-hung')) {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        if (frame.dst === 'peer-hung') {
          hungProfileFrame = { id: frame.id, src: frame.dst, dst: id, socket };
          return;
        }
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke-result',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: {
            ok: true,
            result: {
              version: 1,
              interfaces: [
                { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
              ],
              remotePowerEnabled: false,
            },
          },
        }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => {
      dirReadCount += 1;
      if (dirMode === 'existing') {
        return {
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-existing', name: 'Peer Existing', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        };
      }
      if (dirMode === 'with-hung') {
        return {
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-existing', name: 'Peer Existing', platform: 'win32', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-hung', name: 'Peer Hung', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        };
      }
      return { devices: [] };
    },
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  await waitFor(() => fs.existsSync(registryPath) && fs.readFileSync(registryPath, 'utf8').includes('peer-existing'));

  dirMode = 'with-hung';
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-hung', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => hungProfileFrame !== null);
  const readsBeforeEmpty = dirReadCount;

  dirMode = 'empty';
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-trigger', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsBeforeEmpty && !fs.readFileSync(registryPath, 'utf8').includes('peer-existing'));

  hungProfileFrame.socket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'invoke-result',
    id: hungProfileFrame.id,
    src: hungProfileFrame.src,
    dst: hungProfileFrame.dst,
    payload: {
      ok: true,
      result: {
        version: 1,
        interfaces: [
          { mac: 'A4:83:E7:12:34:99', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ],
        remotePowerEnabled: false,
      },
    },
  }));
  const readsAfterRelease = dirReadCount;
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-flush', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsAfterRelease);
  const finalSaved = fs.readFileSync(registryPath, 'utf8');
  assert.ok(!finalSaved.includes('peer-existing'), 'expected peer-existing to remain purged after authoritative empty directory');
  assert.ok(!finalSaved.includes('peer-hung'), 'expected late first-time profile reply for peer-hung to be discarded');
  assert.ok(pongCount >= 0);
  await host.stop();
});

test('Host discards late WOL profile reply started from a partial official directory after complete official directory removes the peer', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-wol-partial-removed-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'test-wol-partial-removed-owner' });
  let hostSocket = null;
  let dirMode = 'partial-with-peer';
  let dirReadCount = 0;
  let pendingProfileFrame = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let host;
  t.after(async () => {
    await host?.stop().catch(() => {});
    wss.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  wss.on('connection', (socket, req) => {
    const id = req.headers.authorization?.replace('Bearer synthetic-', '');
    hostSocket = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: id,
            userId: 'synthetic-same-user',
            capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          },
        }));
      } else if (frame.kind === 'link-open' && frame.dst === 'peer-partial-removed') {
        socket.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id: frame.id,
          src: frame.dst,
          dst: id,
          payload: { accepted: true, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' },
        }));
      } else if (frame.kind === 'invoke' && frame.payload?.channel === WOL_WAKE_CHANNEL && frame.payload?.args?.[0]?.op === 'profile') {
        if (frame.dst === 'peer-partial-removed' && !pendingProfileFrame) {
          pendingProfileFrame = { socket, id: frame.id, src: frame.dst, dst: id };
        }
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${wss.address().port}`;
  host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    listAccountDeviceViews: async () => {
      dirReadCount += 1;
      if (dirMode === 'partial-with-peer') {
        return {
          partial: true,
          devices: [
            { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
            { deviceId: 'peer-partial-removed', name: 'Peer Partial', platform: 'win32', online: true, remoteControlEnabled: true },
          ],
        };
      }
      return {
        devices: [
          { deviceId: 'host', name: 'Host', platform: 'linux', online: true, remoteControlEnabled: true },
        ],
      };
    },
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
  });
  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online' && hostSocket !== null);
  await waitFor(() => pendingProfileFrame !== null);

  const readsBeforeRemoval = dirReadCount;
  dirMode = 'official-removed';
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-trigger', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsBeforeRemoval);

  pendingProfileFrame.socket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'invoke-result',
    id: pendingProfileFrame.id,
    src: pendingProfileFrame.src,
    dst: pendingProfileFrame.dst,
    payload: {
      ok: true,
      result: {
        version: 1,
        interfaces: [
          { mac: 'A4:83:E7:55:66:77', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
        ],
        remotePowerEnabled: false,
      },
    },
  }));
  const readsAfterReply = dirReadCount;
  hostSocket.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'presence-changed',
    payload: { deviceId: 'peer-flush', online: true, remoteControlEnabled: true, platform: 'win32' },
  }));
  await waitFor(() => dirReadCount > readsAfterReply);

  const registryPath = path.join(profile, 'device-link-wol-registry.json');
  const saved = fs.existsSync(registryPath) ? fs.readFileSync(registryPath, 'utf8') : '';
  assert.ok(
    !saved.includes('peer-partial-removed'),
    'expected late profile reply from partial official directory to be discarded after complete official directory removal',
  );
  await host.stop();
});

async function oldDeviceFixture(t, owner) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-old-device-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  const hub = createEventHub();
  const sockets = [];
  const hosts = [];
  class Wire extends EventEmitter {
    sent = [];
    bufferedAmount = 0;
    send(data) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      if (frame.kind === 'hello') queueMicrotask(() => this.push({ kind: 'hello-ack',
        payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'host', userId: owner } }));
    }
    push(frame) { this.emit('message', JSON.stringify({ v: PROTOCOL_VERSION, ...frame })); }
    close(code = 1000) { this.emit('close', code); }
  }
  t.after(async () => {
    for (const host of hosts) await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const wire = () => sockets.at(-1);
  const frames = (from, kind, dst) => wire().sent.slice(from).filter(frame => frame.kind === kind && (!dst || frame.dst === dst));
  return {
    hub, sockets, wire, frames,
    async start(extra = {}) {
      const host = createHostDeviceLink({
        profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
        getWsUrl: () => 'ws://127.0.0.1:9', getToken: async () => 'synthetic-host', canRegister: () => true,
        invoke: async () => ({ status: 200, body: {} }), subscribe: hub.subscribe,
        createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {}, disableShareAvailability: async () => {},
        createWebSocket: () => {
          const socket = new Wire();
          sockets.push(socket);
          setImmediate(() => socket.emit('open'));
          return socket;
        },
        ...extra,
      });
      hosts.push(host);
      const count = sockets.length;
      await host.setEnabled(true);
      await waitFor(() => sockets.length > count && host.state().status === 'online');
      return host;
    },
    async link(src, id) {
      const from = wire().sent.length;
      wire().push({ kind: 'link-open', src, id, payload: { controllerName: src, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' } });
      await waitFor(() => frames(from, 'link-accept', src).length === 1);
    },
    invoke(src, id, channel, args) {
      wire().push({ kind: 'invoke', src, id, payload: { channel, args } });
      return waitFor(() => frames(0, 'invoke-result').some(frame => frame.id === id))
        .then(() => frames(0, 'invoke-result').find(frame => frame.id === id).payload);
    },
    write(src, id) { return this.invoke(src, id, 'fs:mkdir-p', [{ path: path.join(profile, id) }]); },
    written: id => fs.existsSync(path.join(profile, id)),
    async settle() { for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve)); },
  };
}

test('an old phone is re-authorized on every reconnect, and after A→B→A the old generation gets no write, push or control', async t => {
  const f = await oldDeviceFixture(t, 'account-a');
  const first = await f.start();
  await f.link('phone', 'phone-open');
  assert.equal((await f.write('phone', 'before-drop')).ok, true);
  assert.equal((await f.invoke('phone', 'phone-topics', 'device-link:subscribe', [{ topics: ['sessions'] }])).ok, true);
  f.hub.publish({ type: 'project_aliases_changed', catalogChanged: true });
  await f.settle();
  assert.ok(f.frames(0, 'push', 'phone').length > 0);

  f.wire().close(1006);
  await first.revoke('phone');
  await waitFor(() => f.sockets.length === 2 && first.state().status === 'online');
  const reconnected = f.wire().sent.length;
  f.wire().push({ kind: 'link-open', src: 'phone', id: 'phone-reopen',
    payload: { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' } });
  assert.equal((await f.write('phone', 'after-drop')).error.code, 'ACCESS_REVOKED');
  await f.link('tablet', 'tablet-open');
  assert.deepEqual(f.frames(reconnected, 'link-accept', 'phone'), []);
  assert.equal(f.written('after-drop'), false);

  await first.stop();
  const restarted = await f.start();
  assert.equal((await f.write('phone', 'after-restart')).error.code, 'ACCESS_REVOKED');
  assert.equal(f.written('after-restart'), false);
  assert.equal((await f.write('tablet', 'tablet-write')).ok, true);
  assert.equal((await f.invoke('tablet', 'tablet-topics', 'device-link:subscribe', [{ topics: ['sessions'] }])).ok, true);
  const live = f.wire().sent.length;
  f.hub.publish({ type: 'project_aliases_changed', catalogChanged: true });
  await f.settle();
  assert.ok(f.frames(live, 'push', 'tablet').length > 0);

  commitVolatileAppSession('cloud', 'account-b');
  commitVolatileAppSession('cloud', 'account-a');
  const switched = f.wire().sent.length;
  f.hub.publish({ type: 'project_aliases_changed', catalogChanged: true });
  f.wire().push({ kind: 'link-open', src: 'tablet', id: 'tablet-stale-open',
    payload: { controllerName: 'tablet', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' } });
  assert.equal((await f.write('tablet', 'old-generation')).error.code, 'REMOTE_DISABLED');
  await f.settle();
  assert.deepEqual(f.frames(switched, 'push'), []);
  assert.deepEqual(f.frames(switched, 'link-accept'), []);
  assert.equal(f.written('old-generation'), false);

  await restarted.stop();
  await f.start();
  await f.link('tablet', 'tablet-current');
  assert.equal((await f.write('tablet', 'current-generation')).ok, true);
  assert.equal(f.written('current-generation'), true);
});

test('a profile hold refuses new controller writes while a write committed before the hold still gets its reply', async t => {
  const f = await oldDeviceFixture(t, 'account-hold');
  let held = null;
  await f.start({ profileHold: () => held });
  await f.link('phone', 'phone-open');
  const mkdir = fs.promises.mkdir;
  t.mock.method(fs.promises, 'mkdir', async (...args) => {
    const result = await mkdir.apply(fs.promises, args);
    if (String(args[0]).endsWith('committed')) held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held after the commit';
    return result;
  });
  assert.equal((await f.write('phone', 'committed')).ok, true);
  assert.equal(f.written('committed'), true);
  assert.ok(held);
  assert.match((await f.write('phone', 'while-held')).error.message, /HOST_PROFILE_IN_USE_BY_DESKTOP/);
  assert.equal(f.written('while-held'), false);
  held = null;
  assert.equal((await f.write('phone', 'after-release')).ok, true);
});

test('standalone Host forwards goal status and credential switch pushes only to subscribed controllers under the active owner stamp', async t => {
  const f = await oldDeviceFixture(t, 'account-push-forward');
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, recentWorkdirs, projectAliases]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec(`
    INSERT INTO sessions(id, source, title, working_dir, agent_kind, status, created_at, updated_at)
    VALUES
      ('s1', 'desktop', 'Goal Push Session', '/repo', 'cc', 'active', 1000, 1000),
      ('s2', 'desktop', 'Other Session', '/repo', 'cc', 'active', 1000, 1000);
  `);
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, 'account-push-forward');
  t.after(() => {
    clearCurrentDbClient(db);
    sqlite.close();
  });
  let held = null;
  await f.start({ businessWriteHold: () => held });
  await f.link('phone', 'phone-open');
  await f.link('tablet', 'tablet-open');
  assert.equal((await f.invoke('phone', 'phone-sub', 'device-link:subscribe', [{ topics: ['session:s1'] }])).ok, true);
  assert.equal((await f.invoke('tablet', 'tablet-sub', 'device-link:subscribe', [{ topics: ['sessions', 'session:s2'] }])).ok, true);

  const ownerStamp = getActiveDataOwnerPushStamp();
  const staleGeneration = { ...ownerStamp, ownerGeneration: ownerStamp.ownerGeneration + 1 };
  const wrongOwner = { dataOwnerId: 'other-account', ownerGeneration: ownerStamp.ownerGeneration };

  const goalRunning = {
    sessionId: 's1',
    goal: { status: 'running', goal: 'Verify push forwarding', currentRound: 2, maxRounds: 5, updatedAt: '2026-12-23T00:00:00.000Z' },
  };
  const goalCleared = { sessionId: 's1', goal: null };
  const switchApplied = { sessionId: 's1', model: 'claude-sonnet-4-6', providerId: 'prov-b' };
  const switchFailed = { sessionId: 's1', reason: 'apply-failed', previousSettingsRetained: true };

  const from = f.wire().sent.length;
  for (const [channel, payload] of [
    [MAKER_PUSH.GOAL_STATUS_CHANGED, goalRunning],
    [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, switchApplied],
    [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED, switchFailed],
  ]) {
    f.hub.publish({ type: 'plugin_push', channel, payload, ownerStamp: staleGeneration });
    f.hub.publish({ type: 'plugin_push', channel, payload, ownerStamp: wrongOwner });
    f.hub.publish({ type: 'plugin_push', channel, payload });
  }
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held';
  f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.GOAL_STATUS_CHANGED, payload: goalRunning, ownerStamp });
  f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, payload: switchApplied, ownerStamp });
  f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED, payload: switchFailed, ownerStamp });
  held = null;
  await f.settle();
  assert.deepEqual(f.frames(from, 'push'), []);

  const reviewChannel = 'git-context:pr-refs-changed';
  const reviewFrom = f.wire().sent.length;
  f.hub.publish({ type: 'plugin_push', channel: reviewChannel, payload: { sessionId: 's1', pluginTaskPrOnly: true }, ownerStamp });
  f.hub.publish({ type: 'plugin_push', channel: reviewChannel, payload: { sessionId: 's1' }, ownerStamp });
  await waitFor(() => f.frames(reviewFrom, 'push', 'tablet').some(frame => frame.payload.channel === reviewChannel));
  await f.settle();
  assert.deepEqual(f.frames(reviewFrom, 'push', 'tablet').map(frame => frame.payload.payload), [{ sessionId: 's1' }]);

  const validFrom = f.wire().sent.length;
  let streamOwner = ownerStamp;
  const server = createHostServer({
    instanceId: 'push-forward-host', token: 'synthetic-stream', events: f.hub,
    requiresNativeOwnerEvent, readSessionOwnerStamp: () => streamOwner,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const openWebStream = async (ownerAtSubscribe) => {
    const previous = streamOwner;
    streamOwner = ownerAtSubscribe;
    const abort = new AbortController();
    const received = [];
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${server.address().port}/events`, {
        headers: { authorization: 'Bearer synthetic-stream' },
        signal: abort.signal,
      });
    } finally {
      streamOwner = previous;
    }
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const loop = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (const chunk of buffer.split('\n\n').slice(0, -1)) {
            const dataLine = chunk.split('\n').find(line => line.startsWith('data: '));
            if (dataLine) received.push(JSON.parse(dataLine.slice(6)));
          }
          buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
        }
      } catch {}
    })();
    t.after(async () => {
      abort.abort();
      await loop;
    });
    return received;
  };
  const webMatched = await openWebStream(ownerStamp);
  const webWrongOwner = await openWebStream(wrongOwner);
  const webStaleGen = await openWebStream(staleGeneration);

  const hiddenByEvent = [
    f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, payload: switchApplied, ownerStamp: wrongOwner }),
    f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED, payload: switchFailed, ownerStamp: staleGeneration }),
    f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, payload: switchApplied }),
  ];
  const goalRunningEvent = f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.GOAL_STATUS_CHANGED, payload: goalRunning, ownerStamp });
  const goalClearedEvent = f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.GOAL_STATUS_CHANGED, payload: goalCleared, ownerStamp });
  const appliedEvent = f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, payload: switchApplied, ownerStamp });
  const failedEvent = f.hub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED, payload: switchFailed, ownerStamp });
  const scopedProjection = f.hub.publish({ type: 'input_projection', sessionId: 's1', projection: { ok: true }, ownerStamp });
  const fence = f.hub.publish({ type: 'done', sessionId: 's1' });
  await waitFor(() => f.frames(validFrom, 'push', 'phone').length === 4);
  await waitFor(() =>
    webMatched.some(e => e.type === 'done' && e.seq === fence.seq)
    && webWrongOwner.some(e => e.type === 'done' && e.seq === fence.seq)
    && webStaleGen.some(e => e.type === 'done' && e.seq === fence.seq));
  await f.settle();

  const phonePushes = f.frames(validFrom, 'push', 'phone').map(frame => [frame.payload.channel, frame.payload.payload]);
  assert.deepEqual(phonePushes, [
    [MAKER_PUSH.GOAL_STATUS_CHANGED, goalRunning],
    [MAKER_PUSH.GOAL_STATUS_CHANGED, goalCleared],
    [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, switchApplied],
    [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED, switchFailed],
  ]);
  assert.deepEqual(f.frames(validFrom, 'push', 'tablet'), []);
  const matchedPushes = webMatched.filter(e => e.type === 'plugin_push');
  assert.deepEqual(
    matchedPushes.map(e => [e.channel, e.payload]),
    [
      [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, switchApplied],
      [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED, switchFailed],
    ],
  );
  for (const event of matchedPushes) {
    assert.equal(Object.hasOwn(event, 'ownerStamp'), false);
  }
  const hiddenSeqsOnMatched = new Set(webMatched.filter(e => e.type === 'host_event_hidden').map(e => e.seq));
  for (const event of [...hiddenByEvent, goalRunningEvent, goalClearedEvent]) {
    assert.equal(hiddenSeqsOnMatched.has(event.seq), true);
  }
  const matchedProjection = webMatched.find(e => e.type === 'input_projection' && e.seq === scopedProjection.seq);
  assert.ok(matchedProjection);
  assert.equal(Object.hasOwn(matchedProjection, 'ownerStamp'), false);
  for (const staleStream of [webWrongOwner, webStaleGen]) {
    assert.deepEqual(staleStream.filter(e => e.type === 'plugin_push'), []);
    const hiddenSeqs = new Set(staleStream.filter(e => e.type === 'host_event_hidden').map(e => e.seq));
    for (const event of [...hiddenByEvent, goalRunningEvent, goalClearedEvent, appliedEvent, failedEvent, scopedProjection]) {
      assert.equal(hiddenSeqs.has(event.seq), true);
    }
  }
});
