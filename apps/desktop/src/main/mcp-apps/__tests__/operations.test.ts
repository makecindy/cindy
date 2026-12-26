import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MCP_APP_CINDY_CHAT_MESSAGE_LINKS, MCP_APP_CINDY_LINKS } from '../../../shared/mcpApps.js';
import { parseMcpAppCindyLink } from '../cindyLinks.js';
import { handleMcpAppOperation, handleMcpAppFrameOperation } from '../operations.js';
import type { McpAppsHost } from '../host.js';
import { MCP_APPS_MAX_BYTES } from '../protocol.js';
function fixture() {
  const document = { viewId: 'view', html: '<!doctype html><p>Private App content</p>',
    csp: "default-src 'none'; connect-src https://private-app.example.invalid", prefersBorder: true,
    policy: { connectDomains: ['https://private-app.example.invalid'] } };
  const api = {
    open: vi.fn<McpAppsHost['open']>(async () => document),
    openResource: vi.fn<McpAppsHost['openResource']>(async () => document),
    dispatch: vi.fn(),
    poll: vi.fn(async () => []),
    context: vi.fn(),
    teardown: vi.fn(),
    cancelOpen: vi.fn(),
    setSuspended: vi.fn(),
    waitForRetentionRelease: vi.fn(async () => true),
    displayMode: vi.fn(),
    linkResult: vi.fn(),
    authorizeLink: vi.fn(async () => ({ authorized: true, validForMs: 30_000 })),
    allowCindyLinks: vi.fn(),
  };
  const host = api as unknown as McpAppsHost;
  const local = {
    supply: vi.fn(),
    mount: vi.fn(() => 'mounted'),
    unmount: vi.fn(),
    assertCaller: vi.fn(),
    openLink: vi.fn(async () => {}),
  };
  return { host, api, local, document };
}
describe('task-bound MCP App operations', () => {
  it('keeps the full HTTPS message budget for a Cindy-capable local frame', async () => {
    const f = fixture();
    const viewId = '00000000-0000-4000-8000-000000000000';
    const message = { jsonrpc: '2.0', id: 1, method: 'ui/open-link',
      params: { url: 'https://example.invalid/', _meta: { padding: '' } } };
    const envelope = { op: 'message', viewId, message };
    message.params._meta.padding = 'x'.repeat(MCP_APPS_MAX_BYTES - Buffer.byteLength(JSON.stringify(envelope)));
    await expect(handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', viewId, { op: 'message', message },
      f.local.openLink, { parse: () => null, open: vi.fn() })).resolves.toEqual({});
    expect(f.api.dispatch).toHaveBeenCalledExactlyOnceWith('renderer:1', 'task', viewId, message);
  });
  it('binds every operation to the verified caller and exact task', async () => {
    const f = fixture();
    expect(
      await handleMcpAppOperation(
        f.host,
        'renderer:1',
        'task',
        { op: 'open', clientId: 'card', context: { theme: 'dark' } },
        f.local,
      ),
    ).toEqual({ viewId: 'view', transport: 'sandbox', prefersBorder: true });
    expect(f.api.open).toHaveBeenCalledWith('renderer:1', 'task', 'card', { theme: 'dark' }, undefined, undefined, false, false);
    expect(f.local.supply).toHaveBeenCalledWith(f.document, 'renderer:1', { theme: 'dark' });
    await handleMcpAppOperation(f.host, 'device:phone', 'task', {
      op: 'poll',
      viewId: 'view',
      after: 4,
    });
    expect(f.api.poll).toHaveBeenCalledWith('device:phone', 'task', 'view', 4);
    await handleMcpAppOperation(f.host, 'device:phone', 'task', {
      op: 'link-result',
      viewId: 'view',
      linkId: 'link',
      success: false,
    });
    expect(f.api.linkResult).toHaveBeenCalledWith('device:phone', 'task', 'view', 'link', false);
    await handleMcpAppOperation(f.host, 'device:phone', 'task', { op: 'cancel-open', openId: 'attempt' });
    expect(f.api.cancelOpen).toHaveBeenCalledWith('device:phone', 'task', 'attempt');
  });
  it('opens the primary page by Session identity and rejects caller-selected metadata', async () => {
    const f = fixture();
    const binding = { id: 'provider:editor', title: 'Editor', serverId: 'provider',
      serverRevision: 'rev', resourceUri: 'ui://provider/editor', readyWhen: 'document-load' as const, assertCurrent() {} };
    const document = { ...f.document, readyWhen: binding.readyWhen };
    f.api.openResource.mockResolvedValue(document);
    const resolve = vi.fn(async () => binding);
    const input = { op: 'open-session', context: { theme: 'dark' } };
    await expect(handleMcpAppOperation(f.host, 'renderer:1', 'task', input, f.local, resolve))
      .resolves.toEqual({ viewId: 'view', transport: 'sandbox', prefersBorder: true, readyWhen: 'document-load' });
    expect(resolve).toHaveBeenCalledExactlyOnceWith('task');
    expect(f.local.supply).toHaveBeenCalledWith(document, 'renderer:1', { theme: 'dark' });
    await expect(handleMcpAppOperation(f.host, 'device:phone', 'task', input, undefined, resolve))
      .resolves.toEqual(document);
    expect(f.api.openResource).toHaveBeenCalledTimes(2);
    expect(f.api.open).not.toHaveBeenCalled();
    for (const override of [{ source: { instanceId: 'impostor', viewId: 'editor' } }, { readyWhen: 'document-load' }])
      await expect(handleMcpAppOperation(f.host, 'renderer:1', 'task', { ...input, ...override }, f.local, resolve))
        .rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('keeps the complete document on the authenticated device transport for Mobile', async () => {
    const f = fixture();
    expect(await handleMcpAppOperation(f.host, 'device:phone', 'task', {
      op: 'open', clientId: 'card',
    })).toEqual(f.document);
    expect(f.api.open).toHaveBeenCalledWith('device:phone', 'task', 'card', {}, undefined, undefined, false, false);
    expect(f.local.supply).not.toHaveBeenCalled();
  });
  it('grants remote plugin files only to a same-account card open that asks for them', async () => {
    const f = fixture();
    const open = { op: 'open', clientId: 'card', files: 1 };
    await handleMcpAppOperation(f.host, 'device:guest', 'task', open);
    expect(f.api.open).toHaveBeenLastCalledWith('device:guest', 'task', 'card', {}, undefined, undefined, false, false);
    await handleMcpAppOperation(f.host, 'device:phone', 'task', open, undefined, undefined, undefined, true);
    expect(f.api.open).toHaveBeenLastCalledWith('device:phone', 'task', 'card', {}, undefined, undefined, false, true);
    await expect(handleMcpAppOperation(f.host, 'device:phone', 'task', { op: 'open-session', context: {}, files: 1 },
      undefined, async () => ({}) as never, undefined, true)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
  });
  it.each([
    { op: 'message', viewId: 'view', message: { jsonrpc: '2.0', id: 1, method: 'tools/call' } },
    { op: 'poll', viewId: 'view' },
    { op: 'link-result', viewId: 'view', linkId: 'link', success: true },
    { op: 'authorize-link', viewId: 'view', linkId: 'link' },
    { op: 'mount-remote', document: { viewId: 'view', html: '<p>forged</p>' } },
    { op: 'unmount-remote', viewId: 'view' },
    { op: 'open-link', viewId: 'view', url: 'https://example.org' },
  ])('rejects top-Renderer access to the App transport: %j', async (input) => {
    const f = fixture();
    await expect(handleMcpAppOperation(f.host, 'renderer:1', 'task', input, f.local))
      .rejects.toThrow('MCP_APP_FRAME_REQUIRED');
    Object.values(f.api).forEach((call) => expect(call).not.toHaveBeenCalled());
  });
  it('binds frame messages to the Main-held View and limits the channel to transport operations', async () => {
    const f = fixture();
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    await handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', 'view',
      { op: 'message', viewId: 'forged-view', sessionId: 'forged-task', message }, f.local.openLink);
    expect(f.api.dispatch).toHaveBeenCalledWith('renderer:1', 'task', 'view', message);
    await expect(handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', 'view',
      { op: 'open', clientId: 'other-card' }, f.local.openLink)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
    expect(f.api.open).not.toHaveBeenCalled();
  });
  it.each([
    { op: 'poll', viewId: 'view', after: -1 },
    { op: 'poll', viewId: 'view', after: 1.5 },
    { op: 'authorize-link', viewId: 'view', linkId: '' },
    { op: 'open', clientId: '' },
    { op: 'open', clientId: 'card', context: { theme: 'other' } },
    { op: 'teardown', viewId: 'view', alreadyNotified: 'true' },
    { op: 'context', viewId: 'view', context: { deviceCapabilities: { touch: 'yes' } } },
    { op: 'display-mode', viewId: 'view', mode: 'window' },
    { op: 'arbitrary-shell', command: 'echo' },
  ])('rejects malformed operations before reaching the Host: %j', async (raw) => {
    const f = fixture();
    await expect(handleMcpAppOperation(f.host, 'renderer:1', 'task', raw, f.local)).rejects.toThrow(
      'MCP_APP_INVALID_REQUEST',
    );
    Object.values(f.api).forEach((call) => expect(call).not.toHaveBeenCalled());
  });
  it('forbids remote requests from mounting HTML or opening links on the execution computer', async () => {
    const f = fixture();
    for (const raw of [
      { op: 'mount-remote', document: f.document },
      { op: 'unmount-remote', viewId: 'view' },
      { op: 'open-link', viewId: 'view', url: 'https://example.org' },
    ])
      await expect(handleMcpAppOperation(f.host, 'device:phone', 'task', raw)).rejects.toThrow(
        'MCP_APP_INVALID_REQUEST',
      );
  });
});

it('returns an SDK reference only when the viewer advertises its exact content hash', async () => {
  const f = fixture();
  const sdk = { source: 'export const App = 1;', addons: { 'cindy/view-state': { source: 'core-v1', reactSource: 'react-v1' } } };
  const hash = createHash('sha256').update(JSON.stringify([sdk.source, 'core-v1', 'react-v1'])).digest('hex');
  f.api.open.mockImplementation(async (_caller, _session, _card, _context, _openId, resolveSdkRef) => {
    const sdkRef = resolveSdkRef?.(sdk);
    return { ...f.document, ...(sdkRef ? { sdkRef } : { sdk }) };
  });
  const result = await handleMcpAppOperation(f.host, 'device:viewer', 'task', {
    op: 'open', clientId: 'card', context: { theme: 'dark' }, sdkCacheHashes: [hash],
  });
  expect(result).toEqual({ ...f.document, sdkRef: hash });
  expect(f.api.open).toHaveBeenCalledWith('device:viewer', 'task', 'card', { theme: 'dark' }, undefined, expect.any(Function), false, false);
  for (const hashes of [undefined, [], ['0'.repeat(64)]]) {
    await expect(handleMcpAppOperation(f.host, 'device:viewer', 'task', {
      op: 'open', clientId: 'card', sdkCacheHashes: hashes,
    })).resolves.toEqual({ ...f.document, sdk });
  }
});

it('resolves an offered page hash for remote cards only', async () => {
  const f = fixture();
  const hash = createHash('sha256').update('<p>page').digest('hex');
  const resolver = () => f.api.open.mock.calls.at(-1)![8] as ((html: string) => string | undefined) | undefined;
  await handleMcpAppOperation(f.host, 'device:viewer', 'task', { op: 'open', clientId: 'card', htmlCacheHashes: [hash] });
  expect(resolver()!('<p>page')).toBe(hash);
  expect(resolver()!('<p>changed')).toBeUndefined();
  for (const htmlCacheHashes of [undefined, []]) {
    await handleMcpAppOperation(f.host, 'device:viewer', 'task', { op: 'open', clientId: 'card', htmlCacheHashes });
    expect(resolver()).toBeUndefined();
  }
  await handleMcpAppOperation(f.host, 'renderer:1', 'task', { op: 'open', clientId: 'card', htmlCacheHashes: [hash] }, f.local);
  expect(resolver()).toBeUndefined();
  await expect(handleMcpAppOperation(f.host, 'device:viewer', 'task', { op: 'open', clientId: 'card', htmlCacheHashes: ['bad'] }))
    .rejects.toThrow('MCP_APP_INVALID_REQUEST');
});

it.each(['suspend', 'resume'])('only lets the local presenter control %s on its bound View', async op => {
  const f = fixture();
  await handleMcpAppOperation(f.host, 'renderer:1', 'task', { op, viewId: 'view' }, f.local);
  expect(f.api.setSuspended).toHaveBeenCalledExactlyOnceWith('renderer:1', 'task', 'view', op === 'suspend');
  await expect(handleMcpAppOperation(f.host, 'device:phone', 'task', { op, viewId: 'view' })).rejects.toThrow('MCP_APP_OWNER_ONLY');
  await expect(handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', 'view', { op, viewId: 'view' }, f.local.openLink)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
});

it('only lets the local presenter subscribe to an offscreen eviction', async () => {
  const f = fixture();
  const input = { op: 'wait-for-retention-release', viewId: 'view', offscreenSince: 1234, lastInteractionAt: 1200 };
  await expect(handleMcpAppOperation(f.host, 'renderer:1', 'task', input, f.local)).resolves.toBe(true);
  await expect(handleMcpAppOperation(f.host, 'device:phone', 'task', input)).rejects.toThrow('MCP_APP_OWNER_ONLY');
  await expect(handleMcpAppFrameOperation(f.host, 'renderer:1', 'task', 'view', input, f.local.openLink)).rejects.toThrow('MCP_APP_INVALID_REQUEST');
  expect(f.api.waitForRetentionRelease).toHaveBeenCalledExactlyOnceWith('renderer:1', 'task', 'view', 1234, undefined, 1200);
});

describe('remote chat-message link capability negotiation', () => {
  const [groupId, messageId, threadRootId] = [1, 2, 3].map(n => `12345678-1234-4234-8234-12345678902${n}`);
  const chatUrl = `cindy://chat-message/${groupId}/${messageId}?threadRootId=${threadRootId}`;
  const sessionUrl = 'cindy://session/target';
  const groupThreadUrl = `cindy://group-thread/${groupId}/${threadRootId}/${messageId}`;

  it('allows chat-message links for local views and strips internal capability keys from context', async () => {
    const f = fixture();
    await handleMcpAppOperation(
      f.host,
      'renderer:1',
      'task',
      { op: 'open', clientId: 'card', context: { theme: 'dark', [MCP_APP_CINDY_LINKS]: true, [MCP_APP_CINDY_CHAT_MESSAGE_LINKS]: true } },
      f.local,
      undefined,
      parseMcpAppCindyLink,
    );
    expect(f.api.open).toHaveBeenLastCalledWith('renderer:1', 'task', 'card', { theme: 'dark' }, undefined, undefined, false, false);
    const parser = f.api.allowCindyLinks.mock.calls.at(-1)![3] as (url: string) => string | undefined;
    expect(parser(chatUrl)).toBe(chatUrl);
    expect(parser(sessionUrl)).toBe(sessionUrl);
  });

  it('withholds chat-message links from older remote viewers that only advertise cindy/open-link', async () => {
    const f = fixture();
    await handleMcpAppOperation(
      f.host,
      'device:old-desktop',
      'task',
      { op: 'open', clientId: 'card', context: { theme: 'light', [MCP_APP_CINDY_LINKS]: true } },
      undefined,
      undefined,
      parseMcpAppCindyLink,
      true,
    );
    expect(f.api.open).toHaveBeenLastCalledWith('device:old-desktop', 'task', 'card', { theme: 'light' }, undefined, undefined, false, false);
    const parser = f.api.allowCindyLinks.mock.calls.at(-1)![3] as (url: string) => string | undefined;
    expect(parser(chatUrl)).toBeUndefined();
    expect(parser(sessionUrl)).toBe(sessionUrl);
    expect(parser(groupThreadUrl)).toBe(groupThreadUrl);
  });

  it('grants chat-message links only to same-account remote viewers that declare chat-message capability', async () => {
    const f = fixture();
    await handleMcpAppOperation(
      f.host,
      'device:new-desktop',
      'task',
      { op: 'open', clientId: 'card', context: { theme: 'dark', [MCP_APP_CINDY_LINKS]: true, [MCP_APP_CINDY_CHAT_MESSAGE_LINKS]: true } },
      undefined,
      undefined,
      parseMcpAppCindyLink,
      true,
    );
    expect(f.api.open).toHaveBeenLastCalledWith('device:new-desktop', 'task', 'card', { theme: 'dark' }, undefined, undefined, false, false);
    const sameAccountParser = f.api.allowCindyLinks.mock.calls.at(-1)![3] as (url: string) => string | undefined;
    expect(sameAccountParser(chatUrl)).toBe(chatUrl);
    expect(sameAccountParser(sessionUrl)).toBe(sessionUrl);

    f.api.allowCindyLinks.mockClear();
    await handleMcpAppOperation(
      f.host,
      'device:guest',
      'task',
      { op: 'open', clientId: 'card', context: { [MCP_APP_CINDY_LINKS]: true, [MCP_APP_CINDY_CHAT_MESSAGE_LINKS]: true } },
      undefined,
      undefined,
      parseMcpAppCindyLink,
      false,
    );
    const guestParser = f.api.allowCindyLinks.mock.calls.at(-1)![3] as (url: string) => string | undefined;
    expect(guestParser(chatUrl)).toBeUndefined();
  });
});
