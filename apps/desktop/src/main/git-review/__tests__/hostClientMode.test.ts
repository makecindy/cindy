import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (...args: unknown[]) => unknown;
const ipc = vi.hoisted(() => {
  const handlers = new Map<string, Listener>();
  const handle = (channel: string, listener: Listener) => { handlers.set(channel, listener); };
  const ipcMain: Record<string, unknown> = { handle, removeHandler: (channel: string) => { handlers.delete(channel); } };
  return { handlers, handle, ipcMain };
});
vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent-cindy-test-profile', isPackaged: true, getVersion: () => '0.0.0' },
  ipcMain: ipc.ipcMain,
  shell: { openPath: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
}));
const trust = vi.hoisted(() => ({ senders: new WeakSet<object>(), checked: [] as object[] }));
vi.mock('../../security/trustedAppRenderer.js', async () => {
  const { throwIpcError } = await import('../../utils/ipcValidate.js');
  return {
    assertTrustedAppRendererEvent: (event: { sender: object }) => {
      trust.checked.push(event.sender);
      if (!trust.senders.has(event.sender)) throwIpcError('PERMISSION_DENIED', '此操作只能从 Cindy 主页面发起');
    },
  };
});

import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { claimProxiedChannels } from '../../host-delegation';
import { createHostIpcProxy, registerHostIpcProxies } from '../../host-ipc-proxy';
import { GIT_REVIEW_HOST_CLIENT_UNSUPPORTED, GIT_REVIEW_INVOKE, registerGitReviewIpc } from '../ipc';

const READS = HOST_IPC_FAMILIES['git-review'];
const ALL_CHANNELS = Object.values(GIT_REVIEW_INVOKE).sort();
const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 1 };

function fakeHost(offered: ReadonlyMap<string, string>) {
  const calls: Array<{ path: string; contract: string | undefined; body: { args: unknown[] } }> = [];
  const fetch = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const path = new URL(url).pathname;
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/control/attachment') return reply({ protocol: 1, instanceId: 'host-a', ready: true });
    if (path === '/control/ipc-manifest') {
      return reply({ protocol: 1, instanceId: 'host-a', entries: [...offered].map(([channel, fingerprint]) => ({ channel, fingerprint })) });
    }
    if (path === '/api/auth/state') return reply({ ...OWNER, canEnterApp: true });
    calls.push({ path, contract: init.headers['x-cindy-ipc-contract'], body: JSON.parse(init.body) });
    return reply({ ok: true, result: { forwarded: path } });
  });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: 'host-a', fetch: fetch as unknown as typeof globalThis.fetch,
    readOwner: () => ({ ...OWNER, canEnterApp: true }),
    applyAuthState: () => {},
    log: () => {},
  });
  return { calls, proxy };
}

function attachClientMode(offered: ReadonlyMap<string, string>) {
  const host = fakeHost(offered);
  const admit = () => {};
  const routes = registerHostIpcProxies({
    ipcMain: ipc.ipcMain as never,
    entries: READS,
    proxy: host.proxy,
    admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
  });
  claimProxiedChannels(ipc.ipcMain, () => {}, routes);
  registerGitReviewIpc({ hostClientMode: true });
  return host;
}

function trustedSender() {
  const sender = new EventEmitter();
  trust.senders.add(sender);
  return sender;
}

const invoke = (channel: string, payload: unknown, sender: object = trustedSender()) =>
  Promise.resolve().then(() => ipc.handlers.get(channel)!({ sender }, payload));

beforeEach(() => {
  ipc.handlers.clear();
  trust.checked.length = 0;
  ipc.ipcMain.handle = ipc.handle;
  delete ipc.ipcMain.__originalHandle;
});

describe('git review in Host client mode', () => {
  it('declares exactly the eight panel reads and leaves the twelve other channels to the local gate', () => {
    expect(READS.map(entry => entry.channel).sort()).toEqual([
      GIT_REVIEW_INVOKE.BRANCH_DIFF, GIT_REVIEW_INVOKE.COMMIT_DIFF, GIT_REVIEW_INVOKE.COMMITS, GIT_REVIEW_INVOKE.FILE_DIFF,
      GIT_REVIEW_INVOKE.GET, GIT_REVIEW_INVOKE.IMAGE_PREVIEW, GIT_REVIEW_INVOKE.MARKDOWN_PREVIEW, GIT_REVIEW_INVOKE.SUMMARY,
    ]);
    expect([...READS.map(entry => entry.channel), ...GIT_REVIEW_HOST_CLIENT_UNSUPPORTED].sort()).toEqual(ALL_CHANNELS);
    expect(GIT_REVIEW_HOST_CLIENT_UNSUPPORTED).toHaveLength(12);
  });

  it('forwards every read to a Host that offers the family and never runs the local reader', async () => {
    const host = attachClientMode(new Map(READS.map(entry => [entry.channel, hostIpcFingerprint(entry)])));
    expect([...ipc.handlers.keys()].filter(channel => channel.startsWith('git-review:')).sort()).toEqual(ALL_CHANNELS);
    for (const entry of READS) {
      await expect(invoke(entry.channel, { sessionId: 'session-1' })).resolves.toEqual({ forwarded: expect.any(String) });
    }
    expect(host.calls.map(call => call.contract)).toEqual(READS.map(entry => hostIpcFingerprint(entry)));
    expect(host.calls.map(call => call.body.args)).toEqual(READS.map(() => [{ sessionId: 'session-1' }]));
  });

  it('answers UNSUPPORTED_CAPABILITY for a read the Host does not offer, without a request', async () => {
    const host = attachClientMode(new Map());
    for (const entry of READS) {
      await expect(invoke(entry.channel, { sessionId: 'session-1' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(host.calls).toEqual([]);
  });

  it('refuses the open-file, stage, discard, commit and push channels before any git or database work', async () => {
    const host = attachClientMode(new Map(READS.map(entry => [entry.channel, hostIpcFingerprint(entry)])));
    for (const channel of GIT_REVIEW_HOST_CLIENT_UNSUPPORTED) {
      await expect(invoke(channel, { sessionId: 'session-1', message: 'x', targets: [] }))
        .rejects.toThrow(`[UNSUPPORTED_CAPABILITY] Capability ${channel} is not supported in host client mode`);
    }
    expect(host.calls).toEqual([]);
  });

  it('rejects the twelve refused channels from an untrusted frame with the shared sender check', async () => {
    const host = attachClientMode(new Map(READS.map(entry => [entry.channel, hostIpcFingerprint(entry)])));
    for (const channel of GIT_REVIEW_HOST_CLIENT_UNSUPPORTED) {
      const untrusted = new EventEmitter();
      await expect(invoke(channel, { sessionId: 'session-1' }, untrusted)).rejects.toThrow(/^\[PERMISSION_DENIED\]/);
      expect(trust.checked.at(-1)).toBe(untrusted);
    }
    expect(trust.checked).toHaveLength(GIT_REVIEW_HOST_CLIENT_UNSUPPORTED.length);
    expect(host.calls).toEqual([]);
  });

  it('keeps every channel on the local handler in direct mode', async () => {
    registerGitReviewIpc();
    expect([...ipc.handlers.keys()].filter(channel => channel.startsWith('git-review:')).sort()).toEqual(ALL_CHANNELS);
    await expect(invoke(GIT_REVIEW_INVOKE.GET, {})).rejects.toThrow(/\[INVALID_PARAMS\]/);
    await expect(invoke(GIT_REVIEW_INVOKE.STAGE_FILE, {})).rejects.toThrow(/\[INVALID_PARAMS\]/);
  });
});
