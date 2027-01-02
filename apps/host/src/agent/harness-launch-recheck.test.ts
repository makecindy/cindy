import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AGENT_BINARY_LAYOUT } from '../../../desktop/src/main/agent-binaries/binaryStatus.js';
import { httpServersForTask } from '../../../desktop/src/main/remote-agent/controller/execServerHttpServers.js';
import { EXEC_SERVER_WS_PATH, ExecServerRelay } from '../../../desktop/src/main/remote-agent/controller/execServerRelay.js';
import { ExecutorWorkspace } from '../../../desktop/src/main/remote-agent/executor/workspace.js';
import type { RemoteAgentPushFrame } from '@cindy/device-link';
import { configureHostOwner, readClaudeSubscriptionState } from './claude-auth.mjs';
import { createHostCodexRuntime } from './codex-runtime.js';
import { createHostHarnessBinaries } from './harness-binary.js';
import { createHostMcpRuntime } from './mcp-runtime.js';
import { createHostAgentGraph } from './runtime.js';
import { createHostScheduleAgentStarter } from './scheduler-agent-starter.js';
import { createHostGroupStorage } from '../assembly/provider-group-storage.js';

const SKIP_POSIX = process.platform === 'win32' ? 'Fixture uses POSIX executable scripts' : false;
const TEST_TIMEOUT_MS = 20_000;

function writeFakeClaudeScript(file: string, spawnMarker: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> "${spawnMarker}"`,
      'if [ "$1" = "--version" ]; then printf "2.1.0 (Claude Code)\\n"; exit 0; fi',
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then printf \'{"loggedIn":true,"authMethod":"claude.ai"}\\n\'; exit 0; fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
}

function writeFakeCodexScript(file: string, spawnMarker: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const helperPath = `${file}.helper.cjs`;
  fs.writeFileSync(helperPath, [
    `const fs = require('node:fs');`,
    `const rl = require('node:readline');`,
    `fs.appendFileSync(${JSON.stringify(spawnMarker)}, process.argv.slice(2).join(' ') + '\\n');`,
    `if (process.argv[2] === '--version') { process.stdout.write('codex-cli 0.180.0\\n'); process.exit(0); }`,
    `if (process.argv[2] === 'exec-server') {`,
    `  rl.createInterface({ input: process.stdin }).on('line', line => {`,
    `    let msg; try { msg = JSON.parse(line); } catch { return; }`,
    `    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');`,
    `    else if (msg.method === 'environmentConfig/read') process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');`,
    `  });`,
    `} else { process.exit(0); }`,
    '',
  ].join('\n'));
  fs.writeFileSync(
    file,
    `#!/bin/sh\nexec "${process.execPath}" "${helperPath}" "$@"\n`,
    { mode: 0o700 },
  );
}

function createFixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-launch-recheck-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const customRoot = path.join(root, 'custom-engines');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(customRoot, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const markerFile = path.join(customRoot, '.cindy-managed-engines');
  fs.writeFileSync(markerFile, '');
  fs.writeFileSync(path.join(profile, 'managed-engine-root.json'), JSON.stringify({ root: customRoot }));

  const claudeMarker = path.join(root, 'claude-spawned.log');
  const codexMarker = path.join(root, 'codex-spawned.log');

  const claudeDir = path.join(customRoot, AGENT_BINARY_LAYOUT['claude-code'].installSubdir, '2.1.0');
  const claudeBin = path.join(claudeDir, AGENT_BINARY_LAYOUT['claude-code'].binaryName);
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.verified'), '');
  writeFakeClaudeScript(claudeBin, claudeMarker);

  const codexDir = path.join(customRoot, AGENT_BINARY_LAYOUT.codex.installSubdir, '0.180.0');
  const codexBin = path.join(codexDir, AGENT_BINARY_LAYOUT.codex.binaryName);
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, '.verified'), '');
  writeFakeCodexScript(codexBin, codexMarker);

  const binaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(root, 'no-bundled'),
    onUnavailable: () => assert.fail('unexpected unavailable callback'),
  });

  const tryLaunch = (kind: 'claude-code' | 'codex'): string | undefined => {
    try { return binaries.launchPath(kind); }
    catch { return undefined; }
  };

  return {
    root,
    profile,
    customRoot,
    workspaceDir,
    markerFile,
    claudeBin,
    codexBin,
    claudeMarker,
    codexMarker,
    binaries,
    tryLaunch,
  };
}

test('subscription probe re-validates launchPath on demand and skips spawn once marker is removed', {
  skip: SKIP_POSIX,
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const f = createFixture(t);
  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-recheck-sub' });
  const resolved = await f.binaries.resolve();
  assert.deepEqual(resolved, { 'claude-code': true, codex: true, pi: null });

  const before = await readClaudeSubscriptionState({
    binary: () => f.tryLaunch('claude-code') ?? null,
    env: { PATH: process.env.PATH },
    timeoutMs: 5_000,
  });
  assert.equal(before.cliLoggedIn, true);
  assert.equal(fs.existsSync(f.claudeMarker), true);

  fs.unlinkSync(f.claudeMarker);
  fs.unlinkSync(f.markerFile);

  const after = await readClaudeSubscriptionState({
    binary: () => f.tryLaunch('claude-code') ?? null,
    env: { PATH: process.env.PATH },
    timeoutMs: 5_000,
  });
  assert.equal(after.cliLoggedIn, false);
  assert.equal(fs.existsSync(f.claudeMarker), false);
});

test('local Codex runtime and Host agent graph re-validate launchPath and refuse execution once marker is removed', {
  skip: SKIP_POSIX,
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const f = createFixture(t);
  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-recheck-local' });
  await f.binaries.resolve();

  const harnessRoot = path.join(f.root, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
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
  const modelAccess = {
    gateway: { credential: 'gw-test-key', endpoint: 'http://127.0.0.1:1' },
    isReplacedKey: () => false,
    reportRejectedKey: () => {},
  };

  const codexRuntime = createHostCodexRuntime({
    profileDir: f.profile,
    binaryPath: () => f.binaries.launchPath('codex'),
    config: config as never,
    modelAccess: modelAccess as never,
    groupStorage: createHostGroupStorage(() => null),
    mcp,
    publish: () => {},
  });
  t.after(() => codexRuntime.close());

  const graph = createHostAgentGraph({
    userDataDir: f.profile,
    harnessRoot,
    gateway: modelAccess.gateway as never,
    binaryPath: () => f.binaries.launchPath('claude-code'),
    codexBinaryPath: () => f.binaries.launchPath('codex'),
    codexRuntime,
    mcpRuntime: mcp,
    mcpProviders: [],
    storage: {} as never,
    providerConfig: config as never,
  });
  t.after(() => graph.maker.shutdown?.());

  const readDeps = (agent: unknown) => (agent as { deps: { binaryPath: string } }).deps;
  assert.equal(readDeps(graph.agent).binaryPath, f.claudeBin);
  assert.equal(readDeps(graph.codex).binaryPath, f.codexBin);
  const preparedBefore = await codexRuntime.deps.prepareCodexExtraSpawnConfig!([], {
    hostPurpose: 'control-plane',
    credentialMode: 'gateway-key',
  } as never);
  assert.equal(preparedBefore.codexProxyActive, true);

  fs.unlinkSync(f.claudeMarker);
  fs.unlinkSync(f.codexMarker);
  fs.unlinkSync(f.markerFile);

  assert.throws(() => readDeps(graph.agent).binaryPath, /custom engine directory/);
  assert.throws(() => readDeps(graph.codex).binaryPath, /custom engine directory/);
  await assert.rejects(
    () => codexRuntime.deps.prepareCodexExtraSpawnConfig!([], {
      hostPurpose: 'control-plane',
      credentialMode: 'gateway-key',
    } as never),
    /custom engine directory/,
  );
  await assert.rejects(
    () => graph.codex!.startSession({ workingDir: f.workspaceDir, model: 'gpt-5.4' }),
    /custom engine directory/,
  );
  await assert.rejects(
    () => graph.agent!.startSession({ workingDir: f.workspaceDir, model: 'claude-sonnet-4-6' }),
    /custom engine directory/,
  );
  assert.equal(fs.existsSync(f.claudeMarker), false);
  assert.equal(fs.existsSync(f.codexMarker), false);
});

test('scheduled starter and remote exec-server paths re-validate codex launchPath and never spawn after marker removal', {
  skip: SKIP_POSIX,
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const f = createFixture(t);
  configureHostOwner({ userDataDir: f.profile, ownerId: 'owner-recheck-remote' });
  await f.binaries.resolve();
  const codexGetter = () => f.tryLaunch('codex');

  const serversBefore = await httpServersForTask(
    { sessionId: 'session-before' },
    { codexPath: codexGetter, cwd: f.workspaceDir },
  );
  assert.deepEqual(serversBefore, []);
  assert.equal(fs.existsSync(f.codexMarker), true);
  assert.match(fs.readFileSync(f.codexMarker, 'utf8'), /exec-server --listen stdio:\/\//);

  const pushed: RemoteAgentPushFrame[] = [];
  let onCloseAfter: (() => void) | null = null;
  const closedAfter = new Promise<void>(resolve => { onCloseAfter = resolve; });
  let onSpawnBefore: (() => void) | null = null;
  const spawnedBefore = new Promise<void>(resolve => { onSpawnBefore = resolve; });
  const relay = new ExecServerRelay({
    codexPath: codexGetter,
    cwd: f.workspaceDir,
    workspace: new ExecutorWorkspace({ workingDir: f.workspaceDir }),
    authorize: () => ({ ok: true } as never),
    onLocalProcess: (child) => {
      child.stdout.once('data', () => onSpawnBefore?.());
      child.stdin.write(JSON.stringify({ id: 'init', method: 'initialize', params: {} }) + '\n');
    },
    push: async (frames) => {
      pushed.push(...frames);
      if (frames.some(frame => frame.connId === 'conn-after' && frame.kind === 'close')) {
        onCloseAfter?.();
      }
    },
  });
  t.after(() => relay.close());

  fs.unlinkSync(f.codexMarker);
  relay.handle({ t: 'ws', connId: 'conn-before', kind: 'open', path: EXEC_SERVER_WS_PATH });
  await spawnedBefore;
  assert.equal(fs.existsSync(f.codexMarker), true);

  let invokedRemote = false;
  const noopAccess = Object.assign(() => {}, { assertDeliveryCurrent: () => {} });
  const starter = createHostScheduleAgentStarter({
    link: () => ({
      captureRemoteAgentAccess: () => noopAccess,
      invokeRemoteAgent: async () => {
        invokedRemote = true;
        throw new Error('stub-remote-stop');
      },
    }),
    readProviderGroupBinding: () => null,
    rgPath: () => 'rg',
    codexPath: codexGetter,
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
  await assert.rejects(
    () => starter({
      deviceId: 'peer-1',
      agentKind: 'codex',
      options: { workingDir: f.workspaceDir, sessionId: 'sched-before', model: 'gpt-5.4' },
    }),
    /stub-remote-stop/,
  );
  assert.equal(invokedRemote, true);

  fs.unlinkSync(f.codexMarker);
  fs.unlinkSync(f.markerFile);
  invokedRemote = false;

  await assert.rejects(
    () => starter({
      deviceId: 'peer-1',
      agentKind: 'codex',
      options: { workingDir: f.workspaceDir, sessionId: 'sched-after', model: 'gpt-5.4' },
    }),
    /REMOTE_AGENT_UNSUPPORTED/,
  );
  assert.equal(invokedRemote, false);
  assert.equal(fs.existsSync(f.codexMarker), false);

  const serversAfter = await httpServersForTask(
    { sessionId: 'session-after' },
    { codexPath: codexGetter, cwd: f.workspaceDir },
  );
  assert.deepEqual(serversAfter, []);
  assert.equal(fs.existsSync(f.codexMarker), false);

  pushed.length = 0;
  relay.handle({ t: 'ws', connId: 'conn-after', kind: 'open', path: EXEC_SERVER_WS_PATH });
  await closedAfter;
  assert.equal(fs.existsSync(f.codexMarker), false);
  assert.ok(pushed.some(frame => frame.connId === 'conn-after' && frame.kind === 'close'));
});

test('Windows local binary identity change blocks subscription probe, local Codex runtime, scheduled starter, and remote exec-server', {
  timeout: TEST_TIMEOUT_MS,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-win-swap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-win-swap' });

  const fakeExe = path.join(root, 'engine-bin');
  fs.writeFileSync(fakeExe, 'original-binary', { mode: 0o700 });
  const winClaude = 'D:\\Tools\\claude.exe';
  const winCodex = 'E:\\Tools\\codex.exe';
  const origStatSync = fs.statSync;
  const origAccessSync = fs.accessSync;
  const origStatAsync = fs.promises.stat;
  const origAccessAsync = fs.promises.access;
  const mapTarget = (target: fs.PathLike) => (String(target) === winClaude || String(target) === winCodex ? fakeExe : target);
  t.mock.method(fs, 'statSync', ((target: fs.PathLike, opts?: unknown) => origStatSync.call(fs, mapTarget(target), opts as never)) as typeof fs.statSync);
  t.mock.method(fs, 'accessSync', ((target: fs.PathLike, mode?: number) => origAccessSync.call(fs, mapTarget(target), mode)) as typeof fs.accessSync);
  t.mock.method(fs.promises, 'stat', ((target: fs.PathLike, opts?: unknown) => origStatAsync.call(fs.promises, mapTarget(target), opts as never)) as typeof fs.promises.stat);
  t.mock.method(fs.promises, 'access', ((target: fs.PathLike, mode?: number) => origAccessAsync.call(fs.promises, mapTarget(target), mode)) as typeof fs.promises.access);

  const st = origStatSync.call(fs, fakeExe, { bigint: true }) as fs.BigIntStats;
  const identity = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
  fs.writeFileSync(path.join(profile, 'local-claude-code.json'), JSON.stringify({ binary: winClaude, identity, version: '99.0.0 (Claude Code)' }));
  fs.writeFileSync(path.join(profile, 'local-codex.json'), JSON.stringify({ binary: winCodex, identity, version: 'codex-cli 99.0.0' }));

  const binaries = createHostHarnessBinaries({
    userDataDir: () => profile,
    harnessRoot: () => path.join(root, 'no-bundled'),
    onUnavailable: () => assert.fail('unexpected unavailable'),
    platform: 'win32',
  });
  assert.deepEqual(await binaries.resolve(), { 'claude-code': true, codex: true, pi: null });
  assert.equal(binaries.launchPath('claude-code'), winClaude);
  assert.equal(binaries.launchPath('codex'), winCodex);

  fs.appendFileSync(fakeExe, '-swapped');

  const tryLaunch = (kind: 'claude-code' | 'codex'): string | undefined => {
    try { return binaries.launchPath(kind); }
    catch { return undefined; }
  };

  const sub = await readClaudeSubscriptionState({
    binary: () => tryLaunch('claude-code') ?? null,
    env: { PATH: process.env.PATH },
  });
  assert.equal(sub.cliLoggedIn, false);

  const noopWinAccess = Object.assign(() => {}, { assertDeliveryCurrent: () => {} });
  const starter = createHostScheduleAgentStarter({
    link: () => ({
      captureRemoteAgentAccess: () => noopWinAccess,
      invokeRemoteAgent: async () => { throw new Error('must not invoke'); },
    }),
    readProviderGroupBinding: () => null,
    rgPath: () => 'rg',
    codexPath: () => tryLaunch('codex'),
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
  await assert.rejects(
    () => starter({ deviceId: 'peer-win', agentKind: 'codex', options: { workingDir: workspaceDir, sessionId: 'win-sched', model: 'gpt-5.4' } }),
    /REMOTE_AGENT_UNSUPPORTED/,
  );

  let spawnedHttp = false;
  const httpRes = await httpServersForTask(
    { sessionId: 'win-http-after-swap' },
    { codexPath: () => tryLaunch('codex'), cwd: workspaceDir, onLocalProcess: () => { spawnedHttp = true; } },
  );
  assert.deepEqual(httpRes, []);
  assert.equal(spawnedHttp, false);

  let spawnedRelay = false;
  let closedConn = false;
  const closedPromise = new Promise<void>(resolve => {
    const relay = new ExecServerRelay({
      codexPath: () => tryLaunch('codex'),
      cwd: workspaceDir,
      workspace: new ExecutorWorkspace({ workingDir: workspaceDir }),
      authorize: () => ({ ok: true } as never),
      onLocalProcess: () => { spawnedRelay = true; },
      push: async (frames) => {
        if (frames.some(frame => frame.connId === 'win-conn' && frame.kind === 'close')) {
          closedConn = true;
          resolve();
        }
      },
    });
    t.after(() => relay.close());
    relay.handle({ t: 'ws', connId: 'win-conn', kind: 'open', path: EXEC_SERVER_WS_PATH });
  });
  await closedPromise;
  assert.equal(spawnedRelay, false);
  assert.equal(closedConn, true);
});
