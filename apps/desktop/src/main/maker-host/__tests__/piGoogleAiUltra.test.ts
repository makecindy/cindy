import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  root: '',
  owner: 'first',
  generation: 1,
  boundary: false,
  openExternal: vi.fn(async () => undefined),
  terminal: null as null | {
    cwd: string;
    args: string[];
    push(chunk: string): void;
    end(exitCode: number): void;
  },
}));

vi.mock('electron', () => ({ shell: { openExternal: fixture.openExternal } }));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ dataOwnerId: fixture.owner, generation: fixture.generation }),
  isAppSessionBoundaryPending: () => fixture.boundary,
  onAppSessionInvalidated: () => () => undefined,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(fixture.root, fixture.owner, ...parts),
}));
vi.mock('../../agent-binaries/index.js', () => ({ getReadyBinaryPath: () => '/fixture/pi' }));
vi.mock('../../agent-binaries/binary-version-probe.js', () => ({
  probeBinaryVersion: async () => '1.9.0',
  isBinaryVersionNotOlder: () => true,
}));
vi.mock('../cli-proxy-bridge.js', () => ({ ensureCliProxyBridge: async () => 'http://127.0.0.1:8888' }));
vi.mock('../outbound-proxy-resolver.js', () => ({ resolveDesktopOutboundProxy: vi.fn() }));
vi.mock('../../terminal/ptyFactory.js', () => ({
  defaultPtySpawn: (_binary: string, args: string[], options: { cwd: string }) => {
    let output: ((chunk: string) => void) | undefined;
    let exit: ((result: { exitCode: number }) => void) | undefined;
    fixture.terminal = {
      cwd: options.cwd, args,
      push: chunk => output?.(chunk),
      end: exitCode => exit?.({ exitCode }),
    };
    return {
      onData: (handler: typeof output) => { output = handler; return { dispose: () => { output = undefined; } }; },
      onExit: (handler: typeof exit) => { exit = handler; return { dispose: () => { exit = undefined; } }; },
      kill: vi.fn(),
    };
  },
}));

import { buildPiGoogleAiUltraProvider, withPiGoogleAiUltra } from '../pi-google-ai-ultra-catalog.js';
import { cancelPiGoogleAiUltraLogin, hasLocalPiGoogleAiUltraLogin, loginPiGoogleAiUltra, logoutPiGoogleAiUltra, piGoogleAiUltraAuthFile, resolvePiGoogleAiUltraAuth } from '../pi-google-ai-ultra.desktop.js';

const consentUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture';

const ultraCredential = {
  type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + 300_000,
  dpopKey: { kty: 'EC', crv: 'P-256', x: 'fixture-x', y: 'fixture-y', d: 'fixture-d' },
  dpopNonce: 'fixture-nonce',
};

async function openLogin(isCurrent = () => true) {
  fixture.terminal = null;
  const present = vi.fn();
  const pending = loginPiGoogleAiUltra(isCurrent, present);
  await vi.waitFor(() => expect(fixture.terminal).not.toBeNull());
  const terminal = fixture.terminal!;
  terminal.push('https://example.net/o/oauth2/v2/auth?state=fixture\r\n');
  terminal.push(consentUrl.slice(0, 36));
  terminal.push(consentUrl.slice(36) + '\r\n');
  expect(present).toHaveBeenCalledExactlyOnceWith(consentUrl);
  expect(fixture.openExternal).toHaveBeenLastCalledWith(consentUrl);
  return { pending, terminal };
}

function saveFixture(dir: string) {
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
    'google-ai-ultra': ultraCredential,
  }), { mode: 0o600 });
}

describe('Pi Google AI Ultra', () => {
  beforeEach(() => {
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-google-ultra-test-'));
    fixture.owner = 'first';
    fixture.generation = 1;
    fixture.boundary = false;
    fixture.openExternal.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cancelPiGoogleAiUltraLogin();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  it('publishes only Pi models and uses the matching native catalog', () => {
    const catalog = withPiGoogleAiUltra({ version: 'fixture', providers: [] });
    const provider = catalog.providers[0]!;
    expect(provider.agents).toEqual(['pi']);
    expect(provider.auth).toEqual({ method: 'oauth' });
    expect(provider.models.pi?.map(model => model.id)).toEqual([
      'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash-lite',
    ]);
    expect(buildPiGoogleAiUltraProvider({ file: '/fixture/auth.json', assertCurrent: () => undefined })).toMatchObject({
      id: provider.id,
      nativeAuth: { file: '/fixture/auth.json' },
      inheritModels: true,
      models: provider.models.pi?.map(model => ({ id: model.id, efforts: model.efforts })),
    });
  });

  it('keeps the login in its owner profile and clears it on disconnect', async () => {
    const { pending, terminal } = await openLogin();
    expect(terminal.args).toEqual(['auth', 'login', 'google-ai-ultra', '--no-browser']);
    saveFixture(terminal.cwd);
    terminal.end(0);
    const result = await pending;
    expect(result.ok).toBe(true);
    await result.afterCommit?.();
    const persisted = piGoogleAiUltraAuthFile();
    expect(persisted).toBe(path.join(terminal.cwd, 'auth.json'));
    const binding = resolvePiGoogleAiUltraAuth()!;
    expect(() => binding.assertCurrent()).not.toThrow();
    fixture.owner = 'second';
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    expect(() => binding.assertCurrent()).toThrow(/credentials changed/);
    fixture.owner = 'first';
    fixture.boundary = true;
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    fixture.boundary = false;
    expect(piGoogleAiUltraAuthFile()).toBe(persisted);
    logoutPiGoogleAiUltra();
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    expect(fs.existsSync(persisted!)).toBe(false);
  });

  it('imports only the local Ultra credential with no browser sign-in', async () => {
    const source = path.join(fixture.root, 'external-pi');
    fs.mkdirSync(source);
    vi.stubEnv('PI_CODING_AGENT_DIR', source);
    fixture.terminal = null;
    expect(hasLocalPiGoogleAiUltraLogin()).toBe(false);
    const entry = ultraCredential;
    const sourceFile = path.join(source, 'auth.json');
    const original = JSON.stringify({ 'google-ai-ultra': entry, other: { type: 'api_key', key: 'other-key' } });
    fs.writeFileSync(sourceFile, original, { mode: 0o600 });
    expect(hasLocalPiGoogleAiUltraLogin()).toBe(true);
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    const present = vi.fn();
    const result = await loginPiGoogleAiUltra(() => true, present, 'local');
    expect(result.ok).toBe(true);
    await result.afterCommit?.();
    const file = piGoogleAiUltraAuthFile()!;
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ 'google-ai-ultra': entry });
    expect(fixture.terminal).toBeNull();
    expect(present).not.toHaveBeenCalled();
    expect(fixture.openExternal).not.toHaveBeenCalled();
    fs.writeFileSync(sourceFile, '{}');
    expect(await loginPiGoogleAiUltra(() => true, undefined, 'local')).toEqual({
      ok: false, reason: 'pi_local_login_unavailable',
    });
    expect(piGoogleAiUltraAuthFile()).toBe(file);
    fs.writeFileSync(sourceFile, original);
    logoutPiGoogleAiUltra();
    expect(fs.readFileSync(sourceFile, 'utf8')).toBe(original);
  });

  it('persists Windows session refreshes only for the current login and without rolling back newer tokens', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const { pending, terminal } = await openLogin();
    saveFixture(terminal.cwd);
    terminal.end(0);
    expect(await pending).toMatchObject({ ok: true });
    const binding = resolvePiGoogleAiUltraAuth()!;
    const authFile = binding.file;
    const persisted = () => JSON.parse(fs.readFileSync(authFile, 'utf8'))['google-ai-ultra'];
    const sessionFile = path.join(fixture.root, 'session-auth.json');
    const writeSessionAuth = (entry: typeof ultraCredential) => {
      fs.writeFileSync(sessionFile, JSON.stringify({ 'google-ai-ultra': entry }), { mode: 0o600 });
      binding.persistSessionAuth!(sessionFile);
    };
    const newer = { ...ultraCredential, access: 'refreshed-access', expires: ultraCredential.expires + 300_000 };
    writeSessionAuth(newer);
    expect(persisted()).toEqual(newer);
    writeSessionAuth(ultraCredential);
    expect(persisted()).toEqual(newer);
    const newest = { ...newer, expires: newer.expires + 300_000 };
    writeSessionAuth({ ...newest, refresh: 'other-account' });
    expect(persisted()).toEqual(newer);
    fixture.generation++;
    writeSessionAuth(newest);
    expect(persisted()).toEqual(newer);
    logoutPiGoogleAiUltra();
    writeSessionAuth(newest);
    expect(fs.existsSync(authFile)).toBe(false);
  });

  it('preserves the previous login when an account switch is cancelled', async () => {
    const first = await openLogin();
    saveFixture(first.terminal.cwd);
    first.terminal.end(0);
    expect(await first.pending).toMatchObject({ ok: true });
    const original = piGoogleAiUltraAuthFile();
    const next = await openLogin();
    saveFixture(next.terminal.cwd);
    cancelPiGoogleAiUltraLogin();
    expect(await next.pending).toEqual({ ok: false, reason: 'login_cancelled' });
    expect(piGoogleAiUltraAuthFile()).toBe(original);
    expect(fs.existsSync(next.terminal.cwd)).toBe(false);
  });
});
