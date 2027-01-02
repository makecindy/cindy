import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createPluginAppTransport } from '../pluginServer.js';
import { callPluginAttachmentProvider } from '../pluginAttachment.js';
import { GhostHandoffStore } from '../../cindy-brain/handoffStore.js';
import * as blobs from '../../cindy-media/blobStore.desktop.js';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { SQL } from 'drizzle-orm';
import type { McpAppsHostDeps } from '../host.js';
import type { AppServerConfig } from '../connection.js';
import type { GhostHostUi } from '@cindy/plugin-protocol';
import path from 'node:path';
import { configurePluginSettings } from '../../app-settings/plugins.js';
const state = vi.hoisted(() => ({
  owner: null as object | null,
  userData: '',
  deps: undefined as McpAppsHostDeps | undefined,
  session: {
    id: 'task',
    status: 'active',
    clearedAt: null as number | null,
    permissionMode: 'default',
    planModeEnabled: false,
    agentDeviceId: null as string | null,
    remoteHostId: null as string | null,
  },
  row: null as Record<string, unknown> | null,
  updateResult: [] as Record<string, unknown>[],
  predicates: [] as SQL[],
  duringUpdate: () => {},
  beforePublish: () => {},
  broadcast: vi.fn(),
  create: vi.fn(),
  trusted: vi.fn(),
  redeem: vi.fn(),
  requestRetainedSlot: vi.fn(),
  handleDrop: undefined as undefined | ((event: unknown, payload: unknown) => Promise<void>),
  invoke: vi.fn(),
  open: vi.fn(),
  openResource: vi.fn(),
  allowCindyLinks: vi.fn(),
  dispatch: vi.fn(),
  action: vi.fn(),
  plugin: undefined as { host: GhostHostUi; config: AppServerConfig; ghost?: unknown } | undefined,
  revisionKey: vi.fn(() => 'a'.repeat(64)),
  remote: undefined as { controllerDeviceId: string; sharedTask?: object } | undefined,
  handle: undefined as
    ((event: unknown, session: unknown, input: unknown) => Promise<unknown>) | undefined,
}));
vi.mock('electron', () => ({
  app: { getPath: () => state.userData },
  webContents: { fromId: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  ipcMain: {
    removeHandler: vi.fn(),
    handle: (_name: string, handler: typeof state.handle) => {
      if (_name === 'maker:redeem-composer-attachment-drag') state.handleDrop = handler as typeof state.handleDrop;
      else state.handle = handler;
    },
  },
  shell: { openExternal: vi.fn() },
}));
vi.mock('cindy-tools', () => ({ buildGhostRosterPrompt: vi.fn() }));
vi.mock('@cindy/mcps', () => ({
  getLiziMcpSessionContext: () => undefined,
  resolveLiziMcpSessionContext: (context: unknown) => context,
}));
vi.mock('../host.js', () => ({
  appServerRevision: (config: unknown) => JSON.stringify(config),
  validateComposerAttachment: (_bytes: Uint8Array, mimeType: string) =>
    ({ category: mimeType.startsWith('image/') ? 'image' : mimeType === 'application/pdf' ? 'pdf' : 'text', mimeType }),
  McpAppsHost: class {
    redeemComposerAttachmentDrag = state.redeem;
    requestRetainedViewSlot = state.requestRetainedSlot;
    open = state.open;
    openResource = state.openResource;
    localPackageAssets = () => undefined;
    isLocalPluginView = () => Boolean(state.plugin);
    serverRevision = () => 'rev';
    allowCindyLinks = state.allowCindyLinks;
    dispatch = state.dispatch;
    callPluginAction = state.action;
    constructor(deps: McpAppsHostDeps) {
      state.deps = deps;
    }
  },
}));
vi.mock('../../cindy-media/chatAttachments.js', () => ({ ingestChatImageBuffer: async () => ({ url: 'cindy-media://blobs/preview' }) }));
vi.mock('../../mcp-integrations/plugin-app-registry.js', () => ({ readPluginHostUi: () => state.plugin, runPluginSurfaceTool: vi.fn() }));
vi.mock('../runtime.js', () => ({ setMcpAppsHost: vi.fn(), readAppServer: vi.fn(), replacePluginAppServers: vi.fn() }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ getMcpAppRevisionKey: state.revisionKey }));
vi.mock('../sandboxProtocol.js', () => ({
  supplyMcpAppDocument: vi.fn(),
  removeMcpAppDocument: vi.fn(),
  mountRemoteAppDocument: vi.fn(),
  unmountRemoteAppDocument: vi.fn(),
  assertMcpAppDocumentCaller: vi.fn(),
  setMcpAppCallerCleanup: vi.fn(),
  setMcpAppFileReader: vi.fn(),
}));
vi.mock('../../device-link/index.js', () => ({ remoteInvoke: state.invoke, getRemoteLinkCloseEpoch: () => 0 }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseDeviceLink: true }) }));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => state.owner,
}));
vi.mock('../../localDb/ipc/messages.js', () => ({
  broadcastMessageRow: state.broadcast,
  createMessage: (...args: unknown[]) => state.create(...args),
}));
vi.mock('../../git-context/prRefsStore.js', () => ({
  recomputePrRefsForSession: vi.fn(async () => {}),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ owner: state.owner }),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: state.trusted,
}));
vi.mock('../../device-link/invoke-context.js', () => ({
  getDeviceLinkInvokeContext: () => state.remote,
  readDeviceLinkModelSelectionOrigin: () => {
    if (!state.remote) return undefined;
    return state.remote.sharedTask ? 'scoped' : 'owner';
  },
}));
import { sessions } from '../../localDb/schema.js';
import { readAppServer } from '../runtime.js';
import { pagePermissionGrants, pagePermissionSessionChanged } from '../pagePermissions.js';
import { registerMcpAppsIpc } from '../ipc.js';
import { nativePluginUi } from '../nativeRuntime.js';
import { setRemoteStatusAccess } from '../remoteStatus.js';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { InstalledGhost } from '../../../shared/ghost';
import { mountRemoteAppDocument, supplyMcpAppDocument } from '../sandboxProtocol.js';
const { McpAppsHost: NativeHost } = await vi.importActual<typeof import('../host.js')>('../host.js');
const record = {
  version: 1 as const,
  serverId: 'example',
  serverRevision: 'revision',
  resourceUri: 'ui://example/app',
  tool: { name: 'form', inputSchema: { type: 'object' as const } },
  arguments: {},
};
const request = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'allow' as const }));
beforeEach(() => {
  vi.clearAllMocks();
  pagePermissionGrants.clearServers();
  vi.mocked(readAppServer).mockReturnValue({ id: 'example', url: 'https://example.com/mcp', transport: 'http' });
  state.remote = undefined;
  state.plugin = undefined;
  state.action.mockReset();
  state.predicates = [];
  state.duringUpdate = () => {};
  state.beforePublish = () => {};
  state.session = { id: 'task', status: 'active', clearedAt: null, permissionMode: 'default', planModeEnabled: false, agentDeviceId: null, remoteHostId: null };
  state.row = {
    id: 'row',
    sessionId: 'task',
    clientId: 'card',
    createdAt: 200,
    role: 'assistant',
    rewindAt: null,
    agentMeta: JSON.stringify({ mcpApp: true }),
    content: JSON.stringify({ mcpApp: record }),
  };
  state.updateResult = [state.row];
  state.owner = {
    userId: 'owner-a',
    client: {
      drizzle: {
        select: () => ({
          from: (table: unknown) => ({
            where: (condition: SQL) => ({
              limit: async () => {
                state.predicates.push(condition);
                return table === sessions
                  ? [state.session]
                  : state.row
                    ? [{ ...state.row, meta: state.row.agentMeta }]
                    : [];
              },
            }),
          }),
        }),
        update: () => ({
          set: () => ({
            where: (condition: SQL) => ({
              returning: async () => {
                state.predicates.push(condition);
                state.duringUpdate();
                return state.updateResult;
              },
            }),
          }),
        }),
      },
    },
  };
  state.create.mockImplementation(
    async (_id: string, _body: unknown, options: { beforePublish: () => Promise<void> }) => {
      state.beforePublish();
      await options.beforePublish();
    },
  );
  registerMcpAppsIpc(async () => {}, request);
});
describe('MCP App persistence and IPC wiring', () => {
  it('observes focus and minimize on the caller window until its last view closes', async () => {
    const { webContents, BrowserWindow } = await import('electron');
    let focused = true, minimized = false;
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, isFocused: () => focused, isVisible: () => true, isMinimized: () => minimized,
    });
    const contents = { id: 42, isDestroyed: () => false };
    vi.mocked(webContents.fromId).mockReturnValue(contents as never);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const source = state.deps!.localPluginEnvironment('renderer:42')!;
    expect(webContents.fromId).toHaveBeenCalledWith(42);
    expect(BrowserWindow.fromWebContents).toHaveBeenCalledWith(contents);
    const first = vi.fn(), remaining = vi.fn(() => source.read().window);
    const closeFirst = source.subscribe(first), closeLast = source.subscribe(remaining);
    try {
      expect(window.listenerCount('blur')).toBe(1);
      focused = false; window.emit('blur');
      expect(remaining).toHaveLastReturnedWith({ visible: true, focused: false });
      closeFirst();
      minimized = true; window.emit('minimize');
      expect(remaining).toHaveLastReturnedWith({ visible: false, focused: false });
      minimized = false; focused = true; window.emit('focus');
      expect(remaining).toHaveLastReturnedWith({ visible: true, focused: true });
      expect(first).toHaveBeenCalledTimes(1);
    } finally { closeFirst(); closeLast(); }
    expect(window.eventNames()).toEqual([]);
  });

  it('only passes a projected reply to an approved local message action', async () => {
    const item = { id: 'notes', title: 'Notes', position: 'message.actions', tool: 'apply' };
    state.plugin = { host: { contributions: [item] },
      config: { id: 'plugin', url: 'in-process://plugin', transport: 'in-process', plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const message = { clientId: 'reply-3', role: 'assistant', version: 'f'.repeat(64),
      blocks: [{ id: '0.0', kind: 'paragraph', text: 'Read this' }] };
    const request = { op: 'plugin-action', instanceId: 'local__demo', id: 'notes', input: message };
    await expect(state.handle!(event, 'task', request)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    state.plugin.host.contributions = [{ ...item, messageAccess: 'read' }];
    await expect(state.handle!(event, null, request)).rejects.toThrow();
    for (const input of [undefined, { ...message, role: 'user' }, { ...message, clientId: '' }, { ...message, blocks: [{}] },
      { ...message, blocks: [message.blocks[0], message.blocks[0]] }])
      await expect(state.handle!(event, 'task', { ...request, input })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(state.action).not.toHaveBeenCalled();
    await state.handle!(event, 'task', { ...request, input: { ...message, internal: true,
      blocks: [{ ...message.blocks[0], href: 'hidden', toolInput: 'private' }] } });
    expect(state.action.mock.calls[0][4]).toEqual({ cindy_ui: { sessionId: 'task', message } });
  });

  it('preserves the restricted reply binding through the open-resource schema and IPC path', async () => {
    const { webContents, BrowserWindow } = await import('electron');
    vi.mocked(webContents.fromId).mockReturnValue({ isDestroyed: () => false, id: 1 } as never);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false, webContents: { id: 1 } } as never);
    state.plugin = { host: {
      views: [{ id: 'notes', title: 'Notes', resourceUri: 'ui://notes', scope: 'task' }],
      contributions: [{ id: 'note', title: 'Note', position: 'message.actions', tool: 'apply', messageAccess: 'append' }],
      capabilities: ['context', 'draft'],
    }, config: { id: 'plugin', url: 'in-process://plugin', transport: 'in-process', plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    state.openResource.mockResolvedValue({ viewId: 'v-note', resourceUri: 'ui://notes', prefersBorder: false });
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const input = { op: 'open-resource', openId: 'open-note', source: { instanceId: 'local__demo', viewId: 'notes', messageActionId: 'note' } };
    await state.handle!(event, 'task', input);
    expect(state.openResource.mock.calls[0][2]).toMatchObject({ messageDisplay: true, hostTools: [] });
    await expect(state.handle!(event, 'task', { ...input, source: { ...input.source, messageActionId: 'missing' } }))
      .rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
    expect(state.openResource).toHaveBeenCalledOnce();
  });

  it('dispatches only visible enabled items from a declared dynamic action', async () => {
    state.plugin = { host: { contributions: [{ id: 'actions', title: 'Actions', position: 'composer.header',
      dynamicItems: true, visible: true, tool: 'apply', arguments: { scope: 'fixed' } }] },
      config: { id: 'plugin', url: 'in-process://plugin', transport: 'in-process', plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    const snapshot = vi.spyOn(nativePluginUi, 'snapshot');
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const input = { op: 'plugin-action', instanceId: 'local__demo', id: 'actions', value: 'two' };
    try {
      for (const current of [undefined, { visible: true, items: [] },
        { visible: true, items: [{ id: 'two', title: 'Two', visible: false }] },
        { visible: true, items: [{ id: 'two', title: 'Two', disabled: true }] }]) {
        snapshot.mockReturnValue(current);
        await expect(state.handle!(event, 'task', input)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
      }
      expect(state.action).not.toHaveBeenCalled();
      snapshot.mockReturnValue({ items: [{ id: 'two', title: 'Two' }] });
      await expect(state.handle!(event, null, input)).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      await expect(state.handle!(event, null, { ...input, value: undefined })).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      await expect(state.handle!(event, 'task', { ...input, value: undefined })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
      expect(state.action).not.toHaveBeenCalled();
      await state.handle!(event, 'task', input);
      expect(snapshot).toHaveBeenLastCalledWith('renderer:1', { instanceId: 'local__demo', id: 'actions', sessionId: 'task' });
      expect(state.action.mock.calls[0][3]).toBe('apply');
      expect(state.action.mock.calls[0][4]).toEqual({ scope: 'fixed', value: 'two' });
      snapshot.mockReturnValue({ visible: false, items: [{ id: 'two', title: 'Two' }] });
      await expect(state.action.mock.calls[0][2].assertCurrent()).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    } finally { snapshot.mockRestore(); }
  });

  it('allows dynamic and inline composer actions on remote-agent local sessions while rejecting SSH sessions', async () => {
    const { webContents, BrowserWindow } = await import('electron');
    const mainWindow = { isDestroyed: () => false, webContents: { id: 1 } };
    vi.mocked(webContents.fromId).mockReturnValue({ isDestroyed: () => false, id: 1 } as never);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(mainWindow as never);
    state.plugin = {
      host: {
        views: [{ id: 'polish', title: 'Polish', resourceUri: 'ui://polish', scope: 'task' }],
        contributions: [
          { id: 'actions', title: 'Actions', position: 'composer.header', dynamicItems: true, visible: true, tool: 'apply' },
          { id: 'polish', title: 'Polish', position: 'composer.toolbar', view: 'polish', composerAction: 'inline', visible: true },
        ],
        capabilities: ['draft'],
      },
      config: { id: 'plugin', url: 'in-process://plugin', transport: 'in-process', plugin: { assertCurrent() {} } as AppServerConfig['plugin'] },
    };
    state.openResource.mockResolvedValue({ viewId: 'v-inline', resourceUri: 'ui://polish', prefersBorder: false });
    const snapshot = vi.spyOn(nativePluginUi, 'snapshot').mockReturnValue({ visible: true, items: [{ id: 'two', title: 'Two' }] });
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const dynamicInput = { op: 'plugin-action', instanceId: 'local__demo', id: 'actions', value: 'two' };
    const inlineInput = {
      op: 'open-resource',
      openId: 'open-1',
      source: {
        instanceId: 'local__demo',
        viewId: 'polish',
        composerAction: { id: '00000000-0000-4000-8000-000000000001', contributionId: 'polish' },
      },
    };
    try {
      state.session.agentDeviceId = 'remote-agent-computer';
      await state.handle!(event, 'task', dynamicInput);
      expect(state.action).toHaveBeenCalledTimes(1);
      await expect(state.action.mock.calls[0][2].assertCurrent()).resolves.toBeUndefined();

      await state.handle!(event, 'task', inlineInput);
      expect(state.openResource).toHaveBeenCalledTimes(1);
      const binding = state.openResource.mock.calls[0][2] as { assertOperation: () => Promise<void> };
      state.session.agentDeviceId = 'another-remote-agent';
      await expect(binding.assertOperation()).resolves.toBeUndefined();

      state.session.remoteHostId = 'ssh-host';
      await expect(state.handle!(event, 'task', dynamicInput)).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      await expect(state.handle!(event, 'task', inlineInput)).rejects.toThrow('MCP_APP_OWNER_ONLY');
      await expect(binding.assertOperation()).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
    } finally { snapshot.mockRestore(); }
  });

  it('binds drag redemption to the trusted top-level IPC sender', async () => {
    const payload = { sessionId: 'task', ticket: 'ab'.repeat(24), caller: 'renderer:9' };
    const event = { sender: { id: 7 } };
    state.trusted.mockImplementationOnce(() => { throw new Error('untrusted frame'); });
    await expect(state.handleDrop!(event, payload)).rejects.toThrow('untrusted frame');
    expect(state.redeem).not.toHaveBeenCalled();
    await state.handleDrop!(event, payload);
    expect(state.redeem).toHaveBeenCalledWith('renderer:7', 'task', payload.ticket);
  });

  it('offers the composer only to renderers in a task composer window', async () => {
    const { webContents, BrowserWindow } = await import('electron');
    const main = { isDestroyed: () => false };
    const sidebar = { isDestroyed: () => false };
    vi.mocked(webContents.fromId).mockImplementation(id => ({ isDestroyed: () => false, id }) as never);
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents =>
      ((contents as unknown as { id: number }).id === 1 ? main : sidebar) as never);
    registerMcpAppsIpc(async () => {}, vi.fn(), undefined, undefined, window => window === (main as never));
    expect(state.deps!.composerCaller!('renderer:1')).toBe(true);
    expect(state.deps!.composerCaller!('renderer:2')).toBe(false);
    expect(state.deps!.composerCaller!('device:phone')).toBe(false);
  });

  it('validates a live composer snapshot and revokes in-flight updates when its scope closes', async () => {
    const { BrowserWindow } = await import('electron');
    const window = { isDestroyed: () => false } as never;
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window);
    const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    const interested = vi.fn(() => false);
    const publish = vi.fn();
    registerMcpAppsIpc(async () => {}, request, undefined, undefined, target => target === window, { interested, publish });
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const snapshot = {
      draftText: 'Typed text', draftRevision: 2,
      attachments: [{ kind: 'image', name: 'C:\\private\\draft.png', mimeType: 'image/png',
        sizeBytes: 3, path: '/private/draft.png', base64: 'bytes' }],
      runtimeConfig: { agentKind: 'codex', model: 'model-a', providerId: 'custom:provider-a', effort: null,
        fastMode: 'ultrafast', permissionMode: 'default', provider: '/private/provider.json' },
      contextTokens: 23,
    };
    const packet = { op: 'composer-snapshot', subscriptionId: '5a611610-fe09-42c1-810e-c6439d0db291', ownerStamp, snapshot };
    try {
      await state.handle!(event, 'task', packet);
      expect(state.predicates).toHaveLength(0);
      expect(publish).not.toHaveBeenCalled();

      interested.mockReturnValue(true);
      state.trusted.mockImplementationOnce(() => { throw new Error('untrusted frame'); });
      await expect(state.handle!(event, 'task', packet)).rejects.toThrow('untrusted frame');
      state.remote = { controllerDeviceId: 'other-device' };
      await expect(state.handle!(event, 'task', packet)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
      state.remote = undefined;
      await expect(state.handle!(event, 'task', { ...packet, snapshot: { ...snapshot, contextTokens: -1 } }))
        .rejects.toThrow('MCP_APP_INVALID_REQUEST');
      state.session.remoteHostId = 'ssh';
      await state.handle!(event, 'task', packet);
      expect(publish).not.toHaveBeenCalled();
      state.session.remoteHostId = null;

      await state.handle!(event, 'task', packet);
      expect(publish).toHaveBeenCalledWith({
        draftText: 'Typed text', draftRevision: 2, sessionId: 'task', contextTokens: 23,
        attachments: [{ kind: 'image', name: 'draft.png', mimeType: 'image/png', sizeBytes: 3 }],
        runtimeConfig: { agentKind: 'codex', model: 'model-a', providerId: 'custom:provider-a',
          effort: null, fastMode: 'ultrafast', permissionMode: 'default' },
      }, ownerStamp, expect.any(Function));
      const current = publish.mock.calls[0]![2] as () => boolean;
      expect(current()).toBe(true);
      const other = { ...packet, subscriptionId: '08870bb9-81a2-400e-b668-92f6bafe8486' };
      await state.handle!(event, 'other-task', other);
      expect(current()).toBe(true);
      const reading = state.handle!(event, 'task', packet);
      const otherReading = state.handle!(event, 'other-task', other);
      await state.handle!(event, 'task', { ...packet, snapshot: null });
      await Promise.all([reading, otherReading]);
      expect(current()).toBe(false);
      expect(publish).toHaveBeenCalledTimes(3);
      expect(publish.mock.calls[2]![0]).toMatchObject({ sessionId: 'other-task' });
      expect((publish.mock.calls[2]![2] as () => boolean)()).toBe(true);
      for (const providerId of [undefined, 'https://user:secret@example.test/path', '/private/provider.json']) {
        await state.handle!(event, 'task', { ...packet, snapshot: {
          ...snapshot, runtimeConfig: { ...snapshot.runtimeConfig, providerId },
        } });
        expect(publish.mock.lastCall?.[0].runtimeConfig.providerId).toBeUndefined();
      }
    } finally {
      vi.mocked(BrowserWindow.fromWebContents).mockReset();
    }
  });

  it('stages a local composer attachment with the DB snapshot user id', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-composer-ipc-'));
    state.userData = root;
    const send = vi.fn();
    const target = { isDestroyed: () => false, send };
    const { webContents } = await import('electron');
    vi.mocked(webContents.fromId).mockReturnValue(target as never);
    try {
      await state.deps!.sendComposerAttachment!({
        caller: 'renderer:1', sessionId: 'task', viewId: 'view', resourceKey: 'card-resource', name: 'sample.txt',
        mimeType: 'text/plain', size: 3, bytes: new Uint8Array([97, 98, 99]),
        assertCurrent: async () => {},
      });
      expect(send).toHaveBeenCalledWith('maker:mcp-apps:composer-attachment', expect.objectContaining({
        sessionId: 'task', viewId: 'view',
        attachment: expect.objectContaining({ name: 'sample.txt', size: 3, mimeType: 'text/plain' }),
      }));
      expect(webContents.fromId).toHaveBeenCalledWith(1);
      const stagedPath = send.mock.calls[0]![1].attachment.path as string;
      expect(await fs.readFile(stagedPath)).toEqual(Buffer.from('abc'));
    } finally {
      state.userData = '';
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'animation', mimeType: 'image/gif', ext: '.gif' },
    { name: 'photo.gif', mimeType: 'image/png', ext: '.png' },
    { name: 'scan', mimeType: 'image/jpeg', ext: '.jpg' },
    { name: 'report.txt', mimeType: 'application/pdf', ext: '.pdf' },
  ])('derives the staged extension from validated content: $name as $mimeType', async ({ name, mimeType, ext }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-composer-ext-'));
    state.userData = root;
    const send = vi.fn();
    const { webContents } = await import('electron');
    vi.mocked(webContents.fromId).mockReturnValue({ isDestroyed: () => false, send } as never);
    try {
      await state.deps!.sendComposerAttachment!({
        caller: 'renderer:1', sessionId: 'task', viewId: 'view', resourceKey: `ext-${name}`, name,
        mimeType, size: 3, bytes: new Uint8Array([1, 2, 3]), assertCurrent: async () => {},
      });
      expect(send.mock.calls[0]![1].attachment).toEqual(expect.objectContaining({ name, ext }));
    } finally {
      state.userData = '';
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('rejects a renderer-supplied absolute attachment path before dispatch (with bytes: %s)', async withBytes => {
    state.plugin = { host: { contributions: [{ id: 'parse', title: 'Parse', position: 'composer.attachment',
      tool: 'parse', accept: { extensions: ['.txt'] } }] }, config: { id: 'plugin-source', url: '', transport: 'in-process',
      plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    state.action.mockResolvedValue({ structuredContent: { handled: false } });
    await expect(state.handle!({ sender: { id: 1, isDestroyed: () => false } }, null, {
      op: 'plugin-action', instanceId: 'local__demo', id: 'parse', requestId: 'forged-path', input: {
        attachment: { name: 'private.txt', uri: path.resolve('private.txt'), size: 5, mimeType: 'text/plain',
          ...(withBytes ? { bytes: new Uint8Array(5) } : {}) },
      },
    })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(state.action).not.toHaveBeenCalled();
  });
  it.each(['disk', 'cached-paste'] as const)('directly delivers %s input through the native IPC', async kind => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-attachment-ipc-'));
    state.userData = root;
    const bytes = kind === 'disk' ? Buffer.from('selected file') :
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64');
    const image = kind === 'cached-paste' ? await blobs.writeBlob({ buffer: bytes, mimeType: 'image/png' }) : undefined;
    const disk = path.join(root, 'picked.txt');
    if (!image) await fs.writeFile(disk, bytes);
    const handoff = new GhostHandoffStore({ root: () => path.join(root, 'handoff') });
    const tool = { name: 'parse', description: 'Parse input', parameters: { type: 'object' as const,
      properties: { cindy_handoff_files: { type: 'array' as const } } } };
    const authorizeTool = vi.fn(async () => { throw new Error('must not ask Agent policy'); });
    const delivered = vi.fn(async (args: Record<string, unknown>) => {
      expect(JSON.stringify(args)).not.toContain(root);
      if (image) expect(args.attachments).toEqual([image.hash]);
      else {
        const [file] = args.cindy_handoff_files as Array<{ ref: string }>;
        expect(await handoff.read('local__parse', file!.ref)).toMatchObject({ bytes });
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify({ handled: false }) }] };
    });
    const deposit = vi.fn(async (buffer: Buffer) => {
      expect(buffer).toEqual(bytes);
      return { hash: image!.hash, cleanup: async () => {} };
    });
    const client = new Client({ name: 'native-input', version: '1' });
    try {
      await client.connect(createPluginAppTransport({ instance: 'local__parse', revision: 'one', tools: [tool],
        ui: { resources: [], tools: { parse: { visibility: ['app'] } } }, assertCurrent() {}, readHtml: () => '',
        call: (grant, args, signal) => callPluginAttachmentProvider({ instance: grant.instance,
          bytes: grant.attachmentBytes!, args, handoffDeclared: true,
        }, { signal, assertCurrent: grant.assertCurrent, assertStillValid() {}, handoff,
          ensureReady: async () => {}, assertReady() {},
          supportsMedia: blobs.supportedMime, deposit, call: delivered }),
      }));
      const config: AppServerConfig = { id: 'parse', transport: 'in-process', url: '',
        plugin: { instance: 'local__parse', revision: 'one', assertCurrent() {} } as AppServerConfig['plugin'] };
      state.plugin = { host: { contributions: [{ id: 'parse', title: 'Parse', position: 'composer.attachment', tool: 'parse',
        accept: { extensions: ['.txt', '.png'] } }] }, config };
      const host = new NativeHost({
        localPluginEnvironment: () => undefined,
        owner: () => state.owner ?? undefined, config: () => config,
        connection: () => ({ tools: async () => (await client.listTools()).tools, getClient: async () => client }) as never,
        authorizeTool, readCard: vi.fn(), writeCard: vi.fn(), sendMessage: vi.fn() });
      state.action.mockImplementation(host.callPluginAction.bind(host));
      expect(await state.handle!({ sender: { id: 1, isDestroyed: () => false } }, 'task', {
        op: 'plugin-action', instanceId: 'local__parse', id: 'parse', requestId: 'input', input: { attachment: {
          name: image ? 'clipboard.png' : 'picked.txt', bytes: new Uint8Array(await new Blob([bytes]).arrayBuffer()), size: bytes.length,
          mimeType: image ? 'image/png' : 'text/plain',
        } },
      })).toEqual({ handled: false });
      expect(delivered).toHaveBeenCalledOnce();
      expect(authorizeTool).not.toHaveBeenCalled();
      expect(deposit).toHaveBeenCalledTimes(image ? 1 : 0);
      expect(await fs.readFile(image ? blobs.resolveSafe(image.url).absPath : disk)).toEqual(bytes);
      await host.reset();
    } finally { await client.close(); await fs.rm(root, { recursive: true, force: true }); state.userData = ''; }
  });
  it('matches added attachments and passes bytes only in the Main-owned call', async () => {
    state.plugin = { host: { contributions: [{ id: 'parse', title: 'Parse', position: 'composer.attachment',
      tool: 'parse', accept: { extensions: ['.pdf'] } }] }, config: { id: 'plugin-source', url: '', transport: 'in-process',
      plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const input = { op: 'plugin-action', instanceId: 'local__demo', id: 'parse', requestId: 'file',
      input: { attachment: { name: 'input.pdf', bytes: new Uint8Array(5), size: 5, mimeType: 'application/pdf' } } };
    state.action.mockResolvedValue({ structuredContent: { handled: false } });
    expect(await state.handle!(event, null, input)).toEqual({ handled: false });
    expect(state.action.mock.calls[0].slice(0, 5)).toEqual(['renderer:1', null,
      expect.objectContaining({ attachmentBytes: new Uint8Array(5) }), 'parse',
      { attachment: { name: 'input.pdf', size: 5, mimeType: 'application/pdf' } }]);
    state.action.mockClear();
    await expect(state.handle!(event, null, { ...input, input: { attachment: { ...input.input.attachment,
      name: 'input.exe', mimeType: 'application/octet-stream' } } })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(state.action).not.toHaveBeenCalled();
  });
  it('validates completion input and scopes cancellation to the requesting renderer', async () => {
    state.plugin = { host: { contributions: [{ id: 'lookup', title: 'Lookup', position: 'composer.completion',
      trigger: '@', tool: 'lookup', arguments: { scope: 'declared' } }] },
      config: { id: 'plugin-source', url: '', transport: 'in-process', plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const action = { op: 'plugin-action', instanceId: 'local__demo', id: 'lookup', requestId: 'one', input: { trigger: '@', query: 'issue' } };
    await expect(state.handle!(event, null, { ...action, input: { trigger: '/', query: 'issue' } })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(state.action).not.toHaveBeenCalled();
    let signal: AbortSignal | undefined;
    state.action.mockImplementation(async (_caller, _session, _source, _tool, _args, nextSignal: AbortSignal) => {
      signal = nextSignal;
      return new Promise((_resolve, reject) => nextSignal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    });
    const pending = state.handle!(event, null, action);
    const rejected = expect(pending).rejects.toThrow('MCP_APP_REQUEST_FAILED');
    await vi.waitFor(() => expect(state.action).toHaveBeenCalledOnce());
    expect(state.action.mock.calls[0].slice(0, 5)).toEqual(['renderer:1', null,
      expect.objectContaining({ id: 'lookup', config: state.plugin.config, usageSource: 'automatic' }), 'lookup', { scope: 'declared', trigger: '@', query: 'issue' }]);
    await state.handle!({ sender: { id: 2 } }, null, { op: 'plugin-action-cancel', requestId: 'one' });
    expect(signal!.aborted).toBe(false);
    await state.handle!(event, null, { op: 'plugin-action-cancel', requestId: 'one' });
    await rejected;
    expect(signal!.aborted).toBe(true);
  });
  it('accepts selection input only for message.selection actions while preserving session and value checks', async () => {
    state.plugin = {
      host: {
        contributions: [
          { id: 'apply', title: 'Apply', position: 'message.selection', tool: 'apply',
            arguments: { scope: 'fixed', selection: 'forged' }, match: { roles: ['assistant'] } },
          { id: 'menu', title: 'Menu', position: 'message.menu', tool: 'apply' },
        ],
      },
      config: { id: 'plugin-source', url: '', transport: 'in-process', plugin: { assertCurrent() {} } as AppServerConfig['plugin'] },
    };
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const input = { op: 'plugin-action', instanceId: 'local__demo', id: 'apply', selection: 'Exact selected snippet' };
    state.action.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    expect(await state.handle!(event, 'task', input)).toEqual({ content: [{ type: 'text', text: 'ok' }] });
    expect(state.action.mock.calls[0]?.slice(0, 5)).toEqual(['renderer:1', 'task',
      expect.objectContaining({ id: 'apply', config: state.plugin.config }), 'apply',
      { scope: 'fixed', selection: 'Exact selected snippet' }]);
    state.action.mockClear();
    for (const selection of [undefined, null, 3, {}, '', '   ', 'x'.repeat(128001)]) {
      await expect(state.handle!(event, 'task', { ...input, selection })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    }
    await expect(state.handle!(event, 'task', { ...input, value: 'forged' })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    await expect(state.handle!(event, 'task', { ...input, input: { selection: 'Exact selected snippet' } }))
      .rejects.toThrow('MCP_APP_INVALID_REQUEST');
    await expect(state.handle!(event, 'task', { ...input, requestId: 'request' })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    await expect(state.handle!(event, 'task', { ...input, id: 'menu' })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(state.action).not.toHaveBeenCalled();
    state.session.remoteHostId = 'ssh-host';
    await expect(state.handle!(event, 'task', input)).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
    expect(state.action).not.toHaveBeenCalled();
  });
  it('routes registered settings through the original service and refuses a revoked source', async () => {
    const settings = [{ id: 'enabled', title: 'Enabled', type: 'boolean' as const, default: true }];
    state.plugin = { host: { settings }, config: { id: 'plugin-source', url: '', transport: 'in-process',
      plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    let stored: Record<string, unknown> = { private: 'keep' };
    configurePluginSettings({ entries: () => [{ instance: 'local__demo', title: 'Demo', settings, assertCurrent() {
      if (!state.plugin) throw new Error('revoked');
    } }], readStrict: () => stored, write: (_instance, value) => { stored = value; } });
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const input = { op: 'plugin-settings', instanceId: 'local__demo', operation: 'update', patch: { enabled: false } };
    expect(await state.handle!(event, null, input)).toMatchObject({ section: 'plugins.local__demo', state: { value: { enabled: false } } });
    expect(stored).toEqual({ private: 'keep', enabled: false });
    state.plugin = undefined;
    await expect(state.handle!(event, null, input)).rejects.toThrow('MCP_APP_SOURCE_UNAVAILABLE');
    expect(stored).toEqual({ private: 'keep', enabled: false });
  });
  it.each(['composer.completion', 'composer.attachment'] as const)('cancels %s before its first asynchronous source check finishes', async position => {
    state.plugin = { host: { contributions: [{ id: 'provider', title: 'Provider', position, tool: 'provider',
      ...(position === 'composer.completion' ? { trigger: '@' as const } : { accept: { extensions: ['.pdf'] } }) }] },
      config: { id: 'plugin-source', url: '', transport: 'in-process', plugin: { assertCurrent() {} } as AppServerConfig['plugin'] } };
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const input = position === 'composer.completion' ? { trigger: '@', query: 'record' }
      : { attachment: { name: 'input.pdf', bytes: new Uint8Array(5), size: 5, mimeType: 'application/pdf' } };
    state.action.mockResolvedValue({ structuredContent: { handled: false } });
    const pending = state.handle!(event, null, { op: 'plugin-action', instanceId: 'local__demo', id: 'provider', requestId: 'early', input });
    const rejected = expect(pending).rejects.toThrow('MCP_APP_REQUEST_FAILED');
    await state.handle!(event, null, { op: 'plugin-action-cancel', requestId: 'early' });
    await rejected;
    expect(state.action).not.toHaveBeenCalled();
  });
  it('injects the persistent vault key lazily instead of using a transient Host key', () => {
    expect(state.revisionKey).not.toHaveBeenCalled();
    expect(state.deps!.revisionKey!()).toBe('a'.repeat(64));
    expect(state.revisionKey).toHaveBeenCalledOnce();
  });
  it('reads only host-marked visible assistant cards and uses the task clear boundary', async () => {
    state.session.clearedAt = 100;
    expect(await state.deps!.readCard('task', 'card')).toEqual(record);
    const query = new SQLiteSyncDialect().sqlToQuery(state.predicates[1]);
    expect(query.params).toContain('assistant');
    expect(query.sql).toContain('sessions.cleared_at');
    expect(query.sql).toContain('EXISTS');
    expect(query.sql).toContain('rewind_at');
    state.row!.agentMeta = '{}';
    await expect(state.deps!.readCard('task', 'card')).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
  });
  it('uses a guarded update and broadcasts only a successful same-owner result', async () => {
    await state.deps!.writeCard('task', 'card', record);
    expect(state.broadcast).toHaveBeenCalledOnce();
    const query = new SQLiteSyncDialect().sqlToQuery(state.predicates.at(-1)!);
    expect(query.sql).toContain('EXISTS');
    expect(query.sql).toContain("sessions.status = 'active'");
    expect(query.sql).toContain('sessions.cleared_at');
    expect(query.sql).toContain('rewind_at');
    state.broadcast.mockClear();
    state.updateResult = [];
    await expect(state.deps!.writeCard('task', 'card', record)).rejects.toThrow(
      'MCP_APP_CARD_UNAVAILABLE',
    );
    expect(state.broadcast).not.toHaveBeenCalled();
  });
  it('rejects owner changes after asynchronous writes without publishing their result', async () => {
    state.duringUpdate = () => {
      state.owner = {};
    };
    await expect(state.deps!.writeCard('task', 'card', record)).rejects.toThrow(
      'MCP_APP_CARD_UNAVAILABLE',
    );
    expect(state.broadcast).not.toHaveBeenCalled();
  });
  it('fences creation before publication when the task is cleared', async () => {
    state.row = null;
    state.beforePublish = () => {
      state.session = { ...state.session, clearedAt: 300 };
    };
    await expect(state.deps!.writeCard('task', 'card', record)).rejects.toThrow(
      'MCP_APP_CARD_UNAVAILABLE',
    );
    expect(state.create).toHaveBeenCalledWith(
      'task',
      expect.objectContaining({ agentMeta: { mcpApp: true } }),
      expect.objectContaining({ beforePublish: expect.any(Function) }),
    );
    expect(state.create.mock.calls[0][2]).not.toHaveProperty('expectedClearBoundaryMs');
  });
  it.each([
    { result: { content: [{ type: 'text' as const, text: 'Late result' }] } },
    { cancelled: 'Tool execution cancelled' },
  ])('does not recreate a deleted card when completion arrives: %j', async (completion) => {
    state.row = null;
    await expect(
      state.deps!.writeCard('task', 'card', { ...record, ...completion }),
    ).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
    expect(state.create).not.toHaveBeenCalled();
    expect(state.broadcast).not.toHaveBeenCalled();
  });
  it('keeps View-only MCP App results in Main while broadcasting public history', async () => {
    const full = { ...record,
      arguments: { private: 'app-input' },
      result: {
        content: [{ type: 'text', text: 'Saved result', _meta: { private: 'block' } }],
        structuredContent: { private: 'structured' },
        _meta: { private: 'view-only' },
      },
    };
    state.row!.content = JSON.stringify({ mcpApp: full });
    state.updateResult = [state.row!];
    await state.deps!.writeCard('task', 'card', full);
    expect(state.broadcast.mock.calls[0]![1].content).toEqual({
      mcpAppHistory: { version: 1, customMcp: true, title: 'form', text: 'Saved result' },
    });
    expect(await state.deps!.readCard('task', 'card')).toEqual(full);
    expect(JSON.parse(state.row!.content as string)).toEqual({ mcpApp: full });
  });
  it('allows a new pending card to be created before tool execution', async () => {
    state.row = null;
    await state.deps!.writeCard('task', 'card', record);
    expect(state.create).toHaveBeenCalledWith(
      'task',
      { clientId: 'card', role: 'assistant', content: { mcpApp: record }, agentMeta: { mcpApp: true } },
      expect.objectContaining({ beforePublish: expect.any(Function) }),
    );
  });
  it('blocks archived tasks and checks tool permission through the existing approval route', async () => {
    state.session.status = 'archived';
    await expect(state.deps!.readCard('task', 'card')).rejects.toThrow(
      'MCP_APP_SESSION_UNAVAILABLE',
    );
    state.session.status = 'active';
    await state.deps!.authorizeTool(
      'task',
      record.tool,
      { title: 'edited' },
      new AbortController().signal,
    );
    expect(request).toHaveBeenCalledWith(
      'task',
      expect.objectContaining({
        kind: 'permission',
        toolName: 'Interactive view: form',
        input: { title: 'edited' },
      }),
      expect.any(AbortSignal),
    );
    state.session.permissionMode = 'bypassPermissions';
    request.mockClear();
    await state.deps!.authorizeTool('task', record.tool, {}, new AbortController().signal);
    expect(request).not.toHaveBeenCalled();
  });
  it('checks a real local sender and keeps ordinary cards owner-only for shared-task guests', async () => {
    await expect(
      state.handle!({ sender: { id: 1 } }, 'task', { op: 'unknown', secret: 'must-not-return' }),
    ).rejects.toThrow('[PRECONDITION_FAILED] MCP_APP_INVALID_REQUEST');
    expect(state.trusted).toHaveBeenCalledOnce();
    state.remote = { controllerDeviceId: 'guest', sharedTask: {
      author: { sessionId: 'task' },
      isCurrent: () => true,
      authorize: (operation: string) => operation === 'history.read',
    } };
    await expect(state.handle!({}, 'task', { op: 'open', clientId: 'card' })).rejects.toThrow(
      '[PERMISSION_DENIED] SharedTask task access denied',
    );
    expect(state.open).not.toHaveBeenCalled();
  });
  it('routes remote cards through the dedicated Main control boundary and forbids remote relay pivots', async () => {
    const event = { sender: { id: 1 } };
    await expect(state.handle!(event, 'task', {
      deviceId: 'other-computer', op: 'message', viewId: 'remote-view',
      message: { jsonrpc: '2.0', id: 1, method: 'tools/call' },
    })).rejects.toThrow('MCP_APP_FRAME_REQUIRED');
    expect(state.trusted).toHaveBeenCalledOnce();
    expect(state.invoke).not.toHaveBeenCalled();
    state.remote = { controllerDeviceId: 'phone' };
    await expect(state.handle!({}, 'task', { deviceId: 'other-computer', op: 'open', clientId: 'card' }))
      .rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(state.invoke).not.toHaveBeenCalled();
  });
  it('asks a retained plugin to yield only for a live foreground wait and grants the slot on document release', async () => {
    const event = { sender: { id: 1 } };
    const invoke = (input: Record<string, unknown>) => state.handle!(event, 'task', input);
    state.open.mockResolvedValueOnce({ viewId: 'offscreen', prefersBorder: true });
    await invoke({ op: 'open', clientId: 'old' });
    const release = vi.mocked(supplyMcpAppDocument).mock.calls.at(-1)![3]!;
    const wait = { op: 'wait-for-view-slot', openId: 'next', yieldRetainedPluginView: true };
    await expect(invoke(wait)).resolves.toBe(false);
    state.open.mockRejectedValueOnce(new Error('MCP_APP_VIEW_LIMIT'));
    await expect(invoke({ op: 'open', clientId: 'next', openId: 'next' })).rejects.toThrow('MCP_APP_VIEW_LIMIT');
    expect(state.requestRetainedSlot).not.toHaveBeenCalled();
    const stop = vi.fn();
    state.requestRetainedSlot.mockReturnValueOnce(stop);
    const slot = invoke(wait);
    expect(state.requestRetainedSlot).toHaveBeenCalledExactlyOnceWith('renderer:1');
    expect(stop).not.toHaveBeenCalled();
    release();
    await expect(slot).resolves.toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    await expect(invoke(wait)).resolves.toBe(true);
    expect(state.requestRetainedSlot).toHaveBeenCalledTimes(1);
  });
  it('keeps remote RPCs in Main while preserving the incoming Mobile Host contract', async () => {
    const document = { viewId: 'remote-view', html: '<p>Private App</p>', csp: "default-src 'none'",
      prefersBorder: true, policy: { connectDomains: ['https://private-app.example.invalid'] } };
    state.invoke.mockImplementation(async (_device, _channel, _args, options) => {
      options.preSend();
      return { ok: true, result: document };
    });
    vi.mocked(mountRemoteAppDocument).mockReturnValueOnce('local-view');
    expect(await state.handle!({ sender: { id: 1 } }, 'task', {
      deviceId: 'other-computer', op: 'open', clientId: 'card', openId: 'attempt',
    })).toEqual({ viewId: 'local-view', transport: 'sandbox', prefersBorder: true });
    const message = { jsonrpc: '2.0', id: 2, method: 'tools/call' };
    const frame = vi.mocked(mountRemoteAppDocument).mock.calls.at(-1)![2]!;
    const assertDisplayCurrent = vi.fn();
    await frame({ op: 'message', viewId: 'forged', message }, assertDisplayCurrent);
    expect(assertDisplayCurrent).toHaveBeenCalled();
    expect(state.invoke).toHaveBeenLastCalledWith('other-computer', 'maker:mcp-apps:v1',
      ['task', { op: 'message', viewId: 'remote-view', message }], { preSend: expect.any(Function) });

    state.open.mockResolvedValue(document);
    const sdkCacheHashes = ['0'.repeat(64)];
    expect(await state.handle!({ sender: { id: 1 } }, 'task', { op: 'open', clientId: 'card', sdkCacheHashes }))
      .toEqual({ viewId: 'remote-view', transport: 'sandbox', prefersBorder: true });

    expect(state.open).toHaveBeenLastCalledWith('renderer:1', 'task', 'card', {}, undefined, undefined, false, false);

    state.remote = { controllerDeviceId: 'phone' };
    state.open.mockResolvedValue(document);
    expect(await state.handle!({}, 'task', { op: 'open', clientId: 'card' })).toEqual(document);
    expect(state.open).toHaveBeenLastCalledWith('device:phone', 'task', 'card', {}, undefined, undefined, false, false);
    expect(await state.handle!({}, 'task', { op: 'open', clientId: 'card', sdkCacheHashes,
      context: { 'cindy/open-link': true } })).toEqual(document);
    expect(state.open).toHaveBeenLastCalledWith('device:phone', 'task', 'card', {}, undefined, expect.any(Function), false, false);
    expect(state.allowCindyLinks).toHaveBeenLastCalledWith('device:phone', 'task', 'remote-view', expect.any(Function));
    expect(await state.handle!({}, 'task', { op: 'open', clientId: 'card', viewPackage: 1 })).toEqual(document);
    expect(state.open).toHaveBeenLastCalledWith('device:phone', 'task', 'card', {}, undefined, undefined, true, false);
    expect(await state.handle!({}, 'task', { op: 'open', clientId: 'card', files: 1 })).toEqual(document);
    expect(state.open).toHaveBeenLastCalledWith('device:phone', 'task', 'card', {}, undefined, undefined, false, true);
    await state.handle!({}, 'task', { op: 'message', viewId: 'remote-view', message });
    expect(state.dispatch).toHaveBeenCalledWith('device:phone', 'task', 'remote-view', message);
  });
});

it.each(['allow', 'block', 'ask'] as const)('routes page approval through Auto (%s)', async verdict => {
  state.session.permissionMode = 'auto';
  const review = vi.fn(async () => ({ verdict }));
  registerMcpAppsIpc(async () => {}, request, review);
  const result = state.deps!.authorizeTool('task', record.tool, { value: 3 }, new AbortController().signal,
    { clientId: 'card', serverId: 'custom', title: 'Planner' });
  if (verdict === 'block') await expect(result).rejects.toThrow('MCP_APP_TOOL_DENIED');
  else await result;
  expect(review).toHaveBeenCalledWith('task', 'custom', 'form', { value: 3 }, undefined,
    { name: record.tool.name, description: undefined, inputSchema: record.tool.inputSchema });
  expect(request).toHaveBeenCalledTimes(verdict === 'ask' ? 1 : 0);
  if (verdict === 'ask') expect(request).toHaveBeenCalledWith('task', expect.objectContaining({ metadata: expect.objectContaining({ mcpApp: { clientId: 'card', serverId: 'custom', title: 'Planner', scope: 'once' } }) }), expect.any(AbortSignal));
});

it('retains a safe quota cause while requiring page confirmation', async () => {
  state.session.permissionMode = 'auto';
  const review = vi.fn(async () => ({ verdict: 'ask' as const, unavailable: true,
    unavailableReason: 'quota_exhausted' as const, reason: 'Safe host guidance' }));
  registerMcpAppsIpc(async () => {}, request, review);
  await state.deps!.authorizeTool('task', record.tool, {}, new AbortController().signal,
    { clientId: 'card', serverId: 'custom', title: 'Planner' });
  expect(request).toHaveBeenCalledExactlyOnceWith('task', expect.objectContaining({
    metadata: expect.objectContaining({ autoReviewUnavailable: true, autoReviewUnavailableReason: 'quota_exhausted' }),
  }), expect.any(AbortSignal));
});

describe('page-only task permission lifetime', () => {
  const source = { clientId: 'card', serverId: 'example', title: 'Planner' };
  const tool = { name: 'read', inputSchema: { type: 'object' as const } };
  const call = (id = 'task', target = tool) => state.deps!.authorizeTool(id, target, {}, new AbortController().signal, source);
  it('remembers only this task/service/tool and clears on session clear, end, config and owner changes', async () => {
    request.mockResolvedValue({ kind: 'permission', behavior: 'allow', permissionUpdates: [{ destination: 'session' }] } as never);
    await call(); await call(); expect(request).toHaveBeenCalledTimes(1);
    await call('other'); expect(request).toHaveBeenCalledTimes(2);
    await call('task', { ...tool, name: 'another' }); expect(request).toHaveBeenCalledTimes(3);
    pagePermissionSessionChanged('task', { clearedAt: 1 });
    await call(); expect(request).toHaveBeenCalledTimes(4);
    pagePermissionSessionChanged('task', { status: 'archived' });
    await call(); expect(request).toHaveBeenCalledTimes(5);
    vi.mocked(readAppServer).mockReturnValue({ id: 'example', url: 'https://example.com/new', transport: 'http' });
    await call(); expect(request).toHaveBeenCalledTimes(6);
    state.owner = { ...(state.owner as object) };
    await call(); expect(request).toHaveBeenCalledTimes(7);
    pagePermissionGrants.clearServers(new Set(['example']));
    await call(); expect(request).toHaveBeenCalledTimes(8);
  });
  it('never remembers destructive, Auto or once-only answers', async () => {
    request.mockResolvedValue({ kind: 'permission', behavior: 'allow', permissionUpdates: [{ destination: 'session' }] } as never);
    const destructive = { ...tool, annotations: { destructiveHint: true } };
    await call('task', destructive); await call('task', destructive);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(1, 'task', expect.objectContaining({ suggestions: undefined, metadata: { mcpApp: { ...source, scope: 'once' } } }), expect.any(AbortSignal));
    state.session.permissionMode = 'auto';
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    registerMcpAppsIpc(async () => {}, request, review);
    await call(); await call(); expect(review).toHaveBeenCalledTimes(2);
    state.session.permissionMode = 'default';
    request.mockResolvedValue({ kind: 'permission', behavior: 'allow' });
    await call(); await call(); expect(request).toHaveBeenCalledTimes(4);
  });
  it('settles only the waiting page request after committed Full Access, without another prompt', async () => {
    let resolve!: (value: { kind: 'permission'; behavior: 'allow' }) => void;
    const prompt = vi.fn(() => new Promise<{ kind: 'permission'; behavior: 'allow' }>(r => { resolve = r; }));
    const allow = vi.fn(() => resolve({ kind: 'permission', behavior: 'allow' }));
    registerMcpAppsIpc(async () => {}, prompt, undefined, allow);
    const pending = call();
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    state.session = { ...state.session, permissionMode: 'bypassPermissions' };
    pagePermissionSessionChanged('other', { permissionMode: 'bypassPermissions' });
    expect(allow).not.toHaveBeenCalled();
    pagePermissionSessionChanged('task', { permissionMode: 'bypassPermissions' });
    await pending; expect(allow).toHaveBeenCalledWith('task', expect.any(String));
    await call(); expect(prompt).toHaveBeenCalledOnce();
  });
});

it('preserves the local-files limitation across Desktop and phone remote entry points', async () => {
  const { McpAppsHost: RealHost, appServerRevision: revision } = await vi.importActual<typeof import('../host.js')>('../host.js');
  const { createPluginAppTransport, pluginAppTool } = await import('../pluginServer.js');
  const single = { name: 'open', description: 'Open' };
  const multi = { name: 'openBundle', description: 'Open bundle' };
  const assets = { uri: 'ui://assets', file: 'ui/index.html', assetRoot: 'ui' };
  const ui = { resources: [{ uri: 'ui://page', file: 'ui.html' }, assets],
    tools: { open: { resourceUri: 'ui://page' }, openBundle: { resourceUri: assets.uri } } };
  const config: import('../connection.js').AppServerConfig = { id: 'remote-files', url: '', transport: 'in-process', plugin: {
    instance: 'remote-files', revision: 'approved', packageSha256: 'hash', directory: '/fixture', title: 'Files', trust: 'unverified',
    assetPage: uri => uri === assets.uri ? assets : undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {},
    createTransport: () => createPluginAppTransport({ instance: 'remote-files', revision: 'approved', tools: [single, multi], ui,
      assertCurrent() {}, readHtml: () => '<p>Standard page</p>', call: async () => ({ content: [] }) }),
  } };
  const actual = new RealHost({
    localPluginEnvironment: () => undefined,
    owner: () => state.owner!, config: () => config,
    readCard: async (_task, card) => ({ version: 1, serverId: config.id, serverRevision: revision(config),
      resourceUri: card === 'assets' ? assets.uri : 'ui://page', tool: pluginAppTool('remote-files', card === 'assets' ? multi : single, ui), arguments: {},
      result: { content: card === 'files' ? [{ type: 'resource_link', uri: 'library:report.png', name: 'report' }] : [] } }),
    writeCard: async () => {}, authorizeTool: async () => {}, sendMessage: async () => {},
  });
  state.open.mockImplementation(actual.open.bind(actual));
  state.invoke.mockImplementation(async (_device, _channel, args, options) => {
    options.preSend();
    const saved = state.remote;
    state.remote = { controllerDeviceId: 'viewer' };
    try { return { ok: true, result: await state.handle!({}, args[0], args[1]) }; }
    catch (error) { return { ok: false, error: { code: 'PRECONDITION_FAILED', message: (error as Error).message } }; }
    finally { state.remote = saved; }
  });
  try {
    for (const viewer of ['desktop', 'phone']) {
      state.remote = viewer === 'phone' ? { controllerDeviceId: 'phone' } : undefined;
      const route = viewer === 'desktop' ? { deviceId: 'execution-computer' } : {};
      await expect(state.handle!({ sender: { id: 1 } }, 'task', { ...route, op: 'open', clientId: 'files' }))
        .rejects.toThrow('[PRECONDITION_FAILED] MCP_APP_FILES_LOCAL_ONLY');
      await expect(state.handle!({ sender: { id: 1 } }, 'task', { ...route, op: 'open', clientId: 'assets' }))
        .rejects.toThrow('[PRECONDITION_FAILED] MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
      vi.mocked(mountRemoteAppDocument).mockReturnValue('local-standard');
      const doc = await state.handle!({ sender: { id: 1 } }, 'task', { ...route, op: 'open', clientId: 'standard' });
      expect(doc).toMatchObject(viewer === 'desktop' ? { viewId: 'local-standard', transport: 'sandbox' } : { html: '<p>Standard page</p>' });
    }
  } finally { await actual.reset(); }
});

it.each([
  ['MCP_APP_FILE_NOT_AUTHORIZED', 'MCP_APP_FILE_NOT_AUTHORIZED'],
  ['MCP_APP_TOOL_DENIED', 'MCP_APP_TOOL_DENIED'],
  ['MCP_APP_CALL_NOT_AUTHORIZED', 'MCP_APP_CALL_NOT_AUTHORIZED'],
  ['MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED', 'MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED'],
  ['MCP_PLUGIN_UNAVAILABLE', 'MCP_PLUGIN_UNAVAILABLE'],
  ['MCP_APP_FILES_LOCAL_ONLY https://private.invalid/?token=secret', 'MCP_APP_REQUEST_FAILED'],
])('preserves only public remote App errors: %s', async (message, expected) => {
  state.invoke.mockResolvedValue({ ok: false, error: { code: 'PRECONDITION_FAILED', message: `[PRECONDITION_FAILED] ${message}` } });
  await expect(state.handle!({ sender: { id: 1 } }, 'task', { deviceId: 'execution-computer', op: 'open', clientId: 'card' }))
    .rejects.toThrow(`[PRECONDITION_FAILED] ${expected}`);
});

describe('plugin page ghost_call approval policy', () => {
  const source = { clientId: 'card', serverId: 'plugin-example', title: 'Page' };
  const tool = { name: 'save', description: 'Save a local draft; does not send messages.',
    inputSchema: { type: 'object' as const, properties: { value: { type: 'number' } } } };
  function bind(ghostId = 'notes', namespace?: string | null) {
    vi.mocked(readAppServer).mockReturnValue({ id: source.serverId, url: '', transport: 'in-process', plugin: {
      ghostId, ...(namespace !== undefined ? { namespace } : {}), instance: '_root__' + ghostId, revision: 'approved', packageSha256: 'hash', directory: '/fixture', title: 'Page',
      trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [], assertCurrent() {}, createTransport() { throw new Error('unused'); },
    } });
  }
  const call = (target = tool) => state.deps!.authorizeTool('task', target, { value: 3 }, new AbortController().signal, source);
  it('asks through the page request and remembers only page calls in this task', async () => {
    bind();
    request.mockResolvedValue({ kind: 'permission', behavior: 'allow', permissionUpdates: [{ destination: 'session' }] } as never);
    await call(); await call();
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('task', expect.objectContaining({ suggestions: expect.any(Array),
      metadata: { mcpApp: { ...source, scope: 'session' } } }), expect.any(AbortSignal));
  });
  it.each(['default', 'auto', 'bypassPermissions', 'media'] as const)('denies a page call in plan mode before %s policy can allow it', async mode => {
    bind(mode === 'media' ? 'cindy-art' : 'notes');
    state.session.permissionMode = mode === 'media' ? 'default' : mode;
    state.session.planModeEnabled = true;
    await expect(call(mode === 'media' ? { ...tool, name: 'gen_image' } : tool)).rejects.toThrow('MCP_APP_TOOL_DENIED');
    expect(request).not.toHaveBeenCalled();
  });
  it('discards remembered page approval after entering and leaving plan mode', async () => {
    bind();
    request.mockResolvedValue({ kind: 'permission', behavior: 'allow', permissionUpdates: [{ destination: 'session' }] } as never);
    await call(); await call();
    expect(request).toHaveBeenCalledOnce();
    state.session = { ...state.session, planModeEnabled: true };
    pagePermissionSessionChanged('task', { planModeEnabled: true });
    state.session = { ...state.session, planModeEnabled: false };
    pagePermissionSessionChanged('task', { planModeEnabled: false });
    await call();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each(['default', 'auto'] as const)('rechecks plan mode after a pending %s approval', async mode => {
    bind();
    state.session.permissionMode = mode;
    const enterPlan = () => {
      state.session = { ...state.session, planModeEnabled: true };
      pagePermissionSessionChanged('task', { planModeEnabled: true });
    };
    const prompt = vi.fn(async () => { enterPlan(); return { kind: 'permission' as const, behavior: 'allow' as const }; });
    const review = vi.fn(async () => { enterPlan(); return { verdict: 'allow' as const }; });
    registerMcpAppsIpc(async () => {}, prompt, review);
    await expect(call()).rejects.toThrow('MCP_APP_TOOL_DENIED');
    expect(mode === 'auto' ? review : prompt).toHaveBeenCalledOnce();
  });
  it.each(['bypassPermissions', 'media', 'media-auto'] as const)('uses session approval for undeclared plugin tools (%s)', async mode => {
    bind(mode === 'bypassPermissions' ? 'notes' : 'cindy-art');
    state.session.permissionMode = mode === 'media-auto' ? 'auto' : mode === 'media' ? 'default' : mode;
    const review = vi.fn(async () => ({ verdict: 'ask' as const }));
    registerMcpAppsIpc(async () => {}, request, review);
    await call(mode === 'bypassPermissions' ? tool : { ...tool, name: 'gen_image' });
    expect(review).toHaveBeenCalledTimes(mode === 'media-auto' ? 1 : 0);
    expect(request).toHaveBeenCalledTimes(mode === 'bypassPermissions' ? 0 : 1);
  });
  it.each([undefined, null, 'example'])('reviews the original ghost_call identity, page origin and tool definition in Auto: %s', async namespace => {
    bind('notes', namespace); state.session.permissionMode = 'auto';
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    registerMcpAppsIpc(async () => {}, request, review);
    await call();
    expect(review).toHaveBeenCalledWith('task', 'cindy', 'ghost_call',
      { ghost_id: 'notes', ...(namespace !== undefined ? { namespace } : {}), tool: 'save', args: { value: 3 } }, expect.stringContaining('由插件交互页面发起'), tool);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('remote plugin UI targets', () => {
  const baseGhost = (host: GhostHostUi): InstalledGhost => ({
    enabled: true,
    dir: '/fixture',
    approval: { state: 'approved', revision: 'rev' },
    manifest: { schemaVersion: 3, id: 'planner', name: 'Planner', kind: 'chip', entry: 'main.js', version: '1',
      tools: [{ name: 'run', description: 'Run' }], agent: { hostTools: ['history'] }, mcpApps: { ui: { resources: [], tools: {} }, host } },
  });
  const pluginFixture = (host: GhostHostUi, ghost: InstalledGhost = baseGhost(host)):
    { host: GhostHostUi; config: AppServerConfig; ghost: InstalledGhost } => ({
    host, ghost,
    config: { id: 'plugin', url: 'in-process://plugin', transport: 'in-process', plugin: {
      instance: 'local__demo', revision: 'rev', assertCurrent: vi.fn(),
    } as unknown as NonNullable<AppServerConfig['plugin']> },
  });
  const buttonHost = (overrides: Record<string, unknown> = {}): GhostHostUi => ({
    contributions: [{ id: 'action', title: 'Run', position: 'statusbar', kind: 'button', tool: 'run', remoteSessions: true, ...overrides }],
  });
  const viewHost = (overrides: Record<string, unknown> = {}): GhostHostUi => ({
    views: [{ id: 'page', title: 'Page', resourceUri: 'ui://page', scope: 'task' }],
    capabilities: ['context', 'draft'],
    contributions: [{ id: 'open', title: 'Open', position: 'statusbar', kind: 'button', view: 'page', presentation: 'popover', remoteSessions: true, ...overrides }],
  });

  const target = { id: 'remote-task', status: 'active', remoteHostId: null };
  beforeEach(() => {
    state.invoke.mockResolvedValue({ ok: true, result: target });
  });

  it.each([
    ['wrong device', null],
    ['different session', { ...target, id: 'other' }],
    ['SSH', { ...target, remoteHostId: 'ssh' }],
    ['unknown host', { id: target.id, status: 'active' }],
    ['deleted', { ...target, status: 'deleted' }],
    ['revoked during lookup', target],
  ] as const)('rejects both remote entry points for %s', async (reason, row) => {
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const deviceId = 'device-b';
    const instanceId = 'local__demo';
    state.invoke.mockImplementation(async () => {
      if (reason === 'revoked during lookup') setRemoteStatusAccess(() => false);
      return { ok: true, result: row };
    });
    try {
      for (const input of [
        { op: 'plugin-action', instanceId, id: 'action', deviceId },
        { op: 'open-resource', openId: 'attempt', source: { instanceId, viewId: 'page' }, deviceId },
      ]) {
        setRemoteStatusAccess(id => id === deviceId);
        state.plugin = pluginFixture(input.op === 'plugin-action' ? buttonHost() : viewHost());
        await expect(state.handle!(event, target.id, input)).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      }
      expect(state.action).not.toHaveBeenCalled();
      expect(state.openResource).not.toHaveBeenCalled();
    } finally { setRemoteStatusAccess(() => false); }
  });

  it('runs a declared remote statusbar tool button on the viewer plugin and rechecks target access', async () => {
    state.plugin = pluginFixture(buttonHost());
    let allowed = true;
    setRemoteStatusAccess(deviceId => allowed && deviceId === 'device-b');
    const event = { sender: { id: 1, isDestroyed: () => false } };
    state.action.mockResolvedValue({ content: [] });
    try {
      await state.handle!(event, 'remote-task', { op: 'plugin-action', instanceId: 'local__demo', id: 'action', deviceId: 'device-b' });
      expect(state.action).toHaveBeenCalledTimes(1);
      expect(state.action.mock.calls[0][0]).toBe('renderer:1');
      expect(state.action.mock.calls[0][1]).toBe('remote-task');
      expect(state.action.mock.calls[0][2]).toMatchObject({ deviceId: 'device-b' });
      expect(state.action.mock.calls[0][3]).toBe('run');
      expect(state.invoke.mock.calls).toEqual([['device-b', 'local-db:sessions:get', ['remote-task'],
        expect.objectContaining({ noResultCache: true, preSend: expect.any(Function) })]]);
      expect(state.predicates).toHaveLength(0);
      const assertCurrent = state.action.mock.calls[0][2].assertCurrent as () => Promise<void>;
      await expect(assertCurrent()).resolves.toBeUndefined();
      state.invoke.mockResolvedValueOnce({ ok: true, result: { ...target, remoteHostId: 'ssh' } });
      await expect(assertCurrent()).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      allowed = false;
      await expect(assertCurrent()).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      await expect(state.handle!(event, 'remote-task', { op: 'plugin-action', instanceId: 'local__demo', id: 'action', deviceId: 'device-b' }))
        .rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      expect(state.action).toHaveBeenCalledTimes(1);
    } finally { setRemoteStatusAccess(() => false); }
  });

  it.each([
    ['undeclared plugin', buttonHost(), 'local__other', 'device-b', {}, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['missing kind', buttonHost({ kind: undefined }), 'local__demo', 'device-b', {}, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['status kind', buttonHost({ kind: 'status', tool: undefined }), 'local__demo', 'device-b', {}, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['status kind with tool', buttonHost({ kind: 'status' }), 'local__demo', 'device-b', {}, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['not opted in', buttonHost({ remoteSessions: false }), 'local__demo', 'device-b', {}, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['popover only button', buttonHost({ tool: undefined, view: 'page', presentation: 'popover' }), 'local__demo', 'device-b', {}, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['missing history group', buttonHost(), 'local__demo', 'device-b', { manifestPatch: { agent: {} } }, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['disabled plugin', buttonHost(), 'local__demo', 'device-b', { enabled: false }, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['pending approval', buttonHost(), 'local__demo', 'device-b', { approval: { state: 'pending', revision: 'rev' } }, 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['offline or revoked device', buttonHost(), 'local__demo', 'device-offline', {}, 'MCP_APP_SESSION_UNAVAILABLE'],
    ['shared task guest', buttonHost(), 'local__demo', sharedTaskHostPeer('shared', 'host'), {}, 'MCP_APP_OWNER_ONLY'],
  ] as const)('rejects remote plugin-action for %s', async (_name, host, instanceId, deviceId, ghostChange, code) => {
    const manifestPatch = 'manifestPatch' in ghostChange ? ghostChange.manifestPatch : undefined;
    const ghost = { ...baseGhost(host), ...ghostChange, ...(manifestPatch ? { manifest: { ...baseGhost(host).manifest, ...manifestPatch } } : {}) } as unknown as InstalledGhost;
    state.plugin = _name === 'undeclared plugin' ? undefined : pluginFixture(host, ghost);
    setRemoteStatusAccess(id => id === 'device-b');
    const event = { sender: { id: 1, isDestroyed: () => false } };
    try {
      await expect(state.handle!(event, 'remote-task', { op: 'plugin-action', instanceId, id: 'action', deviceId }))
        .rejects.toThrow(code);
      expect(state.action).not.toHaveBeenCalled();
    } finally { setRemoteStatusAccess(() => false); }
  });

  it('binds a declared remote popover view to an explicit device target and never queries local sessions', async () => {
    const host = viewHost();
    state.plugin = pluginFixture(host);
    let allowed = true;
    setRemoteStatusAccess(deviceId => allowed && deviceId === 'device-b');
    state.openResource.mockResolvedValue({ viewId: 'view-1', resourceUri: 'ui://page', prefersBorder: true });
    const { webContents, BrowserWindow } = await import('electron');
    vi.mocked(webContents.fromId).mockReturnValue({ isDestroyed: () => false, id: 1 } as never);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false, webContents: { id: 1 } } as never);
    const event = { sender: { id: 1, isDestroyed: () => false } };
    const input = { op: 'open-resource', openId: 'open-1', source: { instanceId: 'local__demo', viewId: 'page' }, deviceId: 'device-b' };
    try {
      await state.handle!(event, 'remote-task', input);
      expect(state.predicates).toHaveLength(0);
      expect(state.invoke.mock.calls).toEqual([['device-b', 'local-db:sessions:get', ['remote-task'],
        expect.objectContaining({ noResultCache: true, preSend: expect.any(Function) })]]);
      expect(state.openResource).toHaveBeenCalledTimes(1);
      expect(state.openResource.mock.calls[0][0]).toBe('renderer:1');
      expect(state.openResource.mock.calls[0][1]).toBe('remote-task');
      const binding = state.openResource.mock.calls[0][2] as {
        remoteDeviceId?: string;
        hostTools?: Array<{ name: string }>;
        projectContext?: (context: object) => Record<string, any>;
        assertOperation?: () => Promise<void>;
      };
      expect(binding.remoteDeviceId).toBe('device-b');
      expect(binding.hostTools?.map(tool => tool.name)).not.toContain('cindy.ui.draft');
      const projected = binding.projectContext!({ cindy: { input: { filter: 'open' }, context: { forged: true }, selection: 'local' } });
      expect(projected.source).toEqual({ instanceId: 'local__demo', viewId: 'page', sessionId: 'remote-task', deviceId: 'device-b' });
      expect(projected.context).toMatchObject({ sessionId: 'remote-task', deviceId: 'device-b', forged: true });
      expect(projected.context).not.toHaveProperty('task');
      expect(projected.selection).toBe('');
      await expect(binding.assertOperation?.()).resolves.toBeUndefined();
      state.invoke.mockResolvedValueOnce({ ok: true, result: null });
      await expect(binding.assertOperation?.()).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      allowed = false;
      await expect(binding.assertOperation?.()).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      await expect(state.handle!(event, 'remote-task', input)).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
      expect(state.openResource).toHaveBeenCalledTimes(1);
    } finally { setRemoteStatusAccess(() => false); }
  });

  it.each([
    ['undeclared view', viewHost({ view: 'other' }), { instanceId: 'local__demo', viewId: 'page' }, 'device-b', 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['non-popover view', viewHost({ presentation: undefined }), { instanceId: 'local__demo', viewId: 'page' }, 'device-b', 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['missing kind', viewHost({ kind: undefined }), { instanceId: 'local__demo', viewId: 'page' }, 'device-b', 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['not opted in', viewHost({ remoteSessions: false }), { instanceId: 'local__demo', viewId: 'page' }, 'device-b', 'MCP_APP_SOURCE_UNAVAILABLE'],
    ['shared task guest', viewHost(), { instanceId: 'local__demo', viewId: 'page' }, sharedTaskHostPeer('shared', 'host'), 'MCP_APP_OWNER_ONLY'],
    ['offline device', viewHost(), { instanceId: 'local__demo', viewId: 'page' }, 'device-offline', 'MCP_APP_SESSION_UNAVAILABLE'],
    ['composer action source', viewHost(), { instanceId: 'local__demo', viewId: 'page', composerAction: { id: '00000000-0000-4000-8000-000000000001', contributionId: 'open' } }, 'device-b', 'MCP_APP_OWNER_ONLY'],
  ] as const)('rejects remote open-resource for %s', async (_name, host, source, deviceId, code) => {
    state.plugin = pluginFixture(host);
    setRemoteStatusAccess(id => id === 'device-b');
    const event = { sender: { id: 1, isDestroyed: () => false } };
    try {
      await expect(state.handle!(event, 'remote-task', { op: 'open-resource', openId: 'open-1', source, deviceId }))
        .rejects.toThrow(code);
      expect(state.openResource).not.toHaveBeenCalled();
    } finally { setRemoteStatusAccess(() => false); }
  });

  it('rejects a Device Link peer trying to redirect an open-resource to another device', async () => {
    state.plugin = pluginFixture(viewHost());
    setRemoteStatusAccess(() => true);
    state.remote = { controllerDeviceId: 'controller-phone' };
    try {
      await expect(state.handle!({ sender: { id: 1, isDestroyed: () => false } }, 'remote-task', {
        op: 'open-resource', openId: 'open-1', source: { instanceId: 'local__demo', viewId: 'page' }, deviceId: 'device-b',
      })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
      expect(state.openResource).not.toHaveBeenCalled();
    } finally { state.remote = undefined; setRemoteStatusAccess(() => false); }
  });
});
