import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createCredentialFiles, createNativeOAuthCommands, type CredentialLease } from '../stage5CredentialsCore.js';
import { createClaudeNativeCli } from '../maker-host/claude-native-cli.js';
import { createGrokOAuthService } from '../maker-host/grok-oauth-login.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}));

const roots: string[] = [];
async function profile() {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'credentials-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(spawn).mockReset();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
function lease(): CredentialLease & { retire(): void } {
  const controller = new AbortController();
  return { signal: controller.signal, document: {}, caller: 'window',
    assertCurrent: () => controller.signal.throwIfAborted(), retire: () => controller.abort() };
}
function latch() {
  let open!: () => void;
  const pending = new Promise<void>(resolve => { open = resolve; });
  return { open, pending };
}

it.each(['restore', 'superseded', 'owner', 'success'])('secret finalize %s only compensates its own publication', async scenario => {
  const root = await profile();
  const dir = path.join(root, 'safe-storage');
  await mkdir(dir);
  const file = path.join(dir, 'api_key.enc');
  await writeFile(file, 'synthetic-ciphertext');
  const first = lease(), entered = latch(), release = latch(), notify = vi.fn();
  const finalize = vi.fn().mockImplementationOnce(async () => {
    entered.open();
    await release.pending;
    return { ok: scenario === 'success' };
  }).mockResolvedValue({ ok: true });
  const files = createCredentialFiles({ root, storageKey: key => key, encrypt: () => Buffer.from('fake'),
    withWriter: async (_file, run) => run(), prepare: async () => ({ ok: true }), finalize,
    cancel: vi.fn(), readPreviousXd: () => null, notifyXd: notify });
  const pending = files.remove(first, 'api_key');
  await entered.pending;
  if (scenario === 'owner') first.retire();
  if (scenario === 'superseded') expect(await files.remove(lease(), 'api_key')).toEqual({ success: true });
  release.open();
  expect((await pending).success).toBe(scenario === 'success');
  if (scenario === 'restore') expect(await readFile(file, 'utf8')).toBe('synthetic-ciphertext');
  else await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(notify).toHaveBeenCalledTimes(['success','superseded'].includes(scenario) ? 1 : 0);
  expect(await files.store(first, 'api_key', 'test')).toBe(false);
});

it.each(['peer', 'external', 'retired-peer'])('first-use credential stores only adopt a live directory initialized by a peer: %s', async source => {
  const root = await profile();
  const entered = latch(), release = latch();
  const files = createCredentialFiles({ root, storageKey: key => key, encrypt: value => Buffer.from(value),
    withWriter: async (_file, run) => run(), prepare: async key => {
      if (key === 'mcp_token_a') { entered.open(); await release.pending; }
      return { ok: true };
    }, finalize: async () => ({ ok: true }), cancel: vi.fn(), readPreviousXd: () => null, notifyXd: vi.fn() });
  const pending = files.store(lease(), 'mcp_token_a', 'fixture-a');
  await entered.pending;
  const dir = path.join(root, 'safe-storage');
  if (source !== 'external') {
    expect(await files.store(lease(), 'mcp_token_b', 'fixture-b')).toBe(true);
    expect(await readFile(path.join(dir, 'mcp_token_b.enc'), 'utf8')).toBe(Buffer.from('fixture-b').toString('base64'));
  } else await mkdir(dir);
  const retiredDirectory = source === 'retired-peer' ? fs.lstatSync(dir, { bigint: true }) : undefined;
  const pinnedStat = retiredDirectory && vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(Object.assign(retiredDirectory, { nlink: 0n }));
  try {
    release.open();
    expect(await pending).toBe(source === 'peer');
  } finally {
    pinnedStat?.mockRestore();
  }
  const file = path.join(dir, 'mcp_token_a.enc');
  if (source === 'peer') expect(await readFile(file, 'utf8')).toBe(Buffer.from('fixture-a').toString('base64'));
  else await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['current', 'proxy', 'exit', 'status', 'spawn-error'])('Claude distinguishes a retired lease from a missing CLI: %s', async scenario => {
  const realPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  onTestFinished(() => { Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }); });
  const root = await profile();
  const executable = path.join(root, 'fake-cli');
  const entered = latch(), release = latch(), owner = lease();
  let current = true;
  const child = new ChildProcess();
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => {
      if (scenario === 'exit') current = false;
      if (scenario === 'spawn-error') child.emit('error', new Error('missing test executable'));
      else child.emit('close', 0);
    });
    return child;
  });
  const readStatus = vi.fn(async () => {
    const loggedIn = vi.mocked(spawn).mock.calls.length > 0;
    if (loggedIn && scenario === 'status') current = false;
    return { loggedIn };
  });
  const cli = createClaudeNativeCli({
    binaryPath: () => executable,
    resolveOutboundProxy: async () => { entered.open(); await release.pending; return null; },
    readStatus,
  });
  const result = cli.runClaudeCliLogin(owner.signal, root, {
    assertCurrent: () => { if (!current) throw new Error('stale'); },
  });
  await entered.pending;
  if (scenario === 'proxy') current = false;
  release.open();
  if (scenario === 'current') await expect(result).resolves.toMatchObject({ ok: true, status: { loggedIn: true } });
  else await expect(result).resolves.toEqual({ ok: false, reason: scenario === 'spawn-error' ? 'local_unavailable' : 'login_cancelled' });
  if (scenario === 'proxy') expect(spawn).not.toHaveBeenCalled();
  else expect(spawn).toHaveBeenCalledExactlyOnceWith(executable, ['auth', 'login', '--claudeai'], expect.objectContaining({
    env: expect.objectContaining({ CLAUDE_CONFIG_DIR: root }), windowsHide: true,
  }));
  expect(readStatus).toHaveBeenCalledTimes(scenario === 'current' || scenario === 'status' ? 2 : 1);
});

it.each([true, false])('xAI delivers a device code and publishes only to its original document, retired=%s', async retired => {
  const entered = latch(), release = latch(), delivered = vi.fn(), persisted = vi.fn();
  let current = true;
  vi.useFakeTimers();
  const doneCode = latch();
  const service = createGrokOAuthService({
    outboundFetch: async url => {
      if (String(url).includes('well-known')) return Response.json({});
      if (String(url).includes('device')) {
        entered.open(); await release.pending;
        return Response.json({ device_code: 'test', user_code: 'synthetic', verification_uri: 'https://auth.x.ai/verify' });
      }
      return Response.json({ access_token: 'fixture-access', expires_in: 500 });
    },
    openExternal: async () => { throw new Error('unexpected browser'); },
    genericOAuthSecretIo: { read: () => null, readStrict: () => null, write: () => true, remove: () => true },
    getProviderSecretStore: () => { throw new Error('unexpected system store'); },
  });
  const result = service.runGrokOAuthLogin({ method: 'device',
    onDeviceCode: code => { delivered(code); doneCode.open(); }, persist: persisted,
    assertCurrent: () => { if (!current) throw new Error('stale'); },
  }, 'synthetic-xai');
  await entered.pending;
  if (retired) current = false;
  release.open();
  if (!retired) await doneCode.pending;
  await vi.advanceTimersByTimeAsync(6_000);
  expect((await result).ok).toBe(!retired);
  expect(delivered).toHaveBeenCalledTimes(retired ? 0 : 1);
  expect(persisted).toHaveBeenCalledTimes(retired ? 0 : 1);
});

it.each(['claude','xai'] as const)('%s waits for the old writer and ignores a late cancel before logout', async provider => {
  const started = latch(), stopped = latch(), next = latch(), finish = latch();
  const effects: string[] = [];
  let calls = 0;
  const auth = createNativeOAuthCommands({
    login: async (_provider, context) => {
      if (++calls === 1) { started.open(); await stopped.pending; }
      else { next.open(); await finish.pending; }
      context.assertCurrent();
      return { ok: true };
    },
    authorized: () => true, effect: (_p, action) => { effects.push(action); },
  });
  const owner = lease();
  const first = auth.login(provider, owner).catch(() => null);
  await started.pending;
  const oldCancel = auth.captureCancel(provider, owner);
  const second = auth.login(provider, owner);
  expect(calls).toBe(1);
  stopped.open();
  await next.pending;
  oldCancel();
  finish.open();
  expect(await first).toBeNull();
  expect(await second).toMatchObject({ ok: true });
  await auth.logout(provider, owner);
  expect(effects.filter(s => s === 'unbind')).toHaveLength(1);
  expect(effects.filter(s => s === 'broadcast')).toHaveLength(2);
});

it('releases the Codex guard when the lease expires after prepare', async () => {
  const root = await profile();
  const owner = lease(), cancel = vi.fn(), finalize = vi.fn();
  const file = path.join(root, 'safe-storage', 'api_key.enc');
  await mkdir(path.dirname(file));
  await writeFile(file, 'original');
  const files = createCredentialFiles({ root, storageKey: key => key, encrypt: () => Buffer.alloc(0),
    withWriter: async (_file, run) => run(), prepare: async () => { owner.retire(); return { ok: true }; },
    finalize, cancel, readPreviousXd: () => null, notifyXd: vi.fn() });
  expect((await files.remove(owner, 'api_key')).success).toBe(false);
  expect(await readFile(file, 'utf8')).toBe('original');
  expect(finalize).not.toHaveBeenCalled();
  expect(cancel.mock.calls).toEqual([['api_key']]);
});
