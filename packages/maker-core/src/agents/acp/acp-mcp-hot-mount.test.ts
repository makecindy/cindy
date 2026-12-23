import { describe, expect, it, vi } from 'vitest';
import type { AcpLineTransport, AcpTransportClosed } from './line-transport.js';
import { ACP_SET_MCP_SERVERS_METHOD, type AcpMcpServer, type AcpRecord } from './protocol.js';
import { openAcpSession, type AcpMcpSyncResolution } from './session.js';

function createFakeAcpAgent(opts: {
  mcpHotReload?: boolean;
  cindyMcpHotReload?: boolean;
  resume?: boolean;
  loadSession?: boolean;
  failSetMcpServers?: boolean;
}) {
  const sent: Array<{ id?: number | string; method?: string; params?: unknown }> = [];
  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(info: AcpTransportClosed) => void>();
  let closed = false;

  const respond = (id: number | string, result: unknown) => {
    const line = JSON.stringify({ jsonrpc: '2.0', id, result });
    for (const listener of lineListeners) listener(line);
  };
  const respondError = (id: number | string, code: number, message: string) => {
    const line = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
    for (const listener of lineListeners) listener(line);
  };

  const transport: AcpLineTransport = {
    write(line: string) {
      const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: unknown };
      sent.push(msg);
      if (msg.id === undefined) return;
      if (msg.method === 'initialize') {
        respond(msg.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: opts.loadSession === true,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            mcpCapabilities: { http: true, sse: true },
            sessionCapabilities: {
              ...(opts.resume ? { resume: {} } : {}),
            },
          },
          authMethods: [],
          _meta: {
            ...(opts.mcpHotReload ? { mcpHotReload: { supported: true } } : {}),
            ...(opts.cindyMcpHotReload ? { cindy: { mcpHotReload: { supported: true } } } : {}),
          },
        });
        return;
      }
      if (msg.method === 'session/new') {
        respond(msg.id, { sessionId: 'acp-sess-1', configOptions: [] });
        return;
      }
      if (msg.method === ACP_SET_MCP_SERVERS_METHOD) {
        if (opts.failSetMcpServers) {
          respondError(msg.id, -32601, 'Method not found');
        } else {
          respond(msg.id, { ok: true });
        }
        return;
      }
      respond(msg.id, {});
    },
    onLine(listener) {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener({ reason: 'closed-by-client' });
    },
  };

  return { transport, sent };
}

describe('ACP session MCP hot-mount', () => {
  const helperServer: AcpMcpServer = {
    type: 'http',
    name: 'cindy_helper',
    url: 'http://127.0.0.1:4100/mcp/cindy_helper',
    headers: [{ name: 'Authorization', value: 'Bearer t1' }],
  };
  const slackServer: AcpMcpServer = {
    type: 'http',
    name: 'cindy_slack',
    url: 'http://127.0.0.1:4100/mcp/cindy_slack',
    headers: [{ name: 'Authorization', value: 'Bearer t1' }],
  };

  it('returns unchanged without recycling when standard ACP v1 servers have not changed', async () => {
    const fake = createFakeAcpAgent({ resume: true });
    const discard = vi.fn();
    const commit = vi.fn();
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: [helperServer],
      resolveMcpServers: async (): Promise<AcpMcpSyncResolution> => ({
        servers: [{ ...helperServer, url: 'http://127.0.0.1:4999/mcp/cindy_helper' }],
        commit,
        discard,
      }),
    });

    await expect(session.syncMcpServers()).resolves.toEqual({ status: 'unchanged' });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    await session.close();
  });

  it('returns requires-recycle for resumable ACP v1 when servers change, and unsupported when non-resumable', async () => {
    const resumableFake = createFakeAcpAgent({ resume: true });
    const resumableSession = await openAcpSession({
      transport: resumableFake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: [helperServer],
      resolveMcpServers: async () => ({
        servers: [helperServer, slackServer],
        commit: vi.fn(),
        discard: vi.fn(),
      }),
    });
    await expect(resumableSession.syncMcpServers()).resolves.toEqual({ status: 'requires-recycle' });
    await resumableSession.close();

    const nonResumableFake = createFakeAcpAgent({ resume: false, loadSession: false });
    const nonResumableSession = await openAcpSession({
      transport: nonResumableFake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: [helperServer],
      resolveMcpServers: async () => ({
        servers: [helperServer, slackServer],
        commit: vi.fn(),
        discard: vi.fn(),
      }),
    });
    await expect(nonResumableSession.syncMcpServers()).resolves.toEqual({ status: 'unsupported' });
    await nonResumableSession.close();
  });

  it.each([
    { label: '_meta.mcpHotReload', flag: { mcpHotReload: true } },
    { label: '_meta.cindy.mcpHotReload', flag: { cindyMcpHotReload: true } },
  ])('hot-mounts natively via _session/set_mcp_servers when future ACP harness advertises $label', async ({ flag }) => {
    const fake = createFakeAcpAgent({ ...flag, resume: true });
    const commits: number[] = [];
    const discards: number[] = [];
    const vendorPatches: Record<string, unknown>[] = [];
    let currentServers: AcpMcpServer[] = [helperServer];

    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: currentServers,
      onVendorOptionsChange: (patch) => vendorPatches.push(patch),
      resolveMcpServers: async (previewOnly) => ({
        servers: currentServers,
        commit: () => commits.push(previewOnly ? 0 : 1),
        discard: () => discards.push(previewOnly ? 0 : 1),
      }),
    });

    expect(session.hasAcceptedMcpServer('cindy_slack')).toBe(false);
    currentServers = [helperServer, slackServer];
    const result = await session.syncMcpServers();
    expect(result).toEqual({
      status: 'synced',
      added: ['cindy_slack'],
      removed: [],
      updated: [],
    });
    expect(session.hasAcceptedMcpServer('cindy_slack')).toBe(true);
    expect(commits).toEqual([1]);
    expect(discards).toEqual([0]);
    expect(vendorPatches).toContainEqual({ cindyRuntimeMcpServerNames: ['cindy_helper', 'cindy_slack'] });

    const rpc = fake.sent.find((msg) => msg.method === ACP_SET_MCP_SERVERS_METHOD);
    expect(rpc?.params as AcpRecord).toEqual({
      sessionId: 'acp-sess-1',
      mcpServers: [helperServer, slackServer],
    });
    await session.close();
  });

  it('keeps the internal display name out of the native hot-reload request', async () => {
    const fake = createFakeAcpAgent({ mcpHotReload: true, resume: true });
    const labelledHelper: AcpMcpServer = { ...helperServer, displayName: 'Cindy 助手' };
    let currentServers: AcpMcpServer[] = [labelledHelper];

    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: currentServers,
      resolveMcpServers: async () => ({
        servers: currentServers,
        commit: vi.fn(),
        discard: vi.fn(),
      }),
    });

    currentServers = [labelledHelper, { ...slackServer, displayName: 'Slack 助手' }];
    await expect(session.syncMcpServers()).resolves.toMatchObject({ status: 'synced' });

    const rpc = fake.sent.find((msg) => msg.method === ACP_SET_MCP_SERVERS_METHOD);
    const params = rpc?.params as AcpRecord;
    expect((params.mcpServers as AcpMcpServer[]).map((server) => [server.name, server.displayName])).toEqual([
      ['cindy_helper', undefined],
      ['cindy_slack', undefined],
    ]);
    await session.close();
  });

  it('falls back to requires-recycle when native _session/set_mcp_servers RPC fails on a resumable harness', async () => {
    const fake = createFakeAcpAgent({ mcpHotReload: true, resume: true, failSetMcpServers: true });
    const commit = vi.fn();
    const discard = vi.fn();
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: [helperServer],
      resolveMcpServers: async () => ({
        servers: [helperServer, slackServer],
        commit,
        discard,
      }),
    });

    await expect(session.syncMcpServers()).resolves.toEqual({ status: 'requires-recycle' });
    expect(commit).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(2);
    expect(session.hasAcceptedMcpServer('cindy_slack')).toBe(false);
    await session.close();
  });

  it('returns unchanged without recycling when a live resolve matches the already mounted MCP set', async () => {
    const fake = createFakeAcpAgent({ mcpHotReload: true, resume: true });
    const commit = vi.fn();
    const discard = vi.fn();
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: [helperServer],
      resolveMcpServers: async (previewOnly) => ({
        servers: previewOnly ? [helperServer, slackServer] : [helperServer],
        commit,
        discard,
      }),
    });

    await expect(session.syncMcpServers()).resolves.toEqual({ status: 'unchanged' });
    expect(commit).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(2);
    expect(fake.sent.filter((msg) => msg.method === ACP_SET_MCP_SERVERS_METHOD)).toHaveLength(0);
    await session.close();
  });

  it('discards the candidate registration and returns unsupported when native hot-reload fails on a non-resumable harness', async () => {
    const fake = createFakeAcpAgent({ mcpHotReload: true, resume: false, loadSession: false, failSetMcpServers: true });
    const commit = vi.fn();
    const discard = vi.fn();
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/repo',
      clientInfo: { name: 'cindy-test', version: '1.0.0' },
      mcpServers: [helperServer],
      resolveMcpServers: async () => ({
        servers: [helperServer, slackServer],
        commit,
        discard,
      }),
    });

    await expect(session.syncMcpServers()).resolves.toEqual({ status: 'unsupported' });
    expect(commit).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(2);
    expect(session.hasAcceptedMcpServer('cindy_helper')).toBe(true);
    expect(session.hasAcceptedMcpServer('cindy_slack')).toBe(false);
    await session.close();
  });
});
