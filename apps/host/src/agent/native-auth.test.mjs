import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCodexLocalCliAuth, createClaudeGatewayAuth } from './runtime.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { createHostCodexCredentials } from './codex-credentials.ts';
import { buildClaudeEnv } from '../../../../packages/maker-core/src/agents/claude-code/env-builder.ts';
import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/claude-gateway-config.ts';
import { CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/codex-gateway-config.ts';
import { writeInvalidatedSystemCodexAuthMarker } from '../../../desktop/src/main/maker-host/codex-auth-invalidation.ts';
import { publishClaudeCliLoginStatus, resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { createClaudeNativeCli } from '../../../desktop/src/main/maker-host/claude-native-cli.ts';

test('Codex uses only its isolated home and requires the current account binding', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-native-auth-'));
  const home = path.join(profile, 'codex-home');
  try {
    configureHostOwner({ userDataDir: profile, ownerId: 'native-auth-owner-a' });
    const auth = createCodexLocalCliAuth({ credential: 'fixture-gateway' }, async () => { throw Error('Unexpected route'); }, home);
    assert.equal((await auth.getAuthEnv()).CODEX_HOME, home);
    assert.equal((await auth.getState({ providerId: 'openai' })).authenticated, false);
    assert.equal(fs.statSync(home).isDirectory(), true, 'first spawn creates its isolated Codex home');
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-token' } }), { mode: 0o600 });
    assert.equal((await auth.getState({ providerId: 'openai' })).authenticated, false, 'file presence is not account authorization');
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    assert.equal((await auth.getState({ providerId: 'openai' })).authSource, 'oauth');
    unbindNativeProviderAuth('openai', { revoked: true });
    assert.equal((await auth.getState({ providerId: 'openai' })).authenticated, false);
    assert.equal((await auth.getState({ credentialMode: 'gateway-key' })).authSource, 'api-key');
    configureHostOwner({ userDataDir: profile, ownerId: 'native-auth-owner-b' });
    assert.equal((await auth.getState({ providerId: 'openai' })).authenticated, false);
  } finally {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('a Codex task on a third-party source passes as the desktop does, whatever the default login is', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-native-auth-provider-oauth-'));
  const home = path.join(profile, 'codex-home');
  try {
    configureHostOwner({ userDataDir: profile, ownerId: 'native-auth-provider-oauth' });
    fs.mkdirSync(home, { recursive: true });
    writeInvalidatedSystemCodexAuthMarker(home, path.join(profile, 'system', 'auth.json'), 'token_revoked', path.join(home, 'auth.json'), 'instance-isolated');
    const state = { authenticated: true, identity: 'Provider OAuth · Proxy', authSource: 'api-key' };
    for (const [credential, key] of [[null, CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY], ['fixture-gateway', 'fixture-gateway']]) {
      const auth = createCodexLocalCliAuth({ credential }, async () => { throw Error('Unexpected route'); }, home);
      assert.deepEqual(await auth.getState({ credentialMode: 'provider-oauth' }), state);
      assert.deepEqual(await auth.getAuthEnv({ credentialMode: 'provider-oauth' }), { CODEX_HOME: home, XDT_CODEX_API_KEY: key });
    }
  } finally {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('an independent Codex account task gets its own home in both forms the agent passes', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-native-auth-account-'));
  const home = path.join(profile, 'codex-home');
  const accountHome = path.join(profile, 'codex-accounts', 'account-fixture');
  try {
    configureHostOwner({ userDataDir: profile, ownerId: 'native-auth-account' });
    const accounts = { isCodexAccountProvider: id => id === 'openai' || id === 'codex-account-fixture',
      codexAccountState: () => ({ authenticated: true, authSource: 'oauth' }), codexAccountHome: () => accountHome };
    const auth = createCodexLocalCliAuth({ credential: 'fixture-gateway' }, async () => { throw Error('Unexpected route'); }, home, accounts);
    assert.deepEqual(await auth.getAuthEnv({ providerId: 'codex-account-fixture', credentialMode: 'oauth-bearer' }), { CODEX_HOME: accountHome });
    const account = { assertCurrent() {}, configDir: accountHome, readState: async () => ({ authenticated: true }) };
    assert.deepEqual(await auth.getAuthEnv({ credentialMode: 'oauth-bearer', nativeSubscriptionAccount: account }), { CODEX_HOME: accountHome });
    assert.deepEqual(await auth.getAuthEnv({ providerId: 'openai', credentialMode: 'oauth-bearer' }), { CODEX_HOME: home });
  } finally {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('host-owned Codex requests cannot reuse credentials after refresh, disconnect or account change', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-codex-dispatch-'));
  const home = path.join(profile, 'codex-home');
  try {
    configureHostOwner({ userDataDir: profile, ownerId: 'request-owner' });
    fs.mkdirSync(home);
    const write = token => fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
      tokens: { access_token: token, account_id: 'fixture-workspace' },
    }), { mode: 0o600 });
    write('fixture-token-1');
    const auth = createHostCodexCredentials(profile, {
      codexAccountState: () => ({ authenticated: false }),
      codexAccountHome: () => { throw new Error('Unexpected independent account lookup'); },
    });
    await assert.rejects(auth.readForDispatch(), /requires login/);
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    const first = await auth.readForDispatch();
    assert.equal(first.canDispatch(), true);
    write('fixture-token-2');
    assert.equal(first.canDispatch(), false);
    const refreshed = await auth.readForDispatch();
    assert.equal(refreshed.accessToken, 'fixture-token-2');
    unbindNativeProviderAuth('openai', { revoked: true });
    assert.equal(refreshed.canDispatch(), false);
    await assert.rejects(auth.readForDispatch(), /requires login/);
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    const reconnected = await auth.readForDispatch();
    configureHostOwner({ userDataDir: profile, ownerId: 'other-request-owner' });
    assert.equal(reconnected.canDispatch(), false);
    await assert.rejects(auth.readForDispatch(), /requires login/);
  } finally {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('explicit Claude subscription never receives the Cindy gateway key', async () => {
  const auth = createClaudeGatewayAuth({ credential: 'fixture-gateway' });
  assert.deepEqual(await auth.getAuthEnv({ providerId: 'anthropic' }), {});
  assert.deepEqual(await auth.getAuthEnv({ credentialMode: 'oauth-bearer' }), {});
  assert.equal((await auth.getAuthEnv({ providerId: 'xd' })).ANTHROPIC_API_KEY, 'fixture-gateway');
  assert.equal((await createClaudeGatewayAuth(null).getState({ providerId: 'xd' })).authenticated, false);
});

test('through the loopback proxy, Claude carries only the proxy secrets, each paired with the loopback address', async () => {
  const PROXY = 'http://127.0.0.1:4545';
  const UPSTREAM = 'https://gateway.invalid';
  let ready = false;
  const proxy = { isReady: () => ready, endpoint: () => (ready ? PROXY : UPSTREAM),
    inboundSecret: () => 'runtime-secret-fixture', gatewayInboundSecret: () => 'gateway-secret-fixture' };
  const auth = createClaudeGatewayAuth({ credential: 'fixture-gateway' }, async () => {
    throw new Error('the proxy routes explicit sources; the adapter must not resolve them');
  }, undefined, proxy);
  assert.deepEqual(await auth.getAuthEnv({ credentialMode: 'provider-oauth', providerId: 'cprov-fixture' }),
    { ANTHROPIC_API_KEY: CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY });
  assert.deepEqual(await auth.getState({ credentialMode: 'provider-oauth', providerId: 'cprov-fixture' }),
    { authenticated: false, errorReason: 'proxy_not_ready' });
  assert.deepEqual(await auth.getAuthEnv({ credentialMode: 'gateway-key' }), { ANTHROPIC_API_KEY: 'fixture-gateway' });
  assert.deepEqual(await auth.getAuthEnv({}), { ANTHROPIC_API_KEY: 'fixture-gateway' });
  assert.equal(await auth.getOneShotAuth(), null, 'the desktop fallback: the key on the engine endpoint');
  ready = true;
  assert.equal((await auth.getState({ credentialMode: 'provider-oauth', providerId: 'cprov-fixture' })).authenticated, true);
  assert.deepEqual(await auth.getAuthEnv({ credentialMode: 'provider-oauth', providerId: 'cprov-fixture' }),
    { ANTHROPIC_API_KEY: 'runtime-secret-fixture', ANTHROPIC_BASE_URL: PROXY });
  assert.deepEqual(await auth.getAuthEnv({ credentialMode: 'gateway-key' }), { ANTHROPIC_API_KEY: 'gateway-secret-fixture', ANTHROPIC_BASE_URL: PROXY });
  assert.deepEqual(await auth.getAuthEnv({}), { ANTHROPIC_API_KEY: 'gateway-secret-fixture', ANTHROPIC_BASE_URL: PROXY });
  assert.deepEqual(await auth.getAuthEnv({ providerId: 'anthropic', credentialMode: 'oauth-bearer' }), {});
  assert.deepEqual(await auth.getOneShotAuth(), { apiKey: 'gateway-secret-fixture', baseURL: PROXY });
  const noKey = createClaudeGatewayAuth(null, undefined, undefined, proxy);
  assert.deepEqual(await noKey.getState({ credentialMode: 'gateway-key' }), { authenticated: false, errorReason: 'no_key' });
  assert.deepEqual(await noKey.getAuthEnv({ credentialMode: 'gateway-key' }), {});
  assert.equal(await noKey.getOneShotAuth(), null);

  const spawn = async (flip) => {
    let read = false;
    const runtimeConfig = { get endpoint() { const value = proxy.endpoint(); if (!read) { read = true; ready = flip(ready); } return value; } };
    const env = await buildClaudeEnv(auth, runtimeConfig, { credentialMode: 'gateway-key' });
    return [env.ANTHROPIC_BASE_URL, env.ANTHROPIC_API_KEY];
  };
  ready = false;
  assert.deepEqual(await spawn(() => true), [PROXY, 'gateway-secret-fixture'], 'became ready: the secret with the loopback address');
  ready = true;
  assert.deepEqual(await spawn(() => false), [PROXY, 'fixture-gateway'], 'stopped: the key itself, never the secret');
  ready = false;
  assert.deepEqual(await spawn(() => false), [UPSTREAM, 'fixture-gateway'], 'never ready: the key on the upstream, as on the desktop');
});

test('while a desktop uses the profile, the Claude state starts no CLI: the status read before, or unknown', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-native-auth-held-'));
  t.after(() => { resetClaudeCliLoginStatusForTest(); configureHostOwner({ userDataDir: profile, ownerId: null }); fs.rmSync(profile, { recursive: true, force: true }); });
  configureHostOwner({ userDataDir: profile, ownerId: 'native-auth-owner-held' });
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  let spawns = 0;
  const cli = { readClaudeCliLoginStatus: async () => { spawns++; return { loggedIn: true }; }, claudeCliNetworkEnv: async () => ({}) };
  const proxy = { isReady: () => true, endpoint: () => 'http://127.0.0.1:4545', inboundSecret: () => 'runtime-secret-fixture',
    gatewayInboundSecret: () => 'gateway-secret-fixture' };
  let held = true;
  const lanes = { direct: createClaudeGatewayAuth(null, undefined, cli, null, undefined, () => held),
    proxy: createClaudeGatewayAuth(null, undefined, cli, proxy, undefined, () => held) };
  resetClaudeCliLoginStatusForTest();
  for (const [lane, auth] of Object.entries(lanes)) {
    assert.deepEqual(await auth.getState(), { authenticated: false, errorReason: 'HOST_PROFILE_IN_USE_BY_DESKTOP' }, lane);
  }
  assert.equal(spawns, 0, 'no claude auth status while held');
  for (const loggedIn of [true, false]) {
    publishClaudeCliLoginStatus({ loggedIn });
    for (const [lane, auth] of Object.entries(lanes)) {
      const state = await auth.getState();
      assert.equal(state.authenticated, loggedIn, `${lane}, signed in: ${loggedIn}`);
      assert.notEqual(state.errorReason, 'HOST_PROFILE_IN_USE_BY_DESKTOP', lane);
    }
  }
  assert.equal(spawns, 0, 'no claude auth status while held');
  held = false;
  resetClaudeCliLoginStatusForTest();
  for (const auth of Object.values(lanes)) await auth.getState();
  assert.equal(spawns, 2);
});

test('host Claude proxy auth peekState enforces owner fence and getState forces refresh on cached logged-out status', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-native-auth-fence-'));
  t.after(() => { resetClaudeCliLoginStatusForTest(); configureHostOwner({ userDataDir: profile, ownerId: null }); fs.rmSync(profile, { recursive: true, force: true }); });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-one' });
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  const calls = [];
  const cli = {
    readClaudeCliLoginStatus: async (opts) => { calls.push(opts); return { loggedIn: true }; },
    claudeCliNetworkEnv: async () => ({}),
  };
  const proxy = { isReady: () => true, endpoint: () => 'http://127.0.0.1:4545', inboundSecret: () => 'runtime-secret-fixture',
    gatewayInboundSecret: () => 'gateway-secret-fixture' };
  const auth = createClaudeGatewayAuth(null, undefined, cli, proxy);
  publishClaudeCliLoginStatus({ loggedIn: false });
  assert.deepEqual(await auth.getState({ credentialMode: 'oauth-bearer' }), {
    authenticated: true, identity: 'Claude.ai · OAuth', authSource: 'oauth',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxAgeMs, 0);
  assert.equal(calls[0].force, true);
  assert.equal(typeof calls[0].canProbe, 'function');
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-two' });
  assert.deepEqual(await auth.peekState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false, errorReason: 'owner_changed',
  });
});

test('host direct Claude auth peekState uses SWR without force, honors profile hold and owner fence, while getState forces negative-cache refresh', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-native-auth-direct-peek-'));
  t.after(() => { resetClaudeCliLoginStatusForTest(); configureHostOwner({ userDataDir: profile, ownerId: null }); fs.rmSync(profile, { recursive: true, force: true }); });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-direct-one' });
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  const calls = [];
  let held = false;
  const cli = {
    readClaudeCliLoginStatus: async (opts) => {
      calls.push(opts);
      if (opts?.force) {
        publishClaudeCliLoginStatus({ loggedIn: true });
        return { loggedIn: true };
      }
      return { loggedIn: false };
    },
    claudeCliNetworkEnv: async () => ({}),
  };
  const auth = createClaudeGatewayAuth(null, undefined, cli, null, undefined, () => held);
  publishClaudeCliLoginStatus({ loggedIn: false });
  assert.deepEqual(await auth.peekState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false, errorReason: 'not_connected',
  });
  assert.deepEqual(await auth.peekState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false, errorReason: 'not_connected',
  });
  assert.deepEqual(calls, [
    { maxAgeMs: 30_000, staleWhileRevalidate: true },
    { maxAgeMs: 30_000, staleWhileRevalidate: true },
  ]);

  held = true;
  resetClaudeCliLoginStatusForTest();
  assert.deepEqual(await auth.peekState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false, errorReason: 'HOST_PROFILE_IN_USE_BY_DESKTOP',
  });
  assert.equal(calls.length, 2);

  held = false;
  publishClaudeCliLoginStatus({ loggedIn: false });
  assert.deepEqual(await auth.getState({ credentialMode: 'oauth-bearer' }), {
    authenticated: true, authSource: 'oauth', identity: 'Claude subscription',
  });
  assert.equal(calls[2].maxAgeMs, 0);
  assert.equal(calls[2].force, true);
  assert.equal(typeof calls[2].canProbe, 'function');

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-direct-two' });
  assert.deepEqual(await auth.peekState({ credentialMode: 'oauth-bearer' }), {
    authenticated: false, errorReason: 'owner_changed',
  });
});

for (const useProxy of [false, true]) {
  test(`host Claude ${useProxy ? 'proxy' : 'direct'} forced refresh skips second CLI probe if profile becomes held or owner changes while waiting`, async t => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), `host-native-auth-queue-hold-${useProxy ? 'proxy' : 'direct'}-`));
    t.after(() => {
      resetClaudeCliLoginStatusForTest();
      configureHostOwner({ userDataDir: profile, ownerId: null });
      fs.rmSync(profile, { recursive: true, force: true });
    });
    configureHostOwner({ userDataDir: profile, ownerId: `owner-hold-${useProxy ? 'proxy' : 'direct'}` });
    bindNativeProviderAuth('anthropic', { sharedSystem: true });

    let spawns = 0;
    let releaseProbe;
    let probeEntered;
    const resetProbeGate = () => {
      let mark;
      let done;
      probeEntered = new Promise(resolve => { mark = resolve; });
      const wait = new Promise(resolve => { done = resolve; });
      releaseProbe = { mark, done, wait };
    };
    resetProbeGate();
    const cli = createClaudeNativeCli({
      binaryPath: () => '/usr/bin/claude',
      resolveOutboundProxy: async () => null,
      readStatus: async () => {
        spawns += 1;
        releaseProbe.mark();
        await releaseProbe.wait;
        return { loggedIn: false };
      },
    });
    t.after(() => cli.resetClaudeNativeCliForTest());

    const proxy = useProxy
      ? {
          isReady: () => true,
          endpoint: () => 'http://127.0.0.1:4545',
          inboundSecret: () => 'runtime-secret-fixture',
          gatewayInboundSecret: () => 'gateway-secret-fixture',
        }
      : null;

    let held = false;
    const auth = createClaudeGatewayAuth(null, undefined, cli, proxy, undefined, () => held);
    const seedStaleLoggedOut = () => {
      const realNow = Date.now;
      try {
        Date.now = () => realNow() - 120_000;
        publishClaudeCliLoginStatus({ loggedIn: false });
      } finally {
        Date.now = realNow;
      }
    };

    seedStaleLoggedOut();
    const peekResult = await auth.peekState({ credentialMode: 'oauth-bearer' });
    assert.equal(peekResult.authenticated, false);
    await probeEntered;
    assert.equal(spawns, 1);

    const strictWhileHeld = auth.getState({ credentialMode: 'oauth-bearer' });
    held = true;
    releaseProbe.done();
    const heldState = await strictWhileHeld;
    assert.equal(spawns, 1);
    assert.equal(heldState.authenticated, false);

    held = false;
    resetProbeGate();
    seedStaleLoggedOut();
    await auth.peekState({ credentialMode: 'oauth-bearer' });
    await probeEntered;
    assert.equal(spawns, 2);

    const strictOwnerChanged = auth.getState({ credentialMode: 'oauth-bearer' });
    configureHostOwner({ userDataDir: profile, ownerId: `owner-hold-next-${useProxy ? 'proxy' : 'direct'}` });
    releaseProbe.done();
    const ownerChangedState = await strictOwnerChanged;
    assert.equal(spawns, 2);
    assert.deepEqual(ownerChangedState, { authenticated: false, errorReason: 'owner_changed' });
  });
}
