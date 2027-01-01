import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../scheduler-host/pre-run-hook-windows.desktop.js', () => ({}));

type Listener = (...args: unknown[]) => unknown;
const ipc = vi.hoisted(() => {
  const handlers = new Map<string, Listener>();
  const handle = (channel: string, listener: Listener) => { handlers.set(channel, listener); };
  const ipcMain: Record<string, unknown> = { handle, removeHandler: (channel: string) => { handlers.delete(channel); } };
  return { handlers, handle, ipcMain };
});
vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent-cindy-test-profile', getAppPath: () => '/nonexistent-cindy-test-app', isPackaged: false, getVersion: () => '0.0.0' },
  ipcMain: ipc.ipcMain,
  shell: { openPath: vi.fn() },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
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
import { createHostClientOpenFile, GIT_REVIEW_OPEN_TARGET } from '../hostClientOpenFile';
import { GIT_REVIEW_HOST_CLIENT_UNSUPPORTED, GIT_REVIEW_INVOKE, registerGitReviewIpc } from '../ipc';

const FAMILY = HOST_IPC_FAMILIES['git-review'];
const V1_READS = FAMILY.filter(entry => entry.channel !== GIT_REVIEW_OPEN_TARGET && !entry.channel.endsWith(':v2'));
const V2_CHANNELS = FAMILY.filter(entry => entry.channel.endsWith(':v2'));
const OPEN_TARGET = FAMILY.find(entry => entry.channel === GIT_REVIEW_OPEN_TARGET)!;
const OPEN_TARGET_V2 = FAMILY.find(entry => entry.channel === `${GIT_REVIEW_OPEN_TARGET}:v2`)!;
const MULTI_REPO_WRITE_ENTRIES = [
  ...HOST_IPC_FAMILIES['worktree-automation-mount'].filter(entry => entry.channel.startsWith('git-review:') && entry.channel.endsWith(':v2')),
  ...HOST_IPC_FAMILIES['wave4-worker-lifecycle'].filter(
    entry => entry.channel.startsWith('git-review:') && (entry.channel.endsWith(':v3') || entry.channel === 'git-review:discard-hunk:v2' || entry.channel === 'git-review:push:v2'),
  ),
];
const ALL_CHANNELS = Object.values(GIT_REVIEW_INVOKE).sort();
const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
const OFFER_ALL = () => new Map(
  [...FAMILY, ...MULTI_REPO_WRITE_ENTRIES].map(entry => [entry.channel, hostIpcFingerprint(entry)]),
);

function fakeHost(offered: ReadonlyMap<string, string>, answer?: (path: string) => unknown) {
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
    return reply({ ok: true, result: answer ? answer(path) : { forwarded: path } });
  });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: 'host-a', fetch: fetch as unknown as typeof globalThis.fetch,
    readOwner: () => ({ ...OWNER, canEnterApp: true }),
    applyAuthState: () => {},
    log: () => {},
  });
  return { calls, proxy };
}

function attachClientMode(
  offered: ReadonlyMap<string, string>,
  open?: { answer: (path: string) => unknown; openPath: (target: string) => Promise<string>; readOwner?: () => typeof OWNER; windowGone?: () => boolean;
    isFile?: (target: string) => Promise<boolean>; },
) {
  const host = fakeHost(offered, open?.answer);
  const admit = () => {};
  const routes = registerHostIpcProxies({
    ipcMain: ipc.ipcMain as never,
    entries: FAMILY,
    proxy: host.proxy,
    admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
  });
  claimProxiedChannels(ipc.ipcMain, () => {}, routes);
  registerGitReviewIpc({
    hostClientMode: true,
    hostOpenFile: open && createHostClientOpenFile({
      proxy: () => host.proxy,
      readOwner: open.readOwner ?? (() => OWNER),
      boundaryPending: () => false,
      windowOf: () => ({ isDestroyed: () => open.windowGone?.() ?? false }),
      openPath: open.openPath,
      isFile: open.isFile,
    }),
  });
  return host;
}

function trustedSender() {
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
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
  it('declares the nine panel reads plus open-target and their v2 counterparts, opens files locally and leaves thirteen channels to the local gate', () => {
    expect(V1_READS.map(entry => entry.channel).sort()).toEqual([
      GIT_REVIEW_INVOKE.BRANCH_DIFF, GIT_REVIEW_INVOKE.COMMIT_DIFF, GIT_REVIEW_INVOKE.COMMITS, GIT_REVIEW_INVOKE.FILE_DIFF,
      GIT_REVIEW_INVOKE.GET, GIT_REVIEW_INVOKE.IMAGE_PREVIEW, GIT_REVIEW_INVOKE.MARKDOWN_PREVIEW, GIT_REVIEW_INVOKE.REPOS, GIT_REVIEW_INVOKE.SUMMARY,
    ]);
    expect(V2_CHANNELS.map(entry => entry.channel).sort()).toEqual([
      `${GIT_REVIEW_INVOKE.BRANCH_DIFF}:v2`, `${GIT_REVIEW_INVOKE.COMMIT_DIFF}:v2`, `${GIT_REVIEW_INVOKE.COMMITS}:v2`,
      `${GIT_REVIEW_INVOKE.FILE_DIFF}:v2`, `${GIT_REVIEW_INVOKE.GET}:v2`, `${GIT_REVIEW_INVOKE.IMAGE_PREVIEW}:v2`,
      `${GIT_REVIEW_INVOKE.MARKDOWN_PREVIEW}:v2`, `${GIT_REVIEW_OPEN_TARGET}:v2`, `${GIT_REVIEW_INVOKE.SUMMARY}:v2`,
    ]);
    expect(OPEN_TARGET).toMatchObject({ access: 'read', audience: ['local'], sender: 'trusted-app-renderer', timeoutMs: 15_000 });
    expect([...V1_READS.map(entry => entry.channel), GIT_REVIEW_INVOKE.OPEN_FILE, ...GIT_REVIEW_HOST_CLIENT_UNSUPPORTED].sort())
      .toEqual(ALL_CHANNELS);
    expect(GIT_REVIEW_HOST_CLIENT_UNSUPPORTED).toHaveLength(13);
  });

  it('forwards every read to a Host that offers the family and never runs the local reader', async () => {
    const host = attachClientMode(OFFER_ALL());
    expect([...ipc.handlers.keys()].filter(channel => channel.startsWith('git-review:')).sort())
      .toEqual([...ALL_CHANNELS, GIT_REVIEW_OPEN_TARGET, ...V2_CHANNELS.map(entry => entry.channel)].sort());
    for (const entry of V1_READS) {
      await expect(invoke(entry.channel, { sessionId: 'session-1' })).resolves.toEqual({ forwarded: expect.any(String) });
    }
    expect(host.calls.map(call => call.contract)).toEqual(V1_READS.map(entry => hostIpcFingerprint(entry)));
    expect(host.calls.map(call => call.body.args)).toEqual(V1_READS.map(() => [{ sessionId: 'session-1' }]));
  });

  it('answers UNSUPPORTED_CAPABILITY for reads the Host does not offer and returns ineligible for repos without a request', async () => {
    const host = attachClientMode(new Map());
    for (const entry of V1_READS) {
      if (entry.channel === GIT_REVIEW_INVOKE.REPOS) {
        await expect(invoke(entry.channel, { sessionId: 'session-1' })).resolves.toEqual({
          eligible: false,
          repos: [],
          truncated: false,
          truncatedReason: null,
          defaultRepoPath: null,
          activeAutoRepo: null,
        });
      } else {
        await expect(invoke(entry.channel, { sessionId: 'session-1' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      }
    }
    expect(host.calls).toEqual([]);
  });

  it('refuses the stage, discard, commit and push channels before any git or database work', async () => {
    const host = attachClientMode(OFFER_ALL());
    for (const channel of GIT_REVIEW_HOST_CLIENT_UNSUPPORTED) {
      await expect(invoke(channel, { sessionId: 'session-1', message: 'x', targets: [] }))
        .rejects.toThrow(`[UNSUPPORTED_CAPABILITY] Capability ${channel} is not supported in host client mode`);
    }
    expect(host.calls).toEqual([]);
  });

  it('rejects the eleven refused channels from an untrusted frame with the shared sender check', async () => {
    const host = attachClientMode(OFFER_ALL());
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
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, {})).rejects.toThrow(/\[INVALID_PARAMS\]/);
  });
});

describe('git review open-file in Host client mode', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-open-file-')));
  const file = path.join(dir, 'guide.md');
  fs.writeFileSync(file, '# guide\n');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const request = { sessionId: 'session-1', path: 'guide.md' };
  const targetAt = (targetReal: unknown) => (hostPath: string) =>
    hostPath.includes('open-target') ? { targetReal } : { forwarded: hostPath };

  it('asks the Host for the real path, then opens that local file once', async () => {
    const openPath = vi.fn(async () => '');
    const host = attachClientMode(OFFER_ALL(), { answer: targetAt(file), openPath });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).resolves.toBeUndefined();
    expect(openPath).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledWith(file);
    expect(host.calls).toEqual([{ path: expect.stringContaining('open-target'), contract: hostIpcFingerprint(OPEN_TARGET), body: { args: [request], owner: expect.any(Object) } }]);
  });

  it('routes open-file with repoPath to git-review:open-target:v2 and rejects on an older Host without v2', async () => {
    const openPath = vi.fn(async () => '');
    const host = attachClientMode(OFFER_ALL(), { answer: targetAt(file), openPath });
    const selectedRequest = { ...request, repoPath: 'beta' };
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, selectedRequest)).resolves.toBeUndefined();
    expect(openPath).toHaveBeenCalledWith(file);
    expect(host.calls).toEqual([{
      path: expect.stringContaining('open-target%3Av2'),
      contract: hostIpcFingerprint(OPEN_TARGET_V2),
      body: { args: [selectedRequest], owner: expect.any(Object) },
    }]);

    openPath.mockClear();
    const oldOffered = OFFER_ALL();
    oldOffered.delete(OPEN_TARGET_V2.channel);
    const oldHost = attachClientMode(oldOffered, { answer: targetAt(file), openPath });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, selectedRequest)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(oldHost.calls).toEqual([]);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('refuses an untrusted frame before any Host request or open', async () => {
    const openPath = vi.fn(async () => '');
    const host = attachClientMode(OFFER_ALL(), { answer: targetAt(file), openPath });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request, Object.assign(new EventEmitter(), { isDestroyed: () => false })))
      .rejects.toThrow(/^\[PERMISSION_DENIED\]/);
    expect(host.calls).toEqual([]);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('opens nothing when the account changes or the window closes while the Host answers', async () => {
    const openPath = vi.fn(async () => '');
    let owner = OWNER;
    attachClientMode(OFFER_ALL(), {
      answer: hostPath => { owner = { ...OWNER, ownerGeneration: 2 }; return targetAt(file)(hostPath); },
      openPath, readOwner: () => owner,
    });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).rejects.toThrow(/^\[OWNER_CHANGED\]/);
    let gone = false;
    attachClientMode(OFFER_ALL(), { answer: hostPath => { gone = true; return targetAt(file)(hostPath); }, openPath, windowGone: () => gone });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).rejects.toThrow(/^\[PRECONDITION_FAILED\] Open file request expired/);
    expect(openPath).not.toHaveBeenCalled();
  });

  const canSymlink = (() => {
    try {
      fs.symlinkSync(file, path.join(dir, 'probe-link'), 'file');
      fs.unlinkSync(path.join(dir, 'probe-link'));
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!canSymlink)('opens nothing when the Host answer is a symlink to a local file', async () => {
    const link = path.join(dir, 'guide-link.md');
    fs.symlinkSync(file, link, 'file');
    const openPath = vi.fn(async () => '');
    attachClientMode(OFFER_ALL(), { answer: targetAt(link), openPath });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).rejects.toThrow(/^\[PRECONDITION_FAILED\] Path is not a file/);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('opens nothing when the account changes while the local file check runs', async () => {
    const openPath = vi.fn(async () => '');
    let owner = OWNER;
    const isFile = vi.fn(async () => { owner = { ...OWNER, ownerGeneration: 2 }; return true; });
    attachClientMode(OFFER_ALL(), { answer: targetAt(file), openPath, readOwner: () => owner, isFile });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).rejects.toThrow(/^\[OWNER_CHANGED\]/);
    expect(isFile).toHaveBeenCalledWith(file);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('opens nothing when the Host answer is not an absolute path to a local file', async () => {
    const openPath = vi.fn(async () => '');
    for (const [targetReal, error] of [
      [path.join(dir, 'docs'), /^\[PRECONDITION_FAILED\] Path is not a file/],
      [path.join(dir, 'missing.md'), /^\[PRECONDITION_FAILED\] Path is not a file/],
      ['guide.md', /^\[INTERNAL\]/],
      [null, /^\[INTERNAL\]/],
    ] as const) {
      attachClientMode(OFFER_ALL(), { answer: targetAt(targetReal), openPath });
      await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request), String(targetReal)).rejects.toThrow(error);
    }
    expect(openPath).not.toHaveBeenCalled();
  });

  it('reports UNSUPPORTED_CAPABILITY from a Host without open-target, and a failed open as INTERNAL', async () => {
    const openPath = vi.fn(async () => 'No application is associated with this file');
    const old = attachClientMode(new Map(V1_READS.map(entry => [entry.channel, hostIpcFingerprint(entry)])), { answer: targetAt(file), openPath });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(old.calls).toEqual([]);
    expect(openPath).not.toHaveBeenCalled();
    attachClientMode(OFFER_ALL(), { answer: targetAt(file), openPath });
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).rejects.toThrow('[INTERNAL] No application is associated with this file');
    expect(openPath).toHaveBeenCalledWith(file);
  });

  it('still refuses open-file when Desktop has no Host open path wired', async () => {
    const host = attachClientMode(OFFER_ALL());
    await expect(invoke(GIT_REVIEW_INVOKE.OPEN_FILE, request)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\]/);
    expect(host.calls).toEqual([]);
  });
});
