import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { shell } from 'electron';
import { prepareCodexGlobalSkillsLinks } from '../codex-global-skills.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCloudManagementExecution } from '../../host-settings/managementCalls.js';

const state = vi.hoisted(() => ({
  root: '',
  owner: { dataOwnerId: 'owner-a', generation: 1 },
  raw: '',
  hold: false,
  child: null as any,
  childEnv: undefined as NodeJS.ProcessEnv | undefined,
  bridge: vi.fn<() => Promise<string>>(),
  resolveProxy: vi.fn<() => Promise<string | null>>(),
}));
vi.mock('../outbound-proxy-resolver.js', () => ({ resolveDesktopOutboundProxy: state.resolveProxy }));
vi.mock('../cli-proxy-bridge.js', () => ({ ensureCliProxyBridge: state.bridge }));
vi.mock('electron', () => ({
  app: { getPath: () => state.root },
  shell: { openExternal: vi.fn(async () => {}) },
}));
vi.mock('../../appSessionState.js', () => ({ getActiveAppSession: () => state.owner }));
vi.mock('../../agent-binaries/index.js', () => ({
  getCachedBinaryStatus: () => ({ binaryPath: '/fake/codex' }),
  isVettedAgentBinaryPath: () => true,
}));
vi.mock('../active-catalog.js', () => ({
  getActiveCatalog: () => ({
    providers: ['account-a', 'account-b'].map((id) => ({
      id,
      source: 'user',
      auth: { native: 'codex' },
    })),
  }),
}));
vi.mock('../codex-global-skills.js', () => ({ prepareCodexGlobalSkillsLinks: vi.fn() }));
vi.mock('../codex-global-rules.js', () => ({ prepareCodexGlobalRulesCopy: vi.fn() }));
vi.mock('../codex-global-plugins.js', () => ({
  prepareCodexGlobalPluginsBridge: async () => ({ routingFailures: [] }),
}));
vi.mock('../../usageBroadcaster.js', () => ({
  broadcastCodexAccountAuthStarted: vi.fn(),
  broadcastCodexAccountAuthReady: vi.fn(),
}));
vi.mock('../codex-auth-state.js', async importOriginal => ({
  ...await importOriginal<typeof import('../codex-auth-state.js')>(),
  terminateCodexLoginProcess: (child: EventEmitter) => child.emit('exit', 1),
}));
vi.mock('node:child_process', () => ({
  spawn: (_binary: string, _args: string[], options: any) => {
    state.childEnv = options.env;
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    state.child = child;
    setImmediate(() => {
      if (state.hold) return;
      child.stderr.write('Open https://auth.openai.com/authorize?test=1\n');
      child.stdout.write('https://auth.openai.com/authorize?test=1\n');
      fs.writeFileSync(path.join(options.env.CODEX_HOME, 'auth.json'), state.raw);
      child.emit('exit', 0);
    });
    return child;
  },
}));

import {
  cancelCodexAccountLogin,
  codexAccountHome,
  codexAccountLoginName,
  codexAccountState,
  invalidateCodexAccount,
  loginCodexAccount,
  logoutCodexAccount,
  parseCodexAccountIdentity,
  prepareCodexAccountHome,
  setCodexAccountRetirement,
} from '../codex-account-auth.desktop';
import { createCodexAccountAuth } from '../codex-account-auth.js';
import { broadcastCodexAccountAuthReady, broadcastCodexAccountAuthStarted } from '../../usageBroadcaster.js';

function credential(subject: string, account = 'workspace') {
  const claims = Buffer.from(
    JSON.stringify({ sub: subject, email: `${subject}@example.test` }),
  ).toString('base64url');
  return JSON.stringify({
    tokens: {
      account_id: account,
      access_token: `header.${claims}.signature`,
      id_token: `header.${claims}.signature`,
    },
  });
}
const bridgeUrl = 'http://127.0.0.1:5555';
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(broadcastCodexAccountAuthStarted).mockReset();
  vi.mocked(broadcastCodexAccountAuthReady).mockReset();
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-account-auth-'));
  vi.spyOn(os, 'homedir').mockReturnValue(state.root);
  state.owner = { dataOwnerId: 'owner-a', generation: 1 };
  state.raw = credential('person-a');
  state.hold = false;
  state.child = null;
  state.childEnv = undefined;
  state.bridge.mockReset().mockResolvedValue(bridgeUrl);
  state.resolveProxy.mockReset().mockResolvedValue('http://system-proxy.test:8080');
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'BROWSER'])
    vi.stubEnv(key, undefined);
  setCodexAccountRetirement(async () => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(state.root, { recursive: true, force: true });
});

describe('Codex account login proxy', () => {
  beforeEach(() => { vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin'); });
  it('routes login through the desktop bridge and keeps the local callback direct', async () => {
    expect((await loginCodexAccount('account-a', () => true)).ok).toBe(true);
    expect(state.childEnv).toMatchObject({
      HTTPS_PROXY: bridgeUrl, https_proxy: bridgeUrl, CINDY_CLI_PROXY_BRIDGE_URL: bridgeUrl,
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    });
  });
  it.each(['environment', '.env', 'bridge failure', 'no usable system proxy'])('leaves the login network unchanged for %s', async source => {
    if (source === 'environment') vi.stubEnv('ALL_PROXY', 'socks5://127.0.0.1:1080');
    if (source === '.env') {
      fs.mkdirSync(codexAccountHome('account-a'), { recursive: true });
      fs.writeFileSync(path.join(codexAccountHome('account-a'), '.env'), 'ALL_PROXY=socks5://127.0.0.1:1080\n');
    }
    if (source === 'bridge failure') state.bridge.mockRejectedValue(new Error('bridge down'));
    if (source === 'no usable system proxy') state.resolveProxy.mockResolvedValue(null);
    expect((await loginCodexAccount('account-a', () => true)).ok).toBe(true);
    expect(state.childEnv?.HTTPS_PROXY).toBeUndefined();
    expect(state.childEnv?.ALL_PROXY).toBe(source === 'environment' ? 'socks5://127.0.0.1:1080' : undefined);
  });
  it.each([false, true])('keeps the bridge out of the Linux browser and lets cloud management suppress it: %s', async remote => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    fs.writeFileSync(path.join(state.root, 'xdg-open'), '', { mode: 0o755 });
    vi.stubEnv('PATH', state.root);
    const login = () => loginCodexAccount('account-a', () => true);
    const result = remote
      ? await runCloudManagementExecution({
          signal: new AbortController().signal, assertCurrent() {}, prompt: vi.fn(), onCancel() {},
        }, login)
      : await login();
    expect(result.ok).toBe(true);
    expect(state.childEnv?.HTTPS_PROXY).toBe(bridgeUrl);
    expect(state.childEnv?.BROWSER).toEqual(remote ? '/bin/true' : expect.stringMatching(/^env -u HTTPS_PROXY .* xdg-open$/));
  });
  it('starts nothing when cancelled while waiting for the bridge, rejects a second click and can retry', async () => {
    let ready!: (url: string) => void;
    state.bridge.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
    const first = loginCodexAccount('account-a', () => true);
    await expect(loginCodexAccount('account-a', () => true)).resolves.toEqual({ ok: false, reason: 'login_in_progress' });
    await vi.waitFor(() => expect(state.bridge).toHaveBeenCalledOnce());
    cancelCodexAccountLogin('account-a');
    ready(bridgeUrl);
    await expect(first).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    expect(state.child).toBeNull();
    expect((await loginCodexAccount('account-a', () => true)).ok).toBe(true);
  });
  it('keeps the inherited environment when the shared login has no proxy port', async () => {
    const shared = createCodexAccountAuth({
      getUserDataDir: () => state.root, getCodexBinary: () => '/fake/codex',
      broadcastCodexAccountAuthReady: vi.fn(), broadcastCodexAccountAuthStarted: vi.fn(),
    });
    expect((await shared.loginCodexAccount('account-a', () => true)).ok).toBe(true);
    expect(state.bridge).not.toHaveBeenCalled();
    expect(state.childEnv?.HTTPS_PROXY).toBeUndefined();
  });
});

describe('native Codex account credentials', () => {
  it('keeps the original identity when its model cache cannot be removed', async () => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const files = ['auth.json', 'account.json', 'config.toml'];
    const before = files.map(file => fs.readFileSync(path.join(home, file), 'utf8'));
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(cache, '{"models":[]}');
    state.raw = credential('person-b');
    const rm = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (target === cache) throw Object.assign(new Error('cache busy'), { code: 'EPERM' });
      rm(target, options);
    });
    await expect(loginCodexAccount('account-a', () => true)).rejects.toThrow('cache busy');
    expect(files.map(file => fs.readFileSync(path.join(home, file), 'utf8'))).toEqual(before);
    expect(codexAccountState('account-a').identity).toBe('person-a@example.test');
    expect(fs.readFileSync(cache, 'utf8')).toBe('{"models":[]}');
  });
  it('signals explicit auth replacement before retirement and readiness immediately after commit', async () => {
    const result = await loginCodexAccount('account-a', () => true);
    expect(result.ok).toBe(true);
    expect(broadcastCodexAccountAuthStarted).toHaveBeenCalledExactlyOnceWith('account-a');
    expect(broadcastCodexAccountAuthReady).toHaveBeenCalledExactlyOnceWith('account-a');
    expect(codexAccountState('account-a').authenticated).toBe(true);
  });

  it('mounts private built-in and plugin skills in every independent account home', async () => {
    const real = await vi.importActual<typeof import('../codex-global-skills.js')>('../codex-global-skills.js');
    vi.mocked(prepareCodexGlobalSkillsLinks).mockImplementationOnce((home, options) =>
      real.prepareCodexGlobalSkillsLinks(home, { ...options, homeDir: path.join(state.root, 'user-home') }),
    ).mockImplementationOnce((home, options) =>
      real.prepareCodexGlobalSkillsLinks(home, { ...options, homeDir: path.join(state.root, 'user-home') }),
    );
    const roots = [path.join(state.root, 'shared-system-skills', 'version'), path.join(state.root, 'owner-a', 'ghost-install-state', 'skill-snapshots', 'example', 'rev')];
    for (const [index, root] of roots.entries()) {
      const skill = path.join(root, 'skills', index === 0 ? 'learn' : 'example--demo');
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, 'SKILL.md'), `skill-${index}`);
    }
    const homes: string[] = [];
    const managedSkills = roots.map((root, index) => ({
      kind: 'agent-skill' as const, source: 'skill' as const, name: index === 0 ? 'learn' : 'demo',
      path: path.join(root, 'skills', index === 0 ? 'learn' : 'example--demo', 'SKILL.md'),
      claudeCommandName: index === 0 ? 'cindy:learn' : 'cindy-plugin-example:demo',
    }));
    for (const provider of ['account-a', 'account-b']) {
      expect((await loginCodexAccount(provider, () => true)).ok).toBe(true);
      const home = await prepareCodexAccountHome(provider, [state.root], managedSkills);
      homes.push(home);
      expect(fs.readFileSync(path.join(home, 'skills', real.codexManagedSkillLinkName('cindy:learn'), 'SKILL.md'), 'utf8')).toBe('skill-0');
      expect(fs.readFileSync(path.join(home, 'skills', real.codexManagedSkillLinkName('cindy-plugin-example:demo'), 'SKILL.md'), 'utf8')).toBe('skill-1');
    }
    expect(homes[0]).not.toBe(homes[1]);
    expect(fs.existsSync(path.join(state.root, 'user-home'))).toBe(false);
  });

  it('leaves opening the authorization page to Codex even when both streams print its URL', async () => {
    const progress = vi.fn();
    expect((await loginCodexAccount('account-a', () => true, progress)).ok).toBe(true);
    expect(progress.mock.calls).toEqual([['https://auth.openai.com/authorize?test=1'], [null]]);
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(codexAccountState('account-a').authenticated).toBe(true);
  });
  it.each([false, true])('keeps local browser preferences while remote Linux login relays its page: %s', async (remote) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    vi.stubEnv('BROWSER', '/fixture/user-browser');
    const prompt = vi.fn();
    const progress = vi.fn();
    const login = () => loginCodexAccount('account-a', () => true, progress);
    try {
      const result = remote
        ? await runCloudManagementExecution({
            signal: new AbortController().signal,
            assertCurrent() {},
            prompt,
            onCancel() {},
          }, login)
        : await login();
      expect(result.ok).toBe(true);
      expect(state.childEnv?.BROWSER).toBe(remote ? '/bin/true' : '/fixture/user-browser');
      expect(process.env.BROWSER).toBe('/fixture/user-browser');
      expect(prompt).toHaveBeenCalledTimes(remote ? 1 : 0);
      expect(progress).toHaveBeenLastCalledWith(null);
      expect(codexAccountState('account-a').authenticated).toBe(true);
      expect(shell.openExternal).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
  it('retains a chunked fallback URL while the CLI waits, rejects unrelated output and clears on cancel', async () => {
    state.hold = true;
    const progress = vi.fn();
    const pending = loginCodexAccount('account-a', () => true, progress);
    await vi.waitFor(() => expect(state.child).not.toBeNull());
    state.child.stderr.write('https://auth.openai.com.evil.test/oauth/authorize?bad=1\n');
    state.child.stderr.write('https://auth.openai.com/not-login?bad=1\n');
    state.child.stderr.write('x'.repeat(17_000) + 'https://auth.openai.com/authorize?bad=1\n');
    state.child.stderr.write('If your browser did not open, navigate to this URL to authenticate:\nhttps://auth.openai.com/oauth/author');
    expect(progress).not.toHaveBeenCalled();
    state.child.stderr.write('ize?state=fake&code_challenge=fake\n');
    expect(progress).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/oauth/authorize?state=fake&code_challenge=fake');
    expect(shell.openExternal).not.toHaveBeenCalled();
    cancelCodexAccountLogin('account-a');
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'login_cancelled' });
    expect(progress).toHaveBeenLastCalledWith(null);
    state.child.stderr.write('https://auth.openai.com/authorize?late=1\n');
    expect(progress).toHaveBeenCalledTimes(2);
  });
  it('updates generated names after login while preserving custom names and avoiding duplicates', () => {
    const oldIdentity = 'person-a@example.test';
    const newIdentity = 'person-b@example.test';
    const next = `OpenAI · ${newIdentity}`;
    for (const name of ['OpenAI', `OpenAI · ${oldIdentity}`, `OpenAI · ${oldIdentity} (2)`, `OpenAI · ${oldIdentity} (10)`]) {
      expect(codexAccountLoginName(name, oldIdentity, newIdentity, new Set([next]))).toBe(`${next} (2)`);
    }
    expect(codexAccountLoginName('My work account', oldIdentity, newIdentity, new Set())).toBeUndefined();
    expect(codexAccountLoginName(`OpenAI · ${oldIdentity} custom`, oldIdentity, newIdentity, new Set())).toBeUndefined();
    expect(codexAccountLoginName('OpenAI', undefined, newIdentity, new Set())).toBe(next);
    expect(codexAccountLoginName(`OpenAI · ${oldIdentity}`, oldIdentity, oldIdentity, new Set())).toBeUndefined();
  });
  it('ignores an old failed token after reconnect and invalidates only its own account', async () => {
    await loginCodexAccount('account-a', () => true);
    const oldToken = JSON.parse(state.raw).tokens.access_token;
    const refreshed = JSON.parse(state.raw);
    refreshed.tokens.access_token += '-refreshed';
    fs.writeFileSync(path.join(codexAccountHome('account-a'), 'auth.json'), JSON.stringify(refreshed));
    state.raw = credential('person-b');
    await loginCodexAccount('account-b', () => true);

    await invalidateCodexAccount('account-a', 'token_invalidated', oldToken);
    expect(codexAccountState('account-a').authenticated).toBe(true);
    await invalidateCodexAccount('account-a', 'token_invalidated', refreshed.tokens.access_token);
    expect(codexAccountState('account-a').authenticated).toBe(false);
    expect(codexAccountState('account-b').authenticated).toBe(true);
  });
  it('returns identity without exposing bearer credentials and distinguishes workspaces', () => {
    expect(parseCodexAccountIdentity(state.raw)?.label).toBe('person-a@example.test');
    expect(parseCodexAccountIdentity(state.raw)).not.toHaveProperty('tokens');
    expect(parseCodexAccountIdentity(state.raw)?.principal).not.toBe(
      parseCodexAccountIdentity(credential('person-a', 'other-workspace'))?.principal,
    );
  });
  it('isolates login, logout and owner directories', async () => {
    expect((await loginCodexAccount('account-a', () => true)).ok).toBe(true);
    state.raw = credential('person-b');
    expect((await loginCodexAccount('account-b', () => true)).ok).toBe(true);
    await logoutCodexAccount('account-a');
    expect(codexAccountState('account-a').authenticated).toBe(false);
    expect(codexAccountState('account-b').identity).toBe('person-b@example.test');
    const oldHome = codexAccountHome('account-b');
    state.owner = { dataOwnerId: 'owner-b', generation: 2 };
    expect(codexAccountHome('account-b')).not.toBe(oldHome);
    expect(codexAccountState('account-b').authenticated).toBe(false);
  });
  it.each([
    ['person-b', 'workspace'],
    ['person-a', 'other-workspace'],
    ['person-a', 'workspace'],
  ])('reconnects as %s in %s without changing another connection', async (subject, workspace) => {
    await loginCodexAccount('account-a', () => true);
    await loginCodexAccount('account-b', () => true);
    await logoutCodexAccount('account-a');
    const cache = path.join(codexAccountHome('account-a'), 'models_cache.json');
    fs.writeFileSync(cache, '{"models":[{"slug":"gpt-6.1-sol","additional_speed_tiers":["ultrafast"]}]}');
    const retire = vi.fn(async () => {
      expect(codexAccountState('account-a').authenticated).toBe(false);
    });
    setCodexAccountRetirement(retire);
    state.raw = credential(subject, workspace);
    expect(await loginCodexAccount('account-a', () => true)).toMatchObject({
      ok: true,
      firstLogin: false,
      previousIdentity: 'person-a@example.test',
      identityChanged: subject !== 'person-a' || workspace !== 'workspace',
    });
    expect(fs.existsSync(cache)).toBe(subject === 'person-a' && workspace === 'workspace');
    expect(retire).toHaveBeenCalledExactlyOnceWith('account-a');
    expect(codexAccountState('account-a').identity).toBe(`${subject}@example.test`);
    expect(codexAccountState('account-b').identity).toBe('person-a@example.test');
  });
  it('keeps rejecting credentials replaced outside an explicit login', async () => {
    await loginCodexAccount('account-a', () => true);
    fs.writeFileSync(path.join(codexAccountHome('account-a'), 'auth.json'), credential('person-b'));
    expect(codexAccountState('account-a')).toMatchObject({
      authenticated: false,
      errorReason: 'account_mismatch',
    });
  });
  it('restores the disconnected identity when a replacement login is rolled back', async () => {
    await loginCodexAccount('account-a', () => true);
    await logoutCodexAccount('account-a');
    const home = codexAccountHome('account-a');
    const identity = fs.readFileSync(path.join(home, 'account.json'), 'utf8');
    const cache = path.join(home, 'models_cache.json');
    const cachedModels = '{"models":[{"slug":"gpt-6.1-sol","additional_speed_tiers":["ultrafast"]}]}';
    fs.writeFileSync(cache, cachedModels);
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result.ok).toBe(true);
    expect(result.identityChanged).toBe(true);
    expect(fs.existsSync(cache)).toBe(false);
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(codexAccountState('account-a').authenticated).toBe(false);
    expect(fs.readFileSync(path.join(home, 'account.json'), 'utf8')).toBe(identity);
    expect(fs.readFileSync(cache, 'utf8')).toBe(cachedModels);
    expect(fs.existsSync(path.join(home, 'auth.json'))).toBe(false);
  });
  it('does not commit a replacement cancelled while retiring the old runtime', async () => {
    await loginCodexAccount('account-a', () => true);
    await logoutCodexAccount('account-a');
    let current = true;
    setCodexAccountRetirement(async () => { current = false; });
    state.raw = credential('person-b');
    expect(await loginCodexAccount('account-a', () => current)).toMatchObject({
      ok: false,
      reason: 'login_cancelled',
    });
    expect(codexAccountState('account-a').authenticated).toBe(false);
    expect(fs.existsSync(path.join(codexAccountHome('account-a'), 'auth.json'))).toBe(false);
    expect(broadcastCodexAccountAuthStarted).toHaveBeenLastCalledWith('account-a');
    expect(broadcastCodexAccountAuthReady).toHaveBeenLastCalledWith('account-a');
  });
  it('rolls back a committed login when its IPC owner cancels', async () => {
    const result = await loginCodexAccount('account-a', () => true);
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(codexAccountState('account-a').authenticated).toBe(false);
  });
  it.each([false, true])('rolls back after a model refresh without overwriting the new cache (previous cache: %s)', async (hadPreviousCache) => {
    const originalCredentials = state.raw;
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const cache = path.join(home, 'models_cache.json');
    if (hadPreviousCache) fs.writeFileSync(cache, '{"models":[]}');
    const refreshedCache = '{"models":[{"slug":"refreshed"}]}';
    vi.mocked(broadcastCodexAccountAuthReady).mockImplementationOnce(() => {
      fs.writeFileSync(cache, refreshedCache);
    });
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe(originalCredentials);
    expect(codexAccountState('account-a')).toMatchObject({
      authenticated: true,
      identity: 'person-a@example.test',
    });
    expect(fs.readFileSync(cache, 'utf8')).toBe(refreshedCache);
  });
  it('never snapshots or restores model cache bytes reached through a link outside the account', async () => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const outside = path.join(state.root, 'outside-models.json');
    fs.writeFileSync(outside, '{"models":[{"slug":"outside"}]}');
    const cache = path.join(home, 'models_cache.json');
    fs.symlinkSync(outside, cache, 'file');
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(codexAccountState('account-a').identity).toBe('person-a@example.test');
    expect(fs.existsSync(cache)).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe('{"models":[{"slug":"outside"}]}');
  });
  it('skips the optional model cache restore when the account directory was replaced', async () => {
    const originalCredentials = state.raw;
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(cache, '{"models":[]}');
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    const moved = `${home}-moved`;
    fs.renameSync(home, moved);
    fs.mkdirSync(home);
    for (const file of fs.readdirSync(moved)) fs.renameSync(path.join(moved, file), path.join(home, file));
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe(originalCredentials);
    expect(codexAccountState('account-a').identity).toBe('person-a@example.test');
    expect(fs.existsSync(cache)).toBe(false);
  });
  it.each(['write', 'close'] as const)('keeps credential rollback successful and leaves no partial cache on %s failure', async (failure) => {
    const originalCredentials = state.raw;
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(cache, '{"models":[]}');
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    const publishedFiles = fs.readdirSync(home).sort();
    const open = fs.openSync.bind(fs);
    const write = fs.writeFileSync.bind(fs);
    const close = fs.closeSync.bind(fs);
    const cacheFds = new Set<number>();
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      const fd = open(target, flags ?? 'r', mode);
      if (target === cache || String(target).startsWith(path.join(home, '.models_cache.json.'))) cacheFds.add(fd);
      return fd;
    }) as typeof fs.openSync);
    vi.spyOn(fs, 'writeFileSync').mockImplementation((target, bytes, options) => {
      if (failure === 'write' && typeof target === 'number' && cacheFds.has(target)) {
        write(target, '{"models":');
        throw Object.assign(new Error('cache write failed'), { code: 'EIO' });
      }
      write(target, bytes, options);
    });
    vi.spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
      close(fd);
      if (failure === 'close' && cacheFds.has(fd)) throw Object.assign(new Error('cache close failed'), { code: 'EIO' });
    });
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(cacheFds.size).toBe(1);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe(originalCredentials);
    expect(codexAccountState('account-a').identity).toBe('person-a@example.test');
    expect(fs.readdirSync(home).sort()).toEqual(publishedFiles);
  });
  it('never opens the model cache when an ancestor of the account directory is a link', async () => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(cache, '{"models":[]}');
    const parent = path.dirname(home);
    fs.renameSync(parent, `${parent}-real`);
    fs.symlinkSync(`${parent}-real`, parent, process.platform === 'win32' ? 'junction' : 'dir');
    const openSync = vi.spyOn(fs, 'openSync');
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(openSync.mock.calls.filter(([target]) => String(target).endsWith('models_cache.json'))).toEqual([]);
    expect(codexAccountState('account-a').identity).toBe('person-a@example.test');
  });
  it.each(
    ['auth.json', 'account.json', 'config.toml', 'disconnected', 'invalidated'].flatMap(name =>
      (['symbolic', 'hard'] as const).map(kind => ({ name, kind }))),
  )('rejects login publication before changing any files for $name ($kind link)', async ({ name, kind }) => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const entry = path.join(home, name);
    const outside = path.join(state.root, 'linked-entry');
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(cache, '{"models":[]}');
    if (name === 'disconnected' || name === 'invalidated') fs.writeFileSync(entry, 'previous marker');
    if (kind === 'symbolic') {
      fs.renameSync(entry, outside);
      fs.symlinkSync(outside, entry, 'file');
    } else {
      fs.linkSync(entry, outside);
    }
    const accountFiles = ['auth.json', 'account.json', 'config.toml', 'models_cache.json'];
    const original = accountFiles.map(file => fs.readFileSync(path.join(home, file)));
    const outsideBytes = fs.readFileSync(outside);
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toEqual({ ok: false, reason: 'invalid_account' });
    expect(accountFiles.map(file => fs.readFileSync(path.join(home, file)))).toEqual(original);
    expect(fs.readFileSync(outside)).toEqual(outsideBytes);
    expect(fs.readFileSync(entry)).toEqual(outsideBytes);
    const entryStat = fs.lstatSync(entry, { bigint: true });
    if (kind === 'symbolic') expect(entryStat.isSymbolicLink()).toBe(true);
    else expect(entryStat.nlink).toBe(2n);
  });
  it('refuses to restore credentials in place once the published file gains another hard link', async () => {
    await loginCodexAccount('account-a', () => true);
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    const auth = path.join(codexAccountHome('account-a'), 'auth.json');
    const shared = path.join(state.root, 'shared-auth.json');
    fs.linkSync(auth, shared);
    expect(result.rollbackCredentials?.()).toBe(false);
    expect(fs.readFileSync(shared, 'utf8')).toBe(state.raw);
    expect(fs.readFileSync(auth, 'utf8')).toBe(state.raw);
  });
  it.each(['auth.json', 'invalidated'])('restores the previous login before announcing a publication failure at %s', async (failedFile) => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const marker = path.join(home, 'disconnected');
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(marker, 'previous marker');
    fs.writeFileSync(cache, '{"models":[]}');
    const files = ['auth.json', 'account.json', 'config.toml', 'disconnected', 'models_cache.json'];
    const readAccountFiles = () => files.map(file => fs.readFileSync(path.join(home, file)));
    const original = readAccountFiles();
    const announced = vi.fn(readAccountFiles);
    vi.mocked(broadcastCodexAccountAuthReady).mockImplementationOnce(announced);
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (failedFile === 'auth.json' && target === path.join(home, failedFile)) throw new Error('publication failed');
      rename(source, target);
      if (failedFile === 'invalidated' && target === path.join(home, 'auth.json')) {
        fs.writeFileSync(path.join(home, failedFile), 'independent invalidation');
      }
    });
    state.raw = credential('person-b');
    await expect(loginCodexAccount('account-a', () => true)).rejects.toThrow(/publication/);
    expect(readAccountFiles()).toEqual(original);
    expect(announced).toHaveBeenCalledOnce();
    expect(announced.mock.results[0]?.value).toEqual(original);
    if (failedFile === 'invalidated') expect(fs.readFileSync(path.join(home, failedFile), 'utf8')).toBe('independent invalidation');
  });
  it.each(['auth.json', 'account.json'])('does not undo one half of a superseded login when %s changes', async (changedFile) => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const auth = path.join(home, 'auth.json');
    const changed = path.join(home, changedFile);
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(cache, '{"models":[]}');
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (changedFile === 'auth.json' && target === path.join(home, 'account.json')) {
        rename(source, target);
        const replacement = path.join(state.root, 'replacement');
        fs.writeFileSync(replacement, state.raw);
        rename(replacement, auth);
        return;
      }
      rename(source, target);
      if (changedFile === 'account.json' && target === auth) {
        const replacement = path.join(state.root, 'replacement');
        fs.writeFileSync(replacement, fs.readFileSync(changed));
        rename(replacement, changed);
      }
    });
    state.raw = credential('person-b');
    const statesAtReady = vi.fn(() => codexAccountState('account-a'));
    vi.mocked(broadcastCodexAccountAuthReady).mockImplementationOnce(statesAtReady);
    await expect(loginCodexAccount('account-a', () => true)).rejects.toThrow(/publication/);
    expect(fs.readFileSync(auth, 'utf8')).toBe(state.raw);
    expect(statesAtReady).toHaveBeenCalledOnce();
    expect(statesAtReady.mock.results[0]?.value).toMatchObject({ authenticated: true, identity: 'person-b@example.test' });
    expect(fs.existsSync(cache)).toBe(false);
  });
  it.each(['config changed', 'previous auth replaced', 'staged account linked'] as const)('restores the prior account after an interrupted publication: %s', async (interruption) => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const auth = path.join(home, 'auth.json');
    const account = path.join(home, 'account.json');
    const config = path.join(home, 'config.toml');
    const shared = path.join(state.root, 'shared-account');
    const originalAuth = fs.readFileSync(auth);
    const originalAccount = fs.readFileSync(account);
    const cache = path.join(home, 'models_cache.json');
    fs.writeFileSync(cache, '{}');
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === auth) {
        if (interruption === 'config changed') fs.writeFileSync(config, 'cli_auth_credentials_store = "file"\nprofile = "test"\n');
        throw new Error('auth publication interrupted');
      }
      rename(source, target);
      if (target === account && path.basename(source.toString()) === 'publish-account.json') {
        if (interruption === 'previous auth replaced') {
          const replacement = path.join(state.root, 'previous-auth');
          fs.writeFileSync(replacement, originalAuth);
          rename(replacement, auth);
        }
        if (interruption === 'staged account linked') fs.linkSync(account, shared);
      }
    });
    state.raw = credential('person-b');
    const statesAtReady = vi.fn(() => codexAccountState('account-a'));
    vi.mocked(broadcastCodexAccountAuthReady).mockImplementationOnce(statesAtReady);
    await expect(loginCodexAccount('account-a', () => true)).rejects.toThrow(/publication/);
    expect(fs.readFileSync(auth)).toEqual(originalAuth);
    expect(fs.readFileSync(account)).toEqual(originalAccount);
    expect(statesAtReady).toHaveBeenCalledOnce();
    expect(statesAtReady.mock.results[0]?.value).toMatchObject({ authenticated: true, identity: 'person-a@example.test' });
    expect(fs.readFileSync(cache, 'utf8')).toBe('{}');
    if (interruption === 'config changed') expect(fs.readFileSync(config, 'utf8')).toContain('profile = "test"');
    if (interruption === 'staged account linked') expect(JSON.parse(fs.readFileSync(shared, 'utf8')).label).toBe('person-b@example.test');
  });
  it('keeps a later login of the same account with identical credentials', async () => {
    const stale = await loginCodexAccount('account-a', () => true);
    const latest = await loginCodexAccount('account-a', () => true);
    expect(latest).toMatchObject({ ok: true, identityChanged: false });
    const home = codexAccountHome('account-a');
    const published = ['auth.json', 'account.json', 'config.toml']
      .map(file => fs.readFileSync(path.join(home, file), 'utf8'));
    expect(stale.rollbackCredentials?.()).toBe(false);
    expect(['auth.json', 'account.json', 'config.toml']
      .map(file => fs.readFileSync(path.join(home, file), 'utf8'))).toEqual(published);
    expect(published[0]).toBe(state.raw);
    expect(codexAccountState('account-a')).toMatchObject({
      authenticated: true,
      identity: 'person-a@example.test',
    });
    expect(latest.rollbackCredentials?.()).toBe(true);
    expect(stale.rollbackCredentials?.()).toBe(false);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe(state.raw);
  });
  it('keeps an invalidation recorded after the login was published', async () => {
    const result = await loginCodexAccount('account-a', () => true);
    const marker = path.join(codexAccountHome('account-a'), 'invalidated');
    fs.writeFileSync(marker, 'refresh_token_revoked');
    expect(result.rollbackCredentials?.()).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('refresh_token_revoked');
    expect(fs.readFileSync(path.join(codexAccountHome('account-a'), 'auth.json'), 'utf8')).toBe(state.raw);
  });
  it.each(['disconnected', 'invalidated'])('rejects rollback when an absent %s marker has been replaced by a link', async (name) => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const marker = path.join(home, name);
    fs.writeFileSync(marker, 'previous marker');
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    expect(fs.existsSync(marker)).toBe(false);
    const missing = path.join(state.root, 'absent-marker');
    fs.symlinkSync(missing, marker, 'file');
    expect(result.rollbackCredentials?.()).toBe(false);
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.lstatSync(marker).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe(state.raw);
  });
  it.each(['account.json', 'config.toml'])('leaves linked %s and the published credentials unchanged on rollback', async (name) => {
    await loginCodexAccount('account-a', () => true);
    const home = codexAccountHome('account-a');
    const entry = path.join(home, name);
    const target = path.join(state.root, name);
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    expect(result).toMatchObject({ ok: true, identityChanged: true });
    fs.renameSync(entry, target);
    fs.symlinkSync(target, entry, 'file');
    const published = fs.readFileSync(target);
    expect(result.rollbackCredentials?.()).toBe(false);
    expect(fs.readFileSync(target)).toEqual(published);
    expect(fs.lstatSync(entry).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe(state.raw);
  });
  it.each([false, true])('resynchronizes rollback quota reads only for the original owner (owner changed: %s)', async (ownerChanged) => {
    await loginCodexAccount('account-a', () => true);
    state.raw = credential('person-b');
    const result = await loginCodexAccount('account-a', () => true);
    const events: string[] = [];
    vi.mocked(broadcastCodexAccountAuthStarted).mockImplementationOnce(() => {
      events.push(`start:${codexAccountState('account-a').identity}`);
    });
    vi.mocked(broadcastCodexAccountAuthReady).mockImplementationOnce(() => {
      events.push(`ready:${codexAccountState('account-a').identity}`);
    });
    if (ownerChanged) state.owner = { dataOwnerId: 'owner-b', generation: 2 };
    expect(result.rollbackCredentials?.()).toBe(true);
    expect(events).toEqual(ownerChanged ? [] : [
      'start:person-a@example.test', 'ready:person-a@example.test',
    ]);
    state.owner = { dataOwnerId: 'owner-a', generation: 1 };
    expect(codexAccountState('account-a').identity).toBe('person-a@example.test');
  });
  it('cancels a pending login without installing its credentials', async () => {
    state.hold = true;
    const pending = loginCodexAccount('account-a', () => true);
    await vi.waitFor(() => expect(state.child).not.toBeNull());
    cancelCodexAccountLogin('account-a');
    expect(await pending).toMatchObject({ ok: false, reason: 'login_cancelled' });
    expect(codexAccountState('account-a').authenticated).toBe(false);
  });
  it('stops its own login program on abort even after Cindy switched accounts', async () => {
    state.hold = true;
    const stop = new AbortController();
    const pending = loginCodexAccount('account-a', () => true, undefined, { signal: stop.signal });
    await vi.waitFor(() => expect(state.child).not.toBeNull());
    state.owner = { dataOwnerId: 'owner-b', generation: 2 };
    stop.abort();
    expect(await pending).toMatchObject({ ok: false, reason: 'login_cancelled' });
    state.owner = { dataOwnerId: 'owner-a', generation: 1 };
    expect(codexAccountState('account-a').authenticated).toBe(false);
  });
  it('never starts the login program when it was aborted beforehand', async () => {
    const result = await loginCodexAccount('account-a', () => true, undefined, { signal: AbortSignal.abort() });
    expect(result).toMatchObject({ ok: false, reason: 'login_cancelled' });
    expect(state.child).toBeNull();
  });
});
