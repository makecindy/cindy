import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { buildGhostToolsJson, expandGhostCommand } from '@cindy/maker-shared/ghost-command';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  clearComposerPluginCache,
  COMPOSER_COMMAND_CACHE_TTL_MS,
  evictComposerPluginCacheForDevice,
  invalidateComposerPluginCatalogCache,
  MAX_CACHED_COMPOSER_ICONS,
  resetComposerPluginConnection,
} from '@/session/remoteComposerPlugins';
import type { QueuedRemoteMessage } from '@/session/types';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { endOutboxBackgroundSend } from '@/session/outboxBackgroundSend';
import { whenSessionControlsWritten } from '@/session/remoteSessionStore';

const disk = vi.hoisted(() => ({ contents: undefined as string | undefined }));
vi.mock('expo-file-system', () => ({
  Paths: { cache: '/cache' },
  File: class {
    get exists() { return disk.contents !== undefined; }
    get size() { return Buffer.byteLength(disk.contents ?? ''); }
    async text() { return disk.contents ?? ''; }
    write(value: string) { disk.contents = value; }
    delete() { disk.contents = undefined; }
  },
}));

const bridgeSource = ts.createSourceFile('MobileOutboxBridge.tsx', readFileSync(resolve(
  process.cwd(), 'src/session/MobileOutboxBridge.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let enqueueSource = '';
function findOutboxEnqueue(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(bridgeSource) === 'createDurableOutboxDelivery') {
    const options = node.arguments[0];
    if (ts.isObjectLiteralExpression(options)) {
      const enqueue = options.properties.find((property) => property.name?.getText(bridgeSource) === 'enqueue');
      if (enqueue && ts.isPropertyAssignment(enqueue)) enqueueSource = enqueue.initializer.getText(bridgeSource);
    }
  }
  ts.forEachChild(node, findOutboxEnqueue);
}
findOutboxEnqueue(bridgeSource);
if (!enqueueSource) throw new Error('Missing durable outbox enqueue callback');

function outboxSender(invokeOwned: (record: DurableOutboxRecord) => RemoteInvoke) {
  const maker = (record: DurableOutboxRecord) => createMobileMakerTransport({
    deviceId: record.deviceId, invoke: invokeOwned(record),
  });
  const compiled = ts.transpileModule(`function create(maker, invokeOwned, unarchiveSessionAfterSend, ownerInvoke, endOutboxBackgroundSend, whenSessionControlsWritten) { return ${enqueueSource}; }`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(`${compiled}; return create;`)()(maker, invokeOwned, async () => {}, invokeOwned, endOutboxBackgroundSend, whenSessionControlsWritten) as
    (record: DurableOutboxRecord) => Promise<unknown>;
}

const plugin = { manifest: { id: 'art', name: 'Art', command: 'art',
  tools: [{ name: 'draw', description: 'Draw an image', parameters: { type: 'object' } }] }, enabled: true };
const item = (): QueuedRemoteMessage => ({
  clientId: 'client-1', text: '$art cat', persistedContent: JSON.stringify({ text: '$art cat', images: [] }),
  workingDir: '/project', model: 'model', effort: '', permissionMode: 'auto',
  createOpts: { agentKind: 'pi', workingDir: '/project', model: 'model', agentDeviceId: 'model-host' },
  chatMessage: { clientId: 'client-1', role: 'user', content: '$art cat', isStreaming: false, createdAt: '2026-10-09T00:00:00Z' },
});
function harness(catalog: unknown = [plugin], deviceId = 'task-host') {
  const invoke = vi.fn(async (_device, channel, _args) => channel === 'ghosts:composer-list' ? catalog : { accepted: true });
  return { invoke, maker: createMobileMakerTransport({ deviceId, invoke: invoke as RemoteInvoke }) };
}
beforeEach(() => {
  clearComposerPluginCache();
});
afterEach(() => {
  clearComposerPluginCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('composer icon disk cache', () => {
  const iconRef = 'a'.repeat(32);
  const iconDataUrl = 'data:image/png;base64,ICON';
  const relay = {
    relayId: 'test', name: 'Test', baseUrl: 'https://relay.example.test',
    credential: null, signing: null,
  };

  async function seed() {
    setMobileAuthOwner('disk-owner');
    await harness([{ ...plugin, iconRef, iconDataUrl }]).maker.listComposerPlugins('/project');
    clearComposerPluginCache();
  }

  afterEach(async () => {
    setActiveSelfHostedRelay(null);
    setMobileAuthOwner(null);
    await vi.waitFor(() => expect(disk.contents).toBeUndefined());
  });

  it('advertises persisted icons after a cold start and resolves reference-only responses', async () => {
    await seed();
    const { maker, invoke } = harness([{ ...plugin, iconRef }]);
    expect(await maker.listComposerPlugins('/project')).toEqual([{ ...plugin, iconRef, iconDataUrl }]);
    expect(invoke).toHaveBeenCalledWith('task-host', 'ghosts:composer-list',
      ['/project', { iconRefs: 1, knownIcons: [iconRef] }]);
  });

  it.each(['account', 'relay', 'logout', 'device revocation', 'corrupt', 'oversized'] as const)(
    'falls back to a full response after %s',
    async (reason) => {
      await seed();
      expect(disk.contents).toBeDefined();
      if (reason === 'account') setMobileAuthOwner('another-owner');
      if (reason === 'relay') setActiveSelfHostedRelay(relay);
      if (reason === 'logout') setMobileAuthOwner(null);
      if (reason === 'device revocation') evictComposerPluginCacheForDevice('task-host');
      if (reason === 'corrupt') disk.contents = '{';
      if (reason === 'oversized') disk.contents = 'a'.repeat(9 * 1024 * 1024);
      const { maker, invoke } = harness();
      await maker.listComposerPlugins('/project');
      expect(invoke).toHaveBeenCalledWith('task-host', 'ghosts:composer-list', ['/project', { iconRefs: 1 }]);
      await vi.waitFor(() => expect(disk.contents).toBeUndefined());
    },
  );

  it('hydrates icons persisted for a restored self-hosted relay', async () => {
    setActiveSelfHostedRelay(relay);
    await seed();
    const { maker, invoke } = harness([{ ...plugin, iconRef }]);
    expect((await maker.listComposerPlugins('/project'))[0]?.iconDataUrl).toBe(iconDataUrl);
    expect(invoke).toHaveBeenCalledWith('task-host', 'ghosts:composer-list',
      ['/project', { iconRefs: 1, knownIcons: [iconRef] }]);
  });

  it('keeps an oversized icon usable in the response without persisting it', async () => {
    setMobileAuthOwner('disk-owner');
    const oversized = { ...plugin, iconRef, iconDataUrl: iconDataUrl + 'A'.repeat(1024 * 1024) };
    expect(await harness([oversized]).maker.listComposerPlugins('/project')).toEqual([oversized]);
    expect(disk.contents).toBeUndefined();
  });

  it('does not advertise icons cached for another device', async () => {
    await seed();
    const { maker, invoke } = harness([plugin], 'another-host');
    await maker.listComposerPlugins('/project');
    expect(invoke).toHaveBeenCalledWith('another-host', 'ghosts:composer-list', ['/project', { iconRefs: 1 }]);
  });
});

describe('actual durable outbox plugin delivery', () => {
  function record(newTask = false): DurableOutboxRecord {
    return { version: 1, accountId: 'owner', deviceId: 'task-host', createdAt: 1,
      state: 'sending', uploads: [], prepared: item(), sendAtMs: 123, clearBoundaryMs: 100,
      item: { sessionId: newTask ? 'new-task' : 'existing-task' } as DurableOutboxRecord['item'] };
  }
  it.each([[false, 100], [true, null]] as const)('expands the actual send callback for new task = %s without mutating durable drafts', async (newTask, clearBoundaryMs) => {
    const row = record(newTask);
    row.clearBoundaryMs = clearBoundaryMs;
    const original = structuredClone(row);
    const { invoke } = harness();
    await outboxSender(() => invoke as RemoteInvoke)(row);
    expect(invoke.mock.calls[0]).toEqual([
      'task-host',
      'ghosts:composer-list',
      ['/project', { iconRefs: 1, omitIcons: true }],
    ]);
    const [device, channel, args] = invoke.mock.calls.at(-1)!;
    expect([device, channel]).toEqual(['task-host', 'maker:input:enqueue']);
    expect(args).toEqual([row.item.sessionId, { ...row.prepared, text: expandGhostCommand('$art cat', [plugin]) },
      { sendAtMs: 123, expectedClearBoundaryMs: clearBoundaryMs }]);
    expect(row).toEqual(original);
  });
  it('keeps the original dollar text on unsupported hosts and expands only the wire copy on retry', async () => {
    const row = record();
    const { invoke } = harness();
    invoke.mockRejectedValueOnce(Object.assign(new Error('unsupported'), { code: 'CHANNEL_NOT_ALLOWED' }));
    const send = outboxSender(() => invoke as RemoteInvoke);
    await send(row);
    expect((invoke.mock.calls.at(-1)![2][1] as QueuedRemoteMessage).text).toBe('$art cat');
    await send(row);
    expect((invoke.mock.calls.at(-1)![2][1] as QueuedRemoteMessage).text).toBe(expandGhostCommand('$art cat', [plugin]));
    expect(row.prepared!.text).toBe('$art cat');
  });
  it.each(['account', 'record'])('does not dispatch after %s invalidation during catalog reading', async (reason) => {
    setMobileAuthOwner('owner-a');
    let owned = true;
    const invoke = vi.fn(async (_device, channel, _args) => {
      if (channel === 'ghosts:composer-list') {
        if (reason === 'account') setMobileAuthOwner('owner-b');
        else owned = false;
        return [plugin];
      }
      return {};
    });
    const invokeOwned = () => (async (...args: Parameters<RemoteInvoke>) => {
      if (!owned) throw new Error('OUTBOX_STALE_WRITE');
      return invoke(...args);
    }) as RemoteInvoke;
    await expect(outboxSender(invokeOwned)(record())).rejects.toThrow();
    expect(invoke.mock.calls.some((call) => call[1] === 'ghosts:composer-list')).toBe(true);
    expect(invoke.mock.calls.filter((call) => call[1] === 'maker:input:enqueue')).toHaveLength(0);
  });
});

describe('mobile plugin catalog and send routing', () => {
  it('reads the existing task-host channel and validates its public projection', async () => {
    const { maker, invoke } = harness([{ ...plugin, installationDir: '/private', credentials: 'private' }]);
    expect(await maker.listComposerPlugins('/project')).toEqual([plugin]);
    expect(invoke).toHaveBeenCalledWith('task-host', 'ghosts:composer-list', ['/project', { iconRefs: 1 }]);
    await maker.listComposerPlugins();
    expect(invoke).toHaveBeenLastCalledWith('task-host', 'ghosts:composer-list', ['', { iconRefs: 1 }]);
  });
  it.each(['enqueue', 'steer', 'updateContent'] as const)('expands %s with the Desktop template while retaining the draft echo', async (method) => {
    const { maker, invoke } = harness();
    const original = item();
    if (method === 'updateContent') await maker.input.updateContent('session', 'client-1', original);
    else await maker.input[method]('session', original);
    const args = invoke.mock.calls.at(-1)![2] as unknown[];
    const sent = args[method === 'updateContent' ? 2 : 1] as QueuedRemoteMessage;
    expect(sent.text).toBe(expandGhostCommand(original.text, [plugin]));
    expect(sent.text).toContain('mcp__cindy__ghost_call');
    expect(sent.persistedContent).toBe(original.persistedContent);
    expect(sent.chatMessage).toBe(original.chatMessage);
    expect(sent.createOpts).toBe(original.createOpts);
    expect(original.text).toBe('$art cat');
    expect(invoke.mock.calls[0]).toEqual([
      'task-host',
      'ghosts:composer-list',
      ['/project', { iconRefs: 1, omitIcons: true }],
    ]);
  });
  it('rejects a plugin edit through the legacy text channel before it can overwrite the draft', async () => {
    const { maker, invoke } = harness();
    await expect(maker.input.updateText('session', 'client-1', '$art cat', undefined, undefined, '/project'))
      .rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(invoke.mock.calls).toEqual([
      ['task-host', 'ghosts:composer-list', ['/project', { iconRefs: 1, omitIcons: true }]],
    ]);
  });
  it.each(['ordinary text', '$unknown cat', '$art cat'])('preserves legacy text edit %s when no plugin expands', async (text) => {
    const { maker, invoke } = harness([{ ...plugin, enabled: false }]);
    await maker.input.updateText('session', 'client-1', text, undefined, undefined, '/project');
    expect(invoke).toHaveBeenLastCalledWith('task-host', 'maker:input:update-text', ['session', 'client-1', text]);
  });
  it('routes a direct multimodal send without altering its image block', async () => {
    const { maker, invoke } = harness();
    const image = { type: 'image', source: { type: 'base64', data: 'image' } };
    await maker.send('session', { type: 'user', content: [{ type: 'text', text: '$art cat' }, image] }, item().createOpts);
    const message = (invoke.mock.calls.at(-1)![2] as unknown[])[1] as { content: unknown[] };
    expect(message.content).toEqual([{ type: 'text', text: expandGhostCommand('$art cat', [plugin]) }, image]);
  });
  it.each(['ordinary text', '$unknown cat', '$art cat'])('preserves %s for an unavailable or unmatched plugin', async (text) => {
    const { maker, invoke } = harness([{ ...plugin, enabled: false }]);
    await maker.input.enqueue('session', { ...item(), text });
    const sent = (invoke.mock.calls.at(-1)![2] as unknown[])[1] as QueuedRemoteMessage;
    expect(sent.text).toBe(text);
    if (text === 'ordinary text') expect(invoke).toHaveBeenCalledOnce();
  });
  it('does not append a second directive on retry', async () => {
    const { maker, invoke } = harness();
    const text = expandGhostCommand('$art cat', [plugin]);
    await maker.input.enqueue('session', { ...item(), text });
    expect(invoke).toHaveBeenCalledOnce();
    expect(((invoke.mock.calls[0][2] as unknown[])[1] as QueuedRemoteMessage).text).toBe(text);
  });
  it.each(['send', 'enqueue', 'steer', 'updateText', 'updateContent'] as const)('preserves ordinary dollar text through %s on an older host', async (method) => {
    const { maker, invoke } = harness();
    invoke.mockImplementation(async (_device, channel) => {
      if (channel === 'ghosts:composer-list') throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] unsupported channel'), { code: 'CHANNEL_NOT_ALLOWED' });
      return { accepted: true };
    });
    const text = '$100 budget';
    const original = { ...item(), text };
    if (method === 'send') await maker.send('session', text, original.createOpts);
    else if (method === 'updateText') await maker.input.updateText('session', original.clientId, text, undefined, undefined, original.workingDir);
    else if (method === 'updateContent') await maker.input.updateContent('session', original.clientId, original);
    else await maker.input[method]('session', original);
    const [device, channel, args] = invoke.mock.calls.at(-1)!;
    expect(device).toBe('task-host');
    const channels = { send: 'maker:send', enqueue: 'maker:input:enqueue', steer: 'maker:input:steer', updateText: 'maker:input:update-text', updateContent: 'maker:input:update-content' };
    expect(channel).toBe(channels[method]);
    expect(method === 'send' ? args[1] : method === 'updateText' ? args[2] : (args[method === 'updateContent' ? 2 : 1] as QueuedRemoteMessage).text).toBe(text);
  });
  it.each([
    new Error('CHANNEL_NOT_ALLOWED'),
    new Error("Error invoking remote method 'ghosts:composer-list': Error: CHANNEL_NOT_ALLOWED"),
    new Error('[CHANNEL_NOT_ALLOWED] unsupported channel'),
    new Error("Error invoking remote method 'ghosts:composer-list': Error: [CHANNEL_NOT_ALLOWED] unsupported channel"),
    Object.assign(new Error('unsupported channel'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }),
    Object.assign(new Error('[CHANNEL_NOT_ALLOWED] unsupported channel'), { code: 'IPC_ERROR' }),
  ])('recognizes legacy unsupported-channel error %s', async (error) => {
    const { maker, invoke } = harness();
    invoke.mockRejectedValueOnce(error);
    await maker.input.enqueue('session', item());
    expect(invoke.mock.calls.at(-1)![1]).toBe('maker:input:enqueue');
    expect((invoke.mock.calls.at(-1)![2][1] as QueuedRemoteMessage).text).toBe('$art cat');
  });
  it.each(['ACCESS_REVOKED', 'PERMISSION_DENIED', 'NOT_CONNECTED', 'INVOKE_TIMEOUT'])('does not swallow catalog failure %s', async (code) => {
    const { maker, invoke } = harness();
    const error = Object.assign(new Error('[CHANNEL_NOT_ALLOWED] appears in unrelated details'), { code });
    invoke.mockRejectedValueOnce(error);
    await expect(maker.input.enqueue('session', item())).rejects.toBe(error);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('keeps shared-task visitors on their existing send path without requesting the catalog', async () => {
    const { maker, invoke } = harness([], sharedTaskHostPeer('task-1', 'host-1'));
    await maker.input.enqueue('session', item());
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0][1]).toBe('maker:input:enqueue');
  });
  it('rejects malformed catalogs without sending a plugin request', async () => {
    const { maker, invoke } = harness([{ manifest: { id: 'art', name: 'Art', command: 'bad command' }, enabled: true }]);
    await expect(maker.input.enqueue('session', item())).rejects.toThrow();
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('discards a catalog and cancels the write when the account changes during reading', async () => {
    setMobileAuthOwner('owner-a');
    const invoke = vi.fn(async () => { setMobileAuthOwner('owner-b'); return [plugin]; });
    const maker = createMobileMakerTransport({ deviceId: 'host', invoke: invoke as RemoteInvoke });
    await expect(maker.input.enqueue('session', item())).rejects.toThrow('superseded');
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('keeps UTF-8 tool budgets on Hermes without TextEncoder', () => {
    const exact = [{ name: 'draw', description: '猫😀'.repeat(10) }];
    const huge = [{ name: 'draw', description: '猫😀'.repeat(1500) }];
    vi.stubGlobal('TextEncoder', undefined);
    expect(buildGhostToolsJson(exact)).toBe(JSON.stringify(exact));
    expect(buildGhostToolsJson(huge)).toBeNull();
  });

  it('deduplicates plugin icons with iconRefs/knownIcons, restores omitted icons, scopes by device, and evicts on auth owner change', async () => {
    setMobileAuthOwner('owner-icons-1');
    const iconRef = 'a'.repeat(32);
    const iconDataUrl = 'data:image/png;base64,ICON_PAYLOAD';
    const tagged = { ...plugin, iconRef };
    const invoke = vi.fn(async (_device, _channel, args?: unknown[]) => {
      const opts = args?.[1] as { knownIcons?: string[] } | undefined;
      return opts?.knownIcons?.includes(iconRef)
        ? [tagged]
        : [{ ...tagged, iconDataUrl }];
    });
    const hostA = createMobileMakerTransport({ deviceId: 'host-a', invoke: invoke as RemoteInvoke });
    const hostB = createMobileMakerTransport({ deviceId: 'host-b', invoke: invoke as RemoteInvoke });

    const first = await hostA.listComposerPlugins('/project');
    expect(invoke).toHaveBeenNthCalledWith(1, 'host-a', 'ghosts:composer-list', [
      '/project',
      { iconRefs: 1 },
    ]);
    expect(first[0]?.iconDataUrl).toBe(iconDataUrl);
    expect(first[0]?.iconRef).toBe(iconRef);

    const second = await hostA.listComposerPlugins('/other');
    expect(invoke).toHaveBeenNthCalledWith(2, 'host-a', 'ghosts:composer-list', [
      '/other',
      { iconRefs: 1, knownIcons: [iconRef] },
    ]);
    expect(second[0]?.iconDataUrl).toBe(iconDataUrl);

    await hostB.listComposerPlugins('/project');
    expect(invoke).toHaveBeenNthCalledWith(3, 'host-b', 'ghosts:composer-list', [
      '/project',
      { iconRefs: 1 },
    ]);

    setMobileAuthOwner('owner-icons-2');
    const hostAAfterSwitch = createMobileMakerTransport({ deviceId: 'host-a', invoke: invoke as RemoteInvoke });
    await hostAAfterSwitch.listComposerPlugins('/project');
    expect(invoke).toHaveBeenNthCalledWith(4, 'host-a', 'ghosts:composer-list', [
      '/project',
      { iconRefs: 1 },
    ]);
  });

  it('bounds the composer icon LRU cache and evicts least-recently-used entries', async () => {
    setMobileAuthOwner('owner-lru');
    const count = MAX_CACHED_COMPOSER_ICONS + 2;
    const refs = Array.from({ length: count }, (_, i) => i.toString(16).padStart(32, '0'));
    const invoke = vi.fn(async (_device: string, _channel: string, _args?: unknown[]) =>
      refs.map((ref, idx) => ({
        manifest: { id: `p-${idx}`, name: `P ${idx}` },
        enabled: true,
        iconRef: ref,
        iconDataUrl: `data:image/png;base64,P${idx}`,
      })),
    );
    const maker = createMobileMakerTransport({ deviceId: 'lru-host', invoke: invoke as RemoteInvoke });
    await maker.listComposerPlugins('/repo');
    await maker.listComposerPlugins('/repo');
    const secondOpts = invoke.mock.calls[1]?.[2]?.[1] as { knownIcons?: string[] };
    expect(secondOpts.knownIcons).toHaveLength(MAX_CACHED_COMPOSER_ICONS);
    expect(secondOpts.knownIcons).not.toContain(refs[0]);
    expect(secondOpts.knownIcons).not.toContain(refs[1]);
    expect(secondOpts.knownIcons).toContain(refs.at(-1));
  });

  it('restores a reported icon even when an earlier item in the same response evicts it', async () => {
    setMobileAuthOwner('owner-icon-snapshot');
    const originalIcons = Array.from({ length: MAX_CACHED_COMPOSER_ICONS }, (_, index) => ({
      ...plugin,
      iconRef: index.toString(16).padStart(32, '0'),
      iconDataUrl: 'data:image/png;base64,ORIGINAL',
    }));
    const firstIcon = originalIcons[0]!;
    const { iconDataUrl, ...omittedIcon } = firstIcon;
    const newIcon = { ...plugin, iconRef: 'f'.repeat(32), iconDataUrl: 'data:image/png;base64,NEW' };
    const invoke = vi.fn()
      .mockResolvedValueOnce(originalIcons)
      .mockResolvedValueOnce([newIcon, omittedIcon]);
    const maker = createMobileMakerTransport({ deviceId: 'snapshot-host', invoke: invoke as RemoteInvoke });
    await maker.listComposerPlugins('/repo');
    const result = await maker.listComposerPlugins('/repo');
    expect(invoke).toHaveBeenLastCalledWith('snapshot-host', 'ghosts:composer-list', [
      '/repo', { iconRefs: 1, knownIcons: originalIcons.map((icon) => icon.iconRef) },
    ]);
    expect(result[1]?.iconDataUrl).toBe(iconDataUrl);
  });

  it('falls back cleanly for old hosts that return inline icons without iconRef or reject the second argument with INVALID_PARAMS', async () => {
    setMobileAuthOwner('owner-legacy');
    const inlineIcon = 'data:image/png;base64,LEGACY';
    const ignoreInvoke = vi.fn(async () => [{ ...plugin, iconDataUrl: inlineIcon }]);
    const ignoreMaker = createMobileMakerTransport({ deviceId: 'old-ignore', invoke: ignoreInvoke as RemoteInvoke });
    expect(await ignoreMaker.listComposerPlugins('/repo')).toEqual([{ ...plugin, iconDataUrl: inlineIcon }]);
    expect(ignoreInvoke).toHaveBeenCalledTimes(1);

    let supportsOptions = false;
    const rejectInvoke = vi.fn(async (_device, _channel, args?: unknown[]) => {
      if (!supportsOptions && args && args.length > 1) {
        throw Object.assign(new Error('[INVALID_PARAMS] unexpected options'), { code: 'INVALID_PARAMS' });
      }
      return [{ ...plugin, iconDataUrl: inlineIcon }];
    });
    const rejectMaker = createMobileMakerTransport({ deviceId: 'old-reject', invoke: rejectInvoke as RemoteInvoke });
    expect(await rejectMaker.listComposerPlugins('/repo')).toEqual([{ ...plugin, iconDataUrl: inlineIcon }]);
    expect(rejectInvoke.mock.calls).toEqual([
      ['old-reject', 'ghosts:composer-list', ['/repo', { iconRefs: 1 }]],
      ['old-reject', 'ghosts:composer-list', ['/repo']],
    ]);
    await rejectMaker.listComposerPlugins();
    expect(rejectInvoke).toHaveBeenLastCalledWith('old-reject', 'ghosts:composer-list', []);

    supportsOptions = true;
    resetComposerPluginConnection('old-reject');
    rejectInvoke.mockClear();
    await rejectMaker.listComposerPlugins('/repo');
    expect(rejectInvoke.mock.calls).toEqual([['old-reject', 'ghosts:composer-list', ['/repo', { iconRefs: 1 }]]]);
  });

  it('keeps send-time command expansion lightweight with command cache reuse, omitIcons, TTL expiry, and plugin-push invalidation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T00:00:00.000Z'));
    setMobileAuthOwner('owner-expand');
    const iconRef = 'b'.repeat(32);
    const iconDataUrl = 'data:image/png;base64,BIG_ICON';
    let enabled = true;
    const invoke = vi.fn(async (_device, channel, args?: unknown[]) => {
      if (channel === 'ghosts:composer-list') {
        const opts = args?.[1] as { omitIcons?: boolean; knownIcons?: string[] } | undefined;
        return [
          {
            ...plugin,
            enabled,
            iconRef,
            ...(opts?.omitIcons || opts?.knownIcons?.includes(iconRef) ? {} : { iconDataUrl }),
          },
        ];
      }
      return { accepted: true };
    });
    const maker = createMobileMakerTransport({ deviceId: 'expand-host', invoke: invoke as RemoteInvoke });

    const palette = await maker.listComposerPlugins('/project');
    expect(palette[0]?.iconDataUrl).toBe(iconDataUrl);
    expect(invoke).toHaveBeenCalledTimes(1);

    await maker.input.enqueue('session', item());
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]?.[1]).toBe('maker:input:enqueue');
    expect((invoke.mock.calls[1]?.[2]?.[1] as QueuedRemoteMessage).text).toContain('mcp__cindy__ghost_call');

    enabled = false;
    invalidateComposerPluginCatalogCache('expand-host');
    await maker.input.enqueue('session', item());
    expect(invoke.mock.calls[2]).toEqual([
      'expand-host',
      'ghosts:composer-list',
      ['/project', { iconRefs: 1, knownIcons: [iconRef], omitIcons: true }],
    ]);
    expect((invoke.mock.calls[3]?.[2]?.[1] as QueuedRemoteMessage).text).toBe('$art cat');

    enabled = true;
    vi.advanceTimersByTime(COMPOSER_COMMAND_CACHE_TTL_MS + 1);
    await maker.input.enqueue('session', item());
    expect(invoke.mock.calls[4]).toEqual([
      'expand-host',
      'ghosts:composer-list',
      ['/project', { iconRefs: 1, knownIcons: [iconRef], omitIcons: true }],
    ]);
    expect((invoke.mock.calls[5]?.[2]?.[1] as QueuedRemoteMessage).text).toContain('mcp__cindy__ghost_call');
  });

  it('restores known icons after a plugins push without caching stale commands', async () => {
    setMobileAuthOwner('owner-inflight');
    const iconRef = 'c'.repeat(32);
    const iconDataUrl = 'data:image/png;base64,KNOWN';
    let resolveWarm!: (value: unknown) => void;
    let callNum = 0;
    const invoke = vi.fn((_device: string, channel: string, _args?: unknown[]) => {
      if (channel === 'ghosts:composer-list') {
        callNum += 1;
        if (callNum === 1) return Promise.resolve([{ ...plugin, iconRef, iconDataUrl }]);
        if (callNum === 2) {
          return new Promise((done) => { resolveWarm = done; });
        }
        return Promise.resolve([{ ...plugin, enabled: false }]);
      }
      return Promise.resolve({ accepted: true });
    });
    const maker = createMobileMakerTransport({ deviceId: 'race-host', invoke: invoke as RemoteInvoke });

    await maker.listComposerPlugins('/project');
    const inflight = maker.listComposerPlugins('/project');
    expect(invoke).toHaveBeenLastCalledWith('race-host', 'ghosts:composer-list', [
      '/project', { iconRefs: 1, knownIcons: [iconRef] },
    ]);
    invalidateComposerPluginCatalogCache('race-host');
    resolveWarm([{ ...plugin, iconRef }]);
    expect((await inflight)[0]?.iconDataUrl).toBe(iconDataUrl);

    await maker.input.enqueue('session', item());
    expect(callNum).toBe(3);
    expect((invoke.mock.calls.at(-1)?.[2]?.[1] as QueuedRemoteMessage).text).toBe('$art cat');
  });

  it.each([
    ['disconnect', resetComposerPluginConnection],
    ['revocation', evictComposerPluginCacheForDevice],
  ] as const)('rejects a late icon snapshot after %s', async (_event, invalidate) => {
    setMobileAuthOwner('owner-late-icons');
    const deviceId = 'late-icon-host';
    const iconRef = 'd'.repeat(32);
    const iconDataUrl = 'data:image/png;base64,KNOWN';
    let resolveWarm!: (value: unknown) => void;
    const invoke = vi.fn()
      .mockResolvedValueOnce([{ ...plugin, iconRef, iconDataUrl }])
      .mockImplementationOnce(() => new Promise((done) => { resolveWarm = done; }));
    const maker = createMobileMakerTransport({ deviceId, invoke: invoke as RemoteInvoke });
    await maker.listComposerPlugins('/project');
    const inflight = maker.listComposerPlugins('/project');
    invalidate(deviceId);
    resolveWarm([{ ...plugin, iconRef }]);
    await expect(inflight).rejects.toThrow('Plugin catalog read superseded');
  });
});
