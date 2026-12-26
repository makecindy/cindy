import { createHash } from 'node:crypto';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { McpAppController } from '@cindy/maker-shared/mcp-app-controller';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { McpAppDocument, McpAppSandboxView } from '../../../shared/mcpApps.js';
import { MCP_APP_CINDY_CHAT_MESSAGE_LINKS, MCP_APP_CINDY_LINKS } from '../../../shared/mcpApps.js';
import { parseMcpAppCindyLink } from '../cindyLinks.js';
import { handleMcpAppOperation } from '../operations.js';
import type { McpAppsHost } from '../host.js';
import { createOrcaCatalogAuthority } from '../../device-link/orcaCatalogAuthority.js';
const state = vi.hoisted(() => ({
  next: 0,
  mounts: new Map<string, { caller: string; document: McpAppDocument; frame: (raw: unknown) => Promise<unknown>; dispose: () => void }>(),
}));
vi.mock('../sandboxProtocol.js', async (original) => ({
  assertMcpAppCarrierLive: (await original<typeof import('../sandboxProtocol.js')>()).assertMcpAppCarrierLive,
  mountRemoteAppDocument(document: McpAppDocument, caller: string, invoke: (raw: unknown, assertDisplayCurrent: () => void) => Promise<unknown>, dispose: () => void) {
    const id = `local-${++state.next}`;
    const assertDisplayCurrent = () => {
      if (!state.mounts.has(id)) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    };
    state.mounts.set(id, { caller, document, frame: (raw) => invoke(raw, assertDisplayCurrent), dispose });
    return id;
  },
  assertMcpAppDocumentCaller(id: string, caller: string) {
    if (state.mounts.get(id)?.caller !== caller) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
  },
  unmountRemoteAppDocument(id: string, caller: string) {
    const entry = state.mounts.get(id);
    if (entry?.caller !== caller) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    state.mounts.delete(id);
    entry.dispose();
  },
}));
import { MCP_APPS_MAX_REMOTE_BYTES } from '../protocol.js';
import type { McpAppDisplayOptions } from '../sandboxProtocol.js';
import { RemoteMcpAppViews } from '../remoteViews.js';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc.js';
const document = { viewId: 'remote-view', html: '<p>Private server-authored App</p>',
  csp: "default-src 'none'; connect-src https://private-app.example.invalid", prefersBorder: true,
  policy: { connectDomains: ['https://private-app.example.invalid'] } };
const linkSource = ts.createSourceFile('index.ts', readFileSync(new URL('../../device-link/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const closeCode = ts.transpileModule(linkSource.statements.filter((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && ['getRemoteLinkCloseEpoch', 'closeRemoteLink', 'onRemoteLinkClosed', 'notifyRemoteLinkClosed'].includes(node.name?.text ?? ''))
  .map((node) => node.getText(linkSource).replace(/^export /, '')).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
function linkFixture(): {
  closeEpoch: (device: string) => number;
  close: (device: string) => void;
  onClose: (device: string, listener: () => void) => () => void;
  closeLink: ReturnType<typeof vi.fn>;
  stopFilePeers: ReturnType<typeof vi.fn>;
} {
  const closeLink = vi.fn();
  const stopFilePeers = vi.fn();
  const deps = {
    openLinkCloseEpochs: new Map<string, number>(), openLinkInFlight: new Map(),
    orcaCatalogAuthority: createOrcaCatalogAuthority({ readClient: () => null, targetAllowed: () => false }),
    remoteLinkCloseListeners: new Map<string, Set<() => void>>(),
    invalidatePluginOauth: vi.fn(), transportTimeoutReopen: { cancel: vi.fn() },
    invalidateProviderMetadataContinuity: vi.fn(),
    cancelSubscriptionReplay: vi.fn(), linkedShareUpgrade: null, client: { closeLink }, stopFilePeers,
    daemonOutboundLinks: new Set<string>(), isDelegatedToLiveDaemon: () => false,
    closeOutboundLinkViaRemoteDaemon: vi.fn(),
    refreshRemoteStatus: vi.fn(), broadcast: vi.fn(), DEVICE_LINK_PUSH,
  };
  const api = new Function(...Object.keys(deps), closeCode +
    '; return { closeEpoch: getRemoteLinkCloseEpoch, close: closeRemoteLink, onClose: onRemoteLinkClosed };')(...Object.values(deps));
  return { ...api, closeLink, stopFilePeers };
}
function fixture(cindyLinks?: ConstructorParameters<typeof RemoteMcpAppViews>[0]['cindyLinks']) {
  let owner: object | undefined = {};
  const link = linkFixture();
  const invoke = vi.fn<ConstructorParameters<typeof RemoteMcpAppViews>[0]['invoke']>(async (_device, _session, input, preSend) => {
    preSend();
    if (input.op === 'open') return document;
    if (input.op === 'poll') return [];
    return {};
  });
  const openLink = vi.fn(async () => {});
  const released = vi.fn();
  const views = new RemoteMcpAppViews({ released, owner: () => owner, closeEpoch: link.closeEpoch, invoke, openLink, cindyLinks });
  const control = (input: Record<string, unknown>, caller = 'renderer:1', device = 'device-a', session = 'task') =>
    views.control(caller, device, session, input);
  const open = async () => await control({ op: 'open', clientId: 'card', openId: 'attempt', context: {} }) as McpAppSandboxView;
  return { invoke, openLink, views, control, open, link, released, changeOwner: () => { owner = {}; } };
}
beforeEach(() => { state.mounts.clear(); state.next = 0; });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Main-bound remote MCP App Views', () => {
  it('streams granted remote plugin files by range through the remote View', async () => {
    const f = fixture();
    const block = 192 * 1024;
    const bytes = Buffer.from(Array.from({ length: block + 10 }, (_, index) => index % 251));
    const token = '00000000-0000-4000-8000-000000000001';
    const link = { type: 'resource_link', uri: 'library:a.png', name: 'a', _meta: { 'cindy/file': {
      url: `cindy-mcp-app://remote-view-view/__cindy/files/${token}`, mimeType: 'image/png', size: bytes.length } } };
    f.invoke.mockImplementation(async (_device, _session, input, preSend) => {
      preSend();
      if (input.op === 'open') return { ...document, files: 1 };
      if (input.op === 'poll') return [{ seq: 1, message: { jsonrpc: '2.0', id: 2, result: { content: [link] } } }];
      if (input.op === 'file-read') {
        const offset = input.offset as number;
        return { offset, size: bytes.length, mimeType: 'image/png', data: bytes.subarray(offset, offset + block).toString('base64') };
      }
      return {};
    });
    const local = await f.open();
    expect(f.invoke.mock.calls[0][2]).toMatchObject({ op: 'open', files: 1 });
    const polled = await state.mounts.get(local.viewId)!.frame({ op: 'poll' });
    expect(JSON.stringify(polled)).toContain(`cindy-mcp-app://${local.viewId}-view/__cindy/files/${token}`);
    expect(JSON.stringify(polled)).not.toContain('remote-view-view');
    const ranged = await f.views.readFile(local.viewId, token, new Request('https://cindy.invalid/', { headers: { range: `bytes=${block - 8}-${block + 1}` } }));
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe(`bytes ${block - 8}-${block + 1}/${bytes.length}`);
    expect(Buffer.from(await ranged.arrayBuffer()).equals(bytes.subarray(block - 8, block + 2))).toBe(true);
    const whole = await f.views.readFile(local.viewId, token, new Request('https://cindy.invalid/'));
    expect(whole.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);
    expect(f.invoke.mock.calls.filter(call => call[2].op === 'file-read').every(call => call[2].viewId === 'remote-view')).toBe(true);
    expect((await f.views.readFile(local.viewId, token, new Request('https://cindy.invalid/', { headers: { range: 'bytes=999999-' } }))).status).toBe(416);
    expect((await f.views.readFile('local-unknown', token, new Request('https://cindy.invalid/'))).status).toBe(404);
  });

  it('preserves media type parameters for remote plugin files', async () => {
    const f = fixture();
    const body = Buffer.from('{"ok":true}');
    f.invoke.mockImplementation(async (_device, _session, input, preSend) => {
      preSend();
      if (input.op === 'open') return { ...document, files: 1 };
      if (input.op === 'file-read') {
        return { offset: 0, size: body.length, mimeType: 'application/json; charset=utf-8', data: body.toString('base64') };
      }
      return {};
    });
    const local = await f.open();
    const token = '00000000-0000-4000-8000-000000000001';
    const response = await f.views.readFile(local.viewId, token, new Request('https://cindy.invalid/'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  });

  it('serves an empty remote file for GET and HEAD while rejecting byte ranges', async () => {
    const f = fixture();
    f.invoke.mockImplementation(async (_device, _session, input, preSend) => {
      preSend();
      if (input.op === 'open') return { ...document, files: 1 };
      if (input.op === 'file-read') return { offset: 0, size: 0, mimeType: 'text/plain', data: '' };
      return {};
    });
    const local = await f.open();
    const token = '00000000-0000-4000-8000-000000000001';
    const read = (init: RequestInit) => f.views.readFile(local.viewId, token, new Request('https://cindy.invalid/', init));
    for (const method of ['GET', 'HEAD']) {
      const response = await read({ method });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe('0');
      expect(response.headers.get('content-type')).toBe('text/plain');
      expect((await response.arrayBuffer()).byteLength).toBe(0);
    }
    const range = await read({ headers: { range: 'bytes=0-' } });
    expect(range.status).toBe(416);
    expect(range.headers.get('content-range')).toBe('bytes */0');
  });

  it('keeps file URLs out of views whose executor did not grant files', async () => {
    const f = fixture();
    const local = await f.open();
    expect(f.views.hasFiles(local.viewId)).toBe(false);
    expect((await f.views.readFile(local.viewId, '00000000-0000-4000-8000-000000000001', new Request('https://cindy.invalid/'))).status).toBe(404);
    expect(f.invoke.mock.calls.some(call => call[2].op === 'file-read')).toBe(false);
  });

  it.each(['device-a', sharedTaskHostPeer('sharedTask', 'host')])('binds in-app link support to viewer %s', async deviceId => {
    const url = 'cindy://session/target';
    const open = vi.fn();
    const f = fixture({ open, parse: value => value === url ? { url, target: { type: 'session', id: 'target' } } : null });
    f.invoke.mockImplementation(async (_device, _session, input, preSend) => {
      preSend();
      return input.op === 'open-session' ? document : {};
    });
    const local = await f.control({ op: 'open-session', openId: 'attempt',
      context: { [MCP_APP_CINDY_LINKS]: true } }, 'renderer:1', deviceId) as McpAppSandboxView;
    const sameAccount = deviceId === 'device-a';
    const context = f.invoke.mock.lastCall?.[2].context as Record<string, unknown>;
    expect(context[MCP_APP_CINDY_LINKS]).toBe(sameAccount ? true : undefined);
    if (!sameAccount) return;
    const frame = state.mounts.get(local.viewId)!.frame;
    const action = { linkId: 'link', url };
    f.invoke.mockResolvedValueOnce([{ seq: 1, openLink: { id: action.linkId, url } }]);
    await frame({ op: 'poll' });
    f.invoke.mockResolvedValueOnce({ authorized: true, validForMs: 30_000 });
    await frame({ op: 'open-link', ...action });
    expect(open).toHaveBeenCalledExactlyOnceWith({ url, target: { type: 'session', id: 'target' } }, deviceId);
    expect(f.openLink).not.toHaveBeenCalled();
    await expect(frame({ op: 'open-link', ...action })).rejects.toThrow('MCP_APP_INVALID_LINK');
  });
  it.each(['device-a', sharedTaskHostPeer('sharedTask', 'host')])('forwards a primary page and its subsequent calls to %s', async deviceId => {
    const f = fixture();
    f.invoke.mockImplementation(async (_device, _session, input, preSend) => {
      preSend();
      if (input.op === 'open-session') return { ...document, readyWhen: 'document-load' };
      if (input.op === 'poll') return [];
      return {};
    });
    const opened = await f.control({ op: 'open-session', openId: 'attempt' }, 'renderer:1', deviceId, 'page') as McpAppSandboxView;
    expect(opened.readyWhen).toBe('document-load');
    expect(state.mounts.get(opened.viewId)?.document.readyWhen).toBe('document-load');
    expect(f.invoke).toHaveBeenCalledWith(deviceId, 'page', expect.objectContaining({ op: 'open-session' }), expect.any(Function), { noResultCache: true });
    await state.mounts.get(opened.viewId)!.frame({ op: 'message', message: { jsonrpc: '2.0', method: 'tools/list', id: 1 } });
    expect(f.invoke).toHaveBeenLastCalledWith(deviceId, 'page', expect.objectContaining({ op: 'message', viewId: document.viewId }), expect.any(Function), undefined);
    await expect(f.control({ op: 'teardown', viewId: opened.viewId }, 'renderer:1', 'other', 'page')).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    await f.control({ op: 'teardown', viewId: opened.viewId }, 'renderer:1', deviceId, 'page');
    expect(state.mounts.has(opened.viewId)).toBe(false);
  });

  it.each(['sleeping', 'in-flight failure', 'in-flight success'])(
    'never reconnects an explicitly closed View after a %s poll, including later frame calls and cleanup', async (stage) => {
      const f = fixture();
      const local = await f.open();
      const other = await f.control({ op: 'open', clientId: 'other' }, 'renderer:2', 'device-b') as McpAppSandboxView;
      const frame = state.mounts.get(local.viewId)!.frame;
      const otherFrame = state.mounts.get(other.viewId)!.frame;
      vi.useFakeTimers();
      let finish!: () => void;
      f.invoke.mockImplementationOnce(() => stage === 'sleeping'
        ? Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] temporary'))
        : new Promise((resolve, reject) => { finish = () => stage === 'in-flight success'
          ? resolve([]) : reject(new Error('[LINK_NOT_OPEN] link closed')); }));
      const failed = expect(frame({ op: 'poll' })).rejects.toThrow('MCP_APP_LINK_CLOSED');
      await vi.advanceTimersByTimeAsync(0);
      const notifiedEpoch = vi.fn(() => f.link.closeEpoch('device-a'));
      const otherNotified = vi.fn();
      f.link.onClose('device-a', notifiedEpoch);
      f.link.onClose('device-b', otherNotified);
      f.link.close('device-a');
      expect(notifiedEpoch).toHaveBeenCalledOnce();
      expect(notifiedEpoch).toHaveReturnedWith(1);
      expect(otherNotified).not.toHaveBeenCalled();
      if (stage !== 'sleeping') finish();
      const calls = f.invoke.mock.calls.length;
      await vi.advanceTimersByTimeAsync(35_000);
      await failed;
      await expect(frame({ op: 'poll' })).rejects.toThrow('MCP_APP_LINK_CLOSED');
      await expect(f.control({ op: 'context', viewId: local.viewId, context: {} })).rejects.toThrow('MCP_APP_LINK_CLOSED');
      await f.views.releaseCaller('renderer:1');
      expect(f.invoke.mock.calls).toHaveLength(calls);
      expect(state.mounts.has(local.viewId)).toBe(false);
      expect(await otherFrame({ op: 'poll' })).toEqual([]);
      expect(f.link.closeLink).toHaveBeenCalledExactlyOnceWith('device-a', 'user');
      expect(f.link.stopFilePeers).toHaveBeenCalledExactlyOnceWith('device-a');
      expect(await f.open()).toHaveProperty('transport', 'sandbox');
      await expect(frame({ op: 'poll' })).rejects.toThrow('MCP_APP_LINK_CLOSED');
    },
  );
  it('discards an open result received after explicit close without reconnecting for cleanup', async () => {
    const f = fixture();
    let finish!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const failed = expect(f.open()).rejects.toThrow('MCP_APP_LINK_CLOSED');
    f.link.close('device-a');
    finish(document);
    await failed;
    expect(state.mounts.size).toBe(0);
    expect(f.invoke).toHaveBeenCalledOnce();
  });
  it('tears down a completed remote open when its carrier was destroyed while awaiting the document', async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<typeof document>();
    let destroyed = false;
    const carrier = {
      contents: { isDestroyed: () => destroyed, isCrashed: () => false },
      frame: { detached: false },
    } as NonNullable<McpAppDisplayOptions['carrier']>;
    f.invoke.mockImplementationOnce(async (_device, _session, _input, preSend) => {
      preSend();
      entered.resolve();
      return reply.promise;
    });
    const failed = expect(f.views.control('renderer:1', 'device-a', 'task',
      { op: 'open', clientId: 'card' }, undefined, { carrier })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    await entered.promise;
    destroyed = true;
    reply.resolve(document);
    await failed;

    expect(state.mounts.size).toBe(0);
    expect(f.invoke.mock.calls.map(call => call[2].op)).toEqual(['open', 'teardown']);
    expect(f.invoke.mock.lastCall?.[2]).toMatchObject({ viewId: document.viewId });
    expect(f.released).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'renderer:1', 'device-a', 'pending');
  });
  it('rechecks the View generation at actual dispatch after it waited in the invoke queue', async () => {
    const f = fixture();
    const local = await f.open();
    const send = vi.fn();
    f.invoke.mockImplementationOnce(async (_device, _session, _input, preSend) => {
      f.link.close('device-a');
      preSend();
      send();
      return {};
    });
    await expect(state.mounts.get(local.viewId)!.frame({ op: 'message',
      message: { jsonrpc: '2.0', id: 1, method: 'ping' } })).rejects.toThrow('MCP_APP_LINK_CLOSED');
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    { op: 'message', viewId: 'remote-view', message: { jsonrpc: '2.0', id: 1, method: 'tools/call' } },
    { op: 'poll', viewId: 'remote-view' },
    { op: 'authorize-link', viewId: 'remote-view', linkId: 'link' },
    { op: 'link-result', viewId: 'remote-view', linkId: 'link', success: true },
    { op: 'open-link', viewId: 'remote-view', url: 'https://example.org' },
    { op: 'mount-remote', document },
  ])('denies top Renderer transport operations without sending them: %j', async (input) => {
    const f = fixture();
    await f.open();
    f.invoke.mockClear();
    await expect(f.control(input)).rejects.toThrow('MCP_APP_FRAME_REQUIRED');
    expect(f.invoke).not.toHaveBeenCalled();
  });
  it('keeps private documents in Main, exposes only UI metadata, and binds frame RPCs to Main-held IDs', async () => {
    const f = fixture();
    const local = await f.open();
    expect(local).toEqual({ viewId: 'local-1', transport: 'sandbox', prefersBorder: true });
    expect(f.invoke).toHaveBeenLastCalledWith('device-a', 'task', expect.objectContaining({ op: 'open' }), expect.any(Function), { noResultCache: true });
    expect(state.mounts.get(local.viewId)?.document).toEqual(document);
    const frame = state.mounts.get(local.viewId)!.frame;
    await frame({ op: 'poll' });
    expect(f.invoke).toHaveBeenLastCalledWith('device-a', 'task', expect.objectContaining({ op: 'poll' }), expect.any(Function), { noResultCache: true });
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'app-only' } };
    await frame({ op: 'message', viewId: 'forged', deviceId: 'forged', sessionId: 'forged', message });
    expect(f.invoke).toHaveBeenLastCalledWith('device-a', 'task',
      { op: 'message', viewId: 'remote-view', message }, expect.any(Function), undefined);
    await expect(frame({ op: 'open', clientId: 'forged' })).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    for (const [caller, device, session] of [
      ['renderer:2', 'device-a', 'task'], ['renderer:1', 'device-b', 'task'], ['renderer:1', 'device-a', 'other'],
    ]) await expect(f.control({ op: 'context', viewId: local.viewId, context: {} }, caller, device, session))
      .rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  });
  it('checks owner and the still-mounted View at the actual send and result boundaries', async () => {
    const f = fixture();
    const local = await f.open();
    const frame = state.mounts.get(local.viewId)!.frame;
    f.invoke.mockImplementationOnce(async (_device, _session, _input, preSend) => {
      f.changeOwner();
      preSend();
      return {};
    });
    await expect(frame({ op: 'message', message: { jsonrpc: '2.0', id: 1, method: 'tools/call' } }))
      .rejects.toThrow('MCP_APP_OWNER_CHANGED');
    await expect(frame({ op: 'poll' })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  });
  it('authorizes only a polled link immediately before opening the viewing computer browser', async () => {
    const f = fixture();
    const local = await f.open();
    const frame = state.mounts.get(local.viewId)!.frame;
    const link = { id: 'link', url: 'https://example.org/' };
    f.invoke.mockResolvedValueOnce([{ seq: 1, openLink: link }]);
    await frame({ op: 'poll' });
    await expect(frame({ op: 'open-link', linkId: 'link', url: 'https://forged.invalid' })).rejects.toThrow('MCP_APP_INVALID_LINK');
    await expect(frame({ op: 'open-link', linkId: 'link', url: link.url })).rejects.toThrow('MCP_APP_LINK_NOT_AUTHORIZED');
    expect(f.openLink).not.toHaveBeenCalled();
    await expect(frame({ op: 'open-link', linkId: 'link', url: link.url })).rejects.toThrow('MCP_APP_INVALID_LINK');
    f.invoke.mockResolvedValueOnce([{ seq: 2, openLink: link }]);
    await frame({ op: 'poll' });
    f.invoke.mockResolvedValueOnce({ authorized: true, validForMs: 30_000 });
    await frame({ op: 'open-link', linkId: 'link', url: link.url });
    expect(f.invoke).toHaveBeenLastCalledWith('device-a', 'task',
      { op: 'authorize-link', viewId: 'remote-view', linkId: 'link' }, expect.any(Function), undefined);
    expect(f.openLink).toHaveBeenCalledExactlyOnceWith(link.url);
    await frame({ op: 'link-result', linkId: 'link', success: true });
    await expect(frame({ op: 'open-link', linkId: 'link', url: link.url })).rejects.toThrow('MCP_APP_INVALID_LINK');
  });
  it('drops a link authorization returned after owner revocation without opening or replaying it', async () => {
    const f = fixture();
    const local = await f.open();
    const frame = state.mounts.get(local.viewId)!.frame;
    f.invoke.mockResolvedValueOnce([{ seq: 1, openLink: { id: 'link', url: 'https://example.org/' } }]);
    await frame({ op: 'poll' });
    f.invoke.mockImplementationOnce(async () => { f.changeOwner(); return { authorized: true, validForMs: 30_000 }; });
    await expect(frame({ op: 'open-link', linkId: 'link', url: 'https://example.org/' })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    expect(f.openLink).not.toHaveBeenCalled();
  });
  it('rejects an expired authorization response and never retries the browser action', async () => {
    let elapsed = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const f = fixture();
    const local = await f.open();
    const frame = state.mounts.get(local.viewId)!.frame;
    f.invoke.mockResolvedValueOnce([{ seq: 1, openLink: { id: 'link', url: 'https://example.org/' } }]);
    await frame({ op: 'poll' });
    f.invoke.mockImplementationOnce(async () => {
      elapsed = 30_000;
      return { authorized: true, validForMs: 30_000 };
    });
    await expect(frame({ op: 'open-link', linkId: 'link', url: 'https://example.org/' }))
      .rejects.toThrow('MCP_APP_LINK_NOT_AUTHORIZED');
    expect(f.openLink).not.toHaveBeenCalled();
    await expect(frame({ op: 'open-link', linkId: 'link', url: 'https://example.org/' }))
      .rejects.toThrow('MCP_APP_INVALID_LINK');
    expect(f.openLink).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
  it('retains the local frame during remote teardown and releases it once', async () => {
    const f = fixture();
    const local = await f.open();
    let finish!: (result: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const close = f.control({ op: 'teardown', viewId: local.viewId, alreadyNotified: true });
    expect(state.mounts.has(local.viewId)).toBe(true);
    finish({});
    await close;
    expect(state.mounts.has(local.viewId)).toBe(false);
    expect(f.invoke.mock.calls.filter((call) => call[2].op === 'teardown')).toHaveLength(1);
    expect(f.invoke).toHaveBeenLastCalledWith('device-a', 'task',
      { op: 'teardown', viewId: 'remote-view' }, expect.any(Function), undefined);
  });
  it('does not open a late authorized link while the retained frame is closing', async () => {
    const f = fixture();
    const local = await f.open();
    const frame = state.mounts.get(local.viewId)!.frame;
    f.invoke.mockResolvedValueOnce([{ seq: 1, openLink: { id: 'link', url: 'https://example.org/' } }]);
    await frame({ op: 'poll' });
    let authorize!: (result: unknown) => void;
    let finishClose!: (result: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((resolve) => { authorize = resolve; }));
    const late = frame({ op: 'open-link', linkId: 'link', url: 'https://example.org/' });
    f.invoke.mockImplementationOnce(() => new Promise((resolve) => { finishClose = resolve; }));
    const closing = f.control({ op: 'teardown', viewId: local.viewId });
    expect(state.mounts.has(local.viewId)).toBe(true);
    authorize({ authorized: true, validForMs: 30_000 });
    await expect(late).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    expect(f.openLink).not.toHaveBeenCalled();
    finishClose({});
    await closing;
  });
  it('namespaces pending opens and cancels late Views only for the exiting caller', async () => {
    const f = fixture();
    let finish!: (result: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = f.open();
    const rejected = expect(pending).rejects.toThrow('MCP_APP_OPEN_CANCELLED');
    const remoteOpenId = f.invoke.mock.calls[0][2].openId;
    expect(remoteOpenId).not.toBe('attempt');
    const other = await f.control({ op: 'open', clientId: 'other', openId: 'attempt' }, 'renderer:2') as McpAppSandboxView;
    await f.views.releaseCaller('renderer:1');
    finish(document);
    await rejected;
    expect(f.invoke).toHaveBeenCalledWith('device-a', 'task',
      { op: 'cancel-open', openId: remoteOpenId }, expect.any(Function), undefined);
    expect(state.mounts.has(other.viewId)).toBe(true);
    expect(state.mounts.size).toBe(1);
  });
  it('retries only the failing View read while another controller continues without interruption', async () => {
    const f = fixture();
    const local = await f.open();
    const other = await f.control({ op: 'open', clientId: 'card' }, 'renderer:2', 'device-b') as McpAppSandboxView;
    const frame = state.mounts.get(local.viewId)!.frame;
    const otherFrame = state.mounts.get(other.viewId)!.frame;
    vi.useFakeTimers();
    f.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] transport stalled'));
    const retrying = frame({ op: 'poll' });
    await vi.advanceTimersByTimeAsync(0);
    expect(await otherFrame({ op: 'poll' })).toEqual([]);
    expect(state.mounts.size).toBe(2);
    const calls = f.invoke.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(await retrying).toEqual([]);
    expect(f.invoke.mock.calls.slice(calls).map((call) => [call[0], call[2].op])).toEqual([['device-a', 'poll']]);
    expect(f.invoke.mock.calls.some((call) => ['teardown', 'cancel-open'].includes(String(call[2].op)))).toBe(false);
  });
  it('never replays App writes after a transport failure', async () => {
    const f = fixture();
    const local = await f.open();
    vi.useFakeTimers();
    f.invoke.mockClear();
    f.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] outcome unknown'));
    await expect(state.mounts.get(local.viewId)!.frame({ op: 'message',
      message: { jsonrpc: '2.0', id: 1, method: 'tools/call' } })).rejects.toThrow('outcome unknown');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.invoke).toHaveBeenCalledOnce();
  });
  it.each([
    ['MCP_APP_SERVER_CHANGED', true], ['DEVICE_LINK_TIMEOUT', false],
  ] as const)('returns local capacity while the remote cancellation request is still pending only for an ended open (%s)', async (reason, ended) => {
    const f = fixture();
    const pending: Array<(error: Error) => void> = [];
    let started!: () => void, failCancel!: (error: Error) => void;
    const cancelStarted = new Promise<void>(resolve => { started = resolve; });
    const cancelFinished = new Promise<void>((_resolve, reject) => { failCancel = reject; });
    f.invoke.mockImplementation(async (_device, _session, input) => {
      if (input.op === 'open') return new Promise((_resolve, reject) => pending.push(reject));
      if (input.op === 'cancel-open') { started(); await cancelFinished; }
      return {};
    });
    const controller = new McpAppController((_session, request) => f.control(request), 'task', 'card', vi.fn(), vi.fn(), vi.fn());
    const originalError = new Error(reason);
    let observedError: unknown;
    const first = controller.open({}).catch(error => { observedError = error; });
    const others = Array.from({ length: 15 }, () => expect(f.open()).rejects.toThrow(reason));
    await expect(f.open()).rejects.toThrow('MCP_APP_VIEW_LIMIT');
    pending[0](originalError);
    await cancelStarted;
    await new Promise<void>(resolve => setImmediate(resolve));
    const errorBeforeCleanup = observedError;
    const releasesBeforeCleanup = f.released.mock.calls.slice();
    failCancel(new Error('cancel transport failed'));
    await first;
    const firstReleases = f.released.mock.calls.slice();
    for (const reject of pending.slice(1)) reject(new Error(reason));
    await Promise.all(others);
    expect(errorBeforeCleanup).toBe(ended ? originalError : undefined);
    expect(observedError).toBe(originalError);
    const localRelease = [expect.any(Object), 'renderer:1', undefined, 'pending'];
    expect(releasesBeforeCleanup).toEqual(ended ? [localRelease] : []);
    expect(firstReleases).toEqual([localRelease]);
  });
  it('releases a rejected oversized remote document as one closed page', async () => {
    const f = fixture();
    f.invoke.mockResolvedValueOnce({ ...document, html: 'x'.repeat(MCP_APPS_MAX_REMOTE_BYTES) });
    await expect(f.open()).rejects.toThrow('MCP_APP_DOCUMENT_TOO_LARGE');
    expect(f.invoke.mock.calls.at(-1)?.[2]).toEqual({ op: 'teardown', viewId: document.viewId });
    expect(f.released).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'renderer:1', 'device-a', 'pending');
  });
  it('releases the caller pending-open quota immediately and discards each late View', async () => {
    const f = fixture();
    const finishes: Array<(result: unknown) => void> = [];
    f.invoke.mockImplementation(async (_device, _session, input, preSend) => {
      preSend();
      return input.op === 'open' ? new Promise((resolve) => finishes.push(resolve)) : {};
    });
    const pending = Array.from({ length: 16 }, () => expect(f.open()).rejects.toThrow('MCP_APP_OPEN_CANCELLED'));
    await expect(f.open()).rejects.toThrow('MCP_APP_VIEW_LIMIT');
    await f.views.releaseCaller('renderer:1');
    f.invoke.mockResolvedValueOnce(document);
    const mounted = await f.open();
    expect(mounted.transport).toBe('sandbox');
    finishes.forEach((finish) => finish(document));
    await Promise.all(pending);
    expect(state.mounts.size).toBe(1);
    expect(f.released.mock.calls).toEqual([
      ...Array(16).fill([expect.any(Object), 'renderer:1', undefined, 'pending']),
      ...Array(16).fill([expect.any(Object), 'renderer:1', 'device-a', undefined]),
    ]);
    f.released.mockClear();
    await f.control({ op: 'teardown', viewId: mounted.viewId });
    expect(f.released).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'renderer:1', 'device-a', 'mounted');
    f.invoke.mockResolvedValueOnce(document);
    const late = await f.open();
    await f.control({ op: 'teardown', viewId: late.viewId });
    expect(f.released).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls.at(-1)?.[2]).toEqual({ op: 'teardown', viewId: 'remote-view' });
  });
  it('ends a remote poll on plugin revocation before the View disappears', async () => {
    const f = fixture();
    const local = await f.open();
    vi.useFakeTimers();
    f.invoke.mockRejectedValueOnce(new Error('MCP_PLUGIN_UNAVAILABLE'))
      .mockRejectedValueOnce(new Error('MCP_APP_VIEW_UNAVAILABLE'));
    const failed = expect(state.mounts.get(local.viewId)!.frame({ op: 'poll' })).rejects.toThrow('MCP_PLUGIN_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(500);
    await failed;
    expect(f.invoke.mock.calls.filter(call => call[2].op === 'poll')).toHaveLength(1);
  });
  it('stops a failed read after its bounded retry window', async () => {
    const f = fixture();
    const local = await f.open();
    vi.useFakeTimers();
    f.invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] transport stalled'));
    const failed = expect(state.mounts.get(local.viewId)!.frame({ op: 'poll' })).rejects.toThrow('transport stalled');
    await vi.advanceTimersByTimeAsync(35_000);
    await failed;
    const calls = f.invoke.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.invoke.mock.calls).toHaveLength(calls);
  });
  it('does not send a sleeping read again after its caller is released', async () => {
    const f = fixture();
    const local = await f.open();
    vi.useFakeTimers();
    f.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] transport stalled'));
    const failed = expect(state.mounts.get(local.viewId)!.frame({ op: 'poll' })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(0);
    await f.views.releaseCaller('renderer:1');
    const polls = f.invoke.mock.calls.filter((call) => call[2].op === 'poll').length;
    await vi.advanceTimersByTimeAsync(500);
    await failed;
    expect(f.invoke.mock.calls.filter((call) => call[2].op === 'poll')).toHaveLength(polls);
    expect(state.mounts.size).toBe(0);
  });
});

it.each([undefined, { source: 'export class App {}' }, { source: 'sdk', addons: { 'cindy/view-state': { source: 'core', reactSource: 'react' } } }])('forwards optional executor SDK %j', async sdk => {
  const f = fixture();
  f.invoke.mockResolvedValueOnce({ ...document, ...(sdk ? { sdk } : {}) });
  const local = await f.open();
  expect(state.mounts.get(local.viewId)!.document.sdk).toEqual(sdk);
  await f.views.releaseCaller('renderer:1');
});

it.each([null, 4, {}, { source: 4 }])('drops malformed SDK metadata while opening the document: %j', async sdk => {
  const f = fixture();
  f.invoke.mockResolvedValueOnce({ ...document, sdk });
  const local = await f.open();
  expect(state.mounts.get(local.viewId)!.document.html).toBe(document.html);
  expect(state.mounts.get(local.viewId)!.document.sdk).toBeUndefined();
});
it('accepts SDK source without version metadata', async () => {
  const f = fixture();
  f.invoke.mockResolvedValueOnce({ ...document, sdk: { source: 'export class App {}' } });
  const local = await f.open();
  expect(state.mounts.get(local.viewId)!.document.sdk).toEqual({ source: 'export class App {}' });
});

it('revokes pending remote link authorization on a replacement handshake', async () => {
  const f = fixture();
  const local = await f.open();
  const frame = state.mounts.get(local.viewId)!.frame;
  const initialize = { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} };
  await frame({ op: 'message', message: initialize });
  const link = { id: 'link', url: 'https://example.org/' };
  f.invoke.mockResolvedValueOnce([{ seq: 1, generation: 0, openLink: link }]);
  await frame({ op: 'poll' });
  let authorize!: (result: unknown) => void;
  f.invoke.mockImplementationOnce(() => new Promise(resolve => { authorize = resolve; }));
  const late = frame({ op: 'open-link', linkId: link.id, url: link.url });
  const rejected = expect(late).rejects.toThrow('MCP_APP_DOCUMENT_CHANGED');
  await frame({ op: 'message', message: { ...initialize, id: 2 } });
  authorize({ authorized: true, validForMs: 30_000 });
  await rejected;
  expect(f.openLink).not.toHaveBeenCalled();
  const next = { id: 'next', url: 'https://example.org/next' };
  f.invoke.mockResolvedValueOnce([{ seq: 2, generation: 1, openLink: next }]);
  await frame({ op: 'poll' });
  f.invoke.mockResolvedValueOnce({ authorized: true, validForMs: 30_000 });
  await frame({ op: 'open-link', linkId: next.id, url: next.url });
  expect(f.openLink).toHaveBeenCalledExactlyOnceWith(next.url);
  await f.views.releaseCaller('renderer:1');
});

it('drops invalid addon metadata independently of the official SDK', async () => {
  const f = fixture();
  f.invoke.mockResolvedValueOnce({ ...document, sdk: { source: 'sdk', addons: { 'cindy/view-state': { source: 7 } } } });
  const local = await f.open();
  expect(state.mounts.get(local.viewId)!.document.sdk).toEqual({ source: 'sdk' });
});

it('restores a warm SDK reference from local bytes without putting hashes in host context', async () => {
  const f = fixture();
  const sdk = { source: 'export const App = 1;' };
  const hash = createHash('sha256').update(JSON.stringify([sdk.source, null, null])).digest('hex');
  f.invoke.mockResolvedValueOnce({ ...document, sdk });
  await f.open();
  f.invoke.mockResolvedValueOnce({ ...document, viewId: 'second-remote', sdkRef: hash });
  const second = await f.control({ op: 'open', clientId: 'card-2', context: { theme: 'light' } }) as McpAppSandboxView;
  const request = f.invoke.mock.calls.filter(call => call[2].op === 'open').at(-1)![2];
  expect(request.sdkCacheHashes).toEqual([hash]);
  expect(request.context).toEqual({ theme: 'light' });
  expect(state.mounts.get(second.viewId)!.document.sdk).toEqual(sdk);
  expect(state.mounts.get(second.viewId)!.document).not.toHaveProperty('sdkRef');
});

it('retires an unresolved SDK reference before a single source fallback and binds the replacement View', async () => {
  const f = fixture();
  const sdk = { source: 'export const App = 2;' };
  f.invoke.mockResolvedValueOnce({ ...document, viewId: 'unknown-ref', sdkRef: 'f'.repeat(64) })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ ...document, viewId: 'full-source', sdk });
  const local = await f.open();
  expect(f.invoke.mock.calls.map(call => call[2].op)).toEqual(['open', 'teardown', 'open']);
  expect(f.invoke.mock.calls[1][2]).toEqual({ op: 'teardown', viewId: 'unknown-ref' });
  expect(f.invoke.mock.calls[2][2].sdkCacheHashes).toEqual([]);
  const mounted = state.mounts.get(local.viewId)!;
  expect(mounted.document.sdk).toEqual(sdk);
  await mounted.frame({ op: 'poll' });
  expect(f.invoke.mock.calls.at(-1)![2].viewId).toBe('full-source');
  expect(f.released).not.toHaveBeenCalled();
  for (const reason of ['MCP_APP_SERVER_CHANGED', 'MCP_APP_TOOL_LIST_TOO_LARGE', 'MCP_APP_INVALID_PAGINATION', 'MCP_APP_CONNECTION_CLOSED']) {
    f.invoke.mockResolvedValueOnce({ ...document, sdkRef: 'f'.repeat(64) })
      .mockResolvedValueOnce({}).mockRejectedValueOnce(new Error(reason));
    await expect(f.open()).rejects.toThrow(reason);
    expect(f.released).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'renderer:1', 'device-a', 'pending');
    f.released.mockClear();
  }
  f.invoke.mockResolvedValueOnce({ ...document, sdkRef: 'f'.repeat(64) })
    .mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('connection lost'));
  await expect(f.open()).rejects.toThrow('connection lost');
  expect(f.released).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 'renderer:1', undefined, 'pending');
});

describe('remote chat-message link negotiation and mixed versions', () => {
  const [groupId, messageId, threadRootId] = [1, 2, 3].map(n => `12345678-1234-4234-8234-12345678903${n}`);
  const chatUrl = `cindy://chat-message/${groupId}/${messageId}?threadRootId=${threadRootId}`;
  const sessionUrl = 'cindy://session/target';

  it('advertises chat-message link support only for same-account capable viewers and opens authorized links', async () => {
    const open = vi.fn();
    const f = fixture({ open, parse: parseMcpAppCindyLink, chatMessage: true });
    f.invoke.mockImplementation(async (_device, _session, input, preSend) => {
      preSend();
      if (input.op === 'open' || input.op === 'open-session') return document;
      return {};
    });

    const local = await f.control({
      op: 'open',
      clientId: 'card',
      openId: 'same-account',
      context: { [MCP_APP_CINDY_CHAT_MESSAGE_LINKS]: true },
    }, 'renderer:1', 'device-a') as McpAppSandboxView;
    expect(f.invoke.mock.lastCall?.[2].context).toMatchObject({
      [MCP_APP_CINDY_LINKS]: true,
      [MCP_APP_CINDY_CHAT_MESSAGE_LINKS]: true,
    });

    const frame = state.mounts.get(local.viewId)!.frame;
    f.invoke.mockResolvedValueOnce([{ seq: 1, openLink: { id: 'msg-link', url: chatUrl } }]);
    await frame({ op: 'poll' });
    f.invoke.mockResolvedValueOnce({ authorized: true, validForMs: 30_000 });
    await frame({ op: 'open-link', linkId: 'msg-link', url: chatUrl });
    expect(open).toHaveBeenCalledExactlyOnceWith(
      { target: { type: 'chat-message', groupId, messageId, threadRootId }, url: chatUrl },
      'device-a',
    );
    expect(f.openLink).not.toHaveBeenCalled();

    const sharedPeer = sharedTaskHostPeer('sharedTask', 'host');
    await f.control({
      op: 'open-session',
      openId: 'shared-guest',
      context: { [MCP_APP_CINDY_LINKS]: true, [MCP_APP_CINDY_CHAT_MESSAGE_LINKS]: true },
    }, 'renderer:1', sharedPeer);
    const sharedContext = f.invoke.mock.lastCall?.[2].context as Record<string, unknown>;
    expect(sharedContext[MCP_APP_CINDY_LINKS]).toBeUndefined();
    expect(sharedContext[MCP_APP_CINDY_CHAT_MESSAGE_LINKS]).toBeUndefined();
  });

  it('prevents a new execution host from sending chat-message links to an older viewer without chat-message capability', async () => {
    const open = vi.fn();
    let registeredParser: ((url: string) => string | undefined) | undefined;
    const execHost = {
      open: vi.fn(async () => document),
      allowCindyLinks: vi.fn((_caller, _session, _viewId, parser: (url: string) => string | undefined) => {
        registeredParser = parser;
      }),
    } as unknown as McpAppsHost;
    const oldViewer = fixture({ open, parse: parseMcpAppCindyLink, chatMessage: false });
    oldViewer.invoke.mockImplementation(async (_device, sessionId, input, preSend) => {
      preSend();
      if (input.op === 'open') {
        return handleMcpAppOperation(execHost, 'device:old-viewer', sessionId, input, undefined, undefined, parseMcpAppCindyLink, true);
      }
      return {};
    });

    const local = await oldViewer.open();
    const sentContext = oldViewer.invoke.mock.calls[0][2].context as Record<string, unknown>;
    expect(sentContext[MCP_APP_CINDY_LINKS]).toBe(true);
    expect(sentContext[MCP_APP_CINDY_CHAT_MESSAGE_LINKS]).toBeUndefined();
    expect(registeredParser).toBeTypeOf('function');
    expect(registeredParser!(chatUrl)).toBeUndefined();
    expect(registeredParser!(sessionUrl)).toBe(sessionUrl);

    const frame = state.mounts.get(local.viewId)!.frame;
    oldViewer.invoke.mockResolvedValueOnce([{ seq: 1, openLink: { id: 'bad-link', url: chatUrl } }]);
    await expect(frame({ op: 'poll' })).rejects.toThrow('MCP_APP_INVALID_LINK');
  });
});
