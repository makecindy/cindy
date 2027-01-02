import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writeDisabledEnginesFile } from '../../../desktop/src/main/agent-binaries/disabledEnginesCore.js';
import { configureHostOwner, readClaudeSubscriptionState } from './claude-auth.mjs';
import { bundledHarnessBinary, createHostHarnessBinaries } from './harness-binary.js';
import { createHostHarnessVersionReader } from './harness-version.js';
import { createHostMcpRuntime } from './mcp-runtime.js';
import { createHostAgentGraph } from './runtime.js';

const SKIP_POSIX = process.platform === 'win32' ? 'Fixture uses POSIX executable scripts' : false;
const TEST_TIMEOUT_MS = 20_000;
const UNINSTALLED = { message: /^(Claude Code|Codex) — Uninstalled from this computer\./ };

type ManagedKind = 'claude-code' | 'codex';

function writeFakeCli(file: string, spawnMarker: string, version: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> "${spawnMarker}"`,
      `if [ "$1" = "--version" ]; then printf '%s\\n' '${version}'; exit 0; fi`,
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then printf \'{"loggedIn":true,"authMethod":"claude.ai"}\\n\'; exit 0; fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
}

function createFixture(t: test.TestContext, disabledEnginesEnv?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-cli-uninstalled-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const harnessRoot = path.join(root, 'harnesses');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const markers: Record<ManagedKind, string> = {
    'claude-code': path.join(root, 'claude-spawned.log'),
    codex: path.join(root, 'codex-spawned.log'),
  };
  const packaged: Record<ManagedKind, string> = {
    'claude-code': bundledHarnessBinary('claude-code', harnessRoot),
    codex: bundledHarnessBinary('codex', harnessRoot),
  };
  writeFakeCli(packaged['claude-code'], markers['claude-code'], '2.1.0 (Claude Code)');
  writeFakeCli(packaged.codex, markers.codex, 'codex-cli 0.180.0');
  const binaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => harnessRoot,
    onUnavailable: () => assert.fail('unexpected unavailable callback'),
    disabledEnginesEnv: () => disabledEnginesEnv,
  });
  const tryLaunch = (kind: ManagedKind): string | null => {
    try { return binaries.launchPath(kind); }
    catch { return null; }
  };
  const managed = (status: Record<string, boolean>) => ({ 'claude-code': status['claude-code'], codex: status.codex });
  return { root, profile, harnessRoot, workspaceDir, markers, packaged, binaries, tryLaunch, managed };
}

test('an engine uninstalled on this computer is reported missing although the Host package carries its own copy', {
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const f = createFixture(t);
  writeDisabledEnginesFile(f.profile, ['claude-code']);

  assert.deepEqual(f.managed(f.binaries.status()), { 'claude-code': false, codex: true });
  assert.deepEqual(f.managed(await f.binaries.readStatus()), { 'claude-code': false, codex: true });

  await f.binaries.resolve();
  assert.deepEqual(f.managed(f.binaries.status()), { 'claude-code': false, codex: true });
  assert.deepEqual(f.managed(await f.binaries.readStatus()), { 'claude-code': false, codex: true });
  assert.equal(f.binaries.isDisabled('claude-code'), true);
  assert.equal(f.binaries.isDisabled('codex'), false);
  assert.throws(() => f.binaries.launchPath('claude-code'), UNINSTALLED);
  assert.equal(f.binaries.launchPath('codex'), f.packaged.codex);

  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-cli-uninstalled-probe' });
  const probe = await readClaudeSubscriptionState({
    binary: () => f.tryLaunch('claude-code'),
    env: { PATH: process.env.PATH },
    timeoutMs: 5_000,
  });
  assert.equal(probe.cliLoggedIn, false);
  assert.equal(fs.existsSync(f.markers['claude-code']), false);

  writeDisabledEnginesFile(f.profile, []);
  assert.equal(f.binaries.launchPath('claude-code'), f.packaged['claude-code']);
  assert.deepEqual(f.managed(f.binaries.status()), { 'claude-code': true, codex: true });
});

test('Host agent status and task start treat an uninstalled engine as missing and never run it', {
  skip: SKIP_POSIX,
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const f = createFixture(t);
  writeDisabledEnginesFile(f.profile, ['claude-code']);
  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-cli-uninstalled-graph' });
  await f.binaries.resolve();

  const rgDir = path.join(f.harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, 'rg'), '', { mode: 0o755 });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const config = {
    grok: {
      hasGrokOAuthLogin: () => false,
      grokAccountIdentity: () => null,
      peekGrokAccessToken: () => null,
      getGrokAccessToken: async () => null,
      setGrokAuthInvalidatedHandler: () => {},
      invalidateGrokAuth: async () => {},
    },
    list: async () => [],
    publicViews: async () => [],
    currentViews: () => [],
    readKey: () => null,
    readHeaders: () => null,
    oauth: { readCachedGenericOAuthAccessToken: () => null, readGenericOAuthAccessToken: async () => null },
    codexAccounts: {
      setCodexAccountRetirement: () => {},
      isCodexAccountProvider: () => false,
      isOpenAiSubscriptionProviderId: () => false,
      isCodexAccountLoginActive: () => false,
      codexAccountHome: () => path.join(f.profile, 'codex-home'),
      codexAccountState: () => ({ authenticated: false }),
      invalidateCodexAccount: async () => {},
    },
  };
  const graph = createHostAgentGraph({
    userDataDir: f.profile,
    harnessRoot: f.harnessRoot,
    gateway: { credential: 'gw-test-key', endpoint: 'http://127.0.0.1:1' } as never,
    binaryPath: () => f.binaries.launchPath('claude-code'),
    mcpRuntime: mcp,
    mcpProviders: [],
    storage: {} as never,
    providerConfig: config as never,
  });
  t.after(() => graph.maker.shutdown?.());

  assert.deepEqual(
    await graph.maker.getAgentStatus('claude-code', { binaryOnly: true }),
    { binaryReady: false, binaryPath: null, authReady: false },
  );
  await assert.rejects(
    () => graph.agent!.startSession({ workingDir: f.workspaceDir, model: 'claude-sonnet-4-6' }),
    UNINSTALLED,
  );
  assert.equal(fs.existsSync(f.markers['claude-code']), false);

  writeDisabledEnginesFile(f.profile, []);
  assert.deepEqual(
    await graph.maker.getAgentStatus('claude-code', { binaryOnly: true }),
    { binaryReady: true, binaryPath: f.packaged['claude-code'], authReady: false },
  );
});

test('the version check reports an uninstalled engine as uninstalled without running it or asking for updates', {
  skip: SKIP_POSIX,
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const f = createFixture(t);
  writeDisabledEnginesFile(f.profile, ['codex']);
  await f.binaries.resolve();
  let manifestLookups = 0;
  const readVersion = createHostHarnessVersionReader({
    binaries: f.binaries,
    isRuntimeReady: () => true,
    profileDir: f.profile,
    manifestBaseUrl: () => {
      manifestLookups += 1;
      return undefined;
    },
  });

  assert.deepEqual(await readVersion('codex', true, AbortSignal.timeout(5_000)), {
    kind: 'codex',
    binaryPath: null,
    version: null,
    latestVersion: null,
    updateAvailable: false,
    latestCheckFailed: false,
    error: 'engine_disabled',
  });
  assert.equal(manifestLookups, 0);
  assert.equal(fs.existsSync(f.markers.codex), false);

  const claude = await readVersion('claude-code', false, AbortSignal.timeout(5_000));
  assert.equal(claude.binaryPath, f.packaged['claude-code']);
  assert.equal(claude.error, undefined);
  assert.match(claude.version ?? '', /2\.1\.0/);
});

test('an engine turned off by CINDY_DISABLED_ENGINES is missing on Host and says why', {
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const f = createFixture(t, 'codex');
  await f.binaries.resolve();

  assert.deepEqual(f.managed(f.binaries.status()), { 'claude-code': true, codex: false });
  assert.deepEqual(f.managed(await f.binaries.readStatus()), { 'claude-code': true, codex: false });
  assert.equal(f.binaries.isDisabled('codex'), true);
  assert.equal(f.binaries.isDisabled('pi'), false);
  assert.throws(() => f.binaries.launchPath('codex'), { message: /^Codex — Disabled by environment variable\./ });
  assert.equal(f.binaries.launchPath('claude-code'), f.packaged['claude-code']);
});
