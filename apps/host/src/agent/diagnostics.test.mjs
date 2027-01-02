import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { createHostAgentGraph } from './runtime.ts';
import { listCodexProcessPids, resolveAgentProcessRegistration } from '../../../desktop/src/main/process-monitor/codex-process-registry.ts';
import { resolveSessionCcDebugFile, trackSessionCcDebugFile } from '../../../desktop/src/main/logger.ts';
import { reapCodexToolTreesSync } from '../../../desktop/src/main/codex-tool-tree-reaper.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;


function fixtureHarnessRoot(profile) {
  const root = path.join(profile, 'harnesses');
  const dir = path.join(root, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  return root;
}

function buildGraph(t, ownerId) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-diagnostics-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  return createHostAgentGraph({
    userDataDir: profile,
    harnessRoot: fixtureHarnessRoot(profile),
    gateway: null,
    binaryPath: () => path.join(profile, 'claude'),
    codexBinaryPath: () => path.join(profile, 'codex'),
    piBinaryPath: path.join(profile, 'pi'),
    mcpRuntime: mcp,
    mcpProviders: [],
    storage: {},
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [],
      readKey: () => null,
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false },
    },
  });
}

test('the three engines the Host assembles register their processes as the desktop does, and Claude gets the desktop cc-debug files', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const graph = buildGraph(t, 'diagnostics-registration');
  const claude = graph.agent.deps.registerLocalAgentProcess({ pid: 999_991, kind: 'claude', role: 'task-host', sessionId: 'claude-task' });
  const pi = graph.pi.deps.registerLocalAgentProcess({ pid: 999_992, kind: 'pi', role: 'task-host', sessionId: 'pi-task' });
  const codex = graph.codex.deps.registerLocalCodexAppServerProcess({ pid: 999_993, role: 'shared-host' });
  const facts = pid => {
    const { instanceId, ...rest } = resolveAgentProcessRegistration(pid) ?? {};
    return rest;
  };
  assert.deepEqual(facts(999_991), { kind: 'claude', role: 'task-host', sessionId: 'claude-task' });
  assert.deepEqual(facts(999_992), { kind: 'pi', role: 'task-host', sessionId: 'pi-task' });
  assert.deepEqual(facts(999_993), { kind: 'codex', role: 'shared-host', sessionId: null });
  assert.deepEqual(listCodexProcessPids(), [999_993]);
  for (const dispose of [claude, pi, codex]) dispose();
  assert.equal(resolveAgentProcessRegistration(999_991), null);
  assert.deepEqual(listCodexProcessPids(), []);

  assert.equal(graph.agent.deps.resolveCcDebugFile, resolveSessionCcDebugFile);
  assert.equal(graph.agent.deps.trackCcDebugFile, trackSessionCcDebugFile);
});

const toolScript = `const { spawn } = require('node:child_process');
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9); process.stdout.write("ready")',
  'fake-codex-grandchild'], { stdio: ['ignore', 'pipe', 'ignore'] });
process.stdout.write(JSON.stringify({ tool: process.pid, grand: grand.pid }) + '\\n');
grand.stdout.once('data', () => process.stdout.write('ready\\n'));
setInterval(() => {}, 1e9);`;
const appServerScript = `const { spawn } = require('node:child_process');
const tool = spawn(process.execPath, ['-e', process.env.FAKE_TOOL_SCRIPT, 'fake-codex-tool'], { stdio: ['ignore', 'pipe', 'ignore'] });
tool.stdout.pipe(process.stdout);
setInterval(() => {}, 1e9);`;
const intermediateScript = `const { spawn } = require('node:child_process');
const server = spawn(process.execPath, ['-e', process.env.FAKE_APP_SERVER_SCRIPT, 'fake-codex-app-server'], { stdio: ['ignore', 'pipe', 'ignore'] });
process.stdout.write(JSON.stringify({ server: server.pid }) + '\\n');
server.stdout.pipe(process.stdout);
setInterval(() => {}, 1e9);`;

const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function startFake(t, recorded, script, name) {
  const child = spawn(process.execPath, ['-e', script, name], {
    env: { ...process.env, FAKE_TOOL_SCRIPT: toolScript, FAKE_APP_SERVER_SCRIPT: appServerScript },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  recorded.add(child.pid);
  const facts = {};
  let buffer = '';
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (const line of buffer.split('\n').slice(0, -1)) {
        if (line === 'ready') { resolve(); continue; }
        const fact = JSON.parse(line);
        for (const pid of Object.values(fact)) recorded.add(pid);
        Object.assign(facts, fact);
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
    });
    child.once('exit', code => reject(new Error(`${name} exited early (${code})`)));
  });
  return { child, pid: child.pid, facts, ready };
}

async function scopedFixtureSampler(t, recorded, fullTimesOut, calls) {
  const ps = process.env.CINDY_TEST_CODEX_REAPER_PS
    ?? (process.platform === 'darwin' || fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps');
  assert.ok(path.isAbsolute(ps));
  const { stdout } = await promisify(execFile)(ps, ['-p', [...recorded].join(','), '-o', 'pid=,ppid='],
    { encoding: 'utf8', signal: t.signal });
  const parents = new Map(stdout.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number)));
  assert.deepEqual(new Set(parents.keys()), recorded);
  return query => {
    calls.push(query.kind);
    if (query.kind === 'all' && fullTimesOut) {
      return { stdout: '', status: null, signal: 'SIGKILL',
        error: Object.assign(new Error('fixture full process scan timed out'), { code: 'ETIMEDOUT' }) };
    }
    const pids = query.kind === 'parents' ? query.pids : [...recorded];
    assert.ok(pids.every(pid => parents.has(pid)));
    const rows = query.kind === 'children'
      ? pids.filter(pid => parents.get(pid) === query.parentPid)
      : pids.map(pid => `${pid} ${parents.get(pid)}`);
    return { stdout: rows.join('\n'), status: 0, signal: null };
  };
}

for (const [mode, fullTimesOut] of [['scoped fixture', false], ['full scan times out', true], ['native process table', false]]) {
  test('Host exit reaps only tools with a proven app-server owner: ' + mode,
    { skip: process.platform === 'win32', timeout: TEST_TIMEOUT_MS }, async t => {
      t = lifoCleanup(t);
      const graph = buildGraph(t, 'diagnostics-reaper');
      const recorded = new Set();
      t.after(() => {
        for (const pid of recorded) { try { process.kill(pid, 'SIGKILL'); } catch { } }
      });
      const registered = startFake(t, recorded, appServerScript, 'fake-codex-app-server');
      const native = mode === 'native process table';
      const other = native ? [] : [
        startFake(t, recorded, appServerScript, 'fake-codex-app-server'),
        startFake(t, recorded, appServerScript, 'fake-codex-app-server'),
        startFake(t, recorded, intermediateScript, 'fake-codex-intermediate'),
      ];
      await Promise.all([registered, ...other].map(app => app.ready));
      const register = graph.codex.deps.registerLocalCodexAppServerProcess;
      const disposers = [register({ pid: registered.pid, child: registered.child, role: 'task-host' })];
      if (!native) {
        const [, legacy, notChild] = other;
        disposers.push(register({ pid: legacy.pid, role: 'task-host' }));
        disposers.push(register({ pid: notChild.facts.server, child: notChild.child, role: 'task-host' }));
        assert.ok(listCodexProcessPids().includes(legacy.pid));
        assert.ok(listCodexProcessPids().includes(notChild.facts.server));
      }
      t.after(() => { for (const dispose of disposers) dispose?.(); });

      const calls = [];
      const sample = native ? undefined : await scopedFixtureSampler(t, recorded, fullTimesOut, calls);
      const result = reapCodexToolTreesSync(sample);
      assert.equal(result.appServers, 1);
      assert.equal(result.killedToolTrees, 1, JSON.stringify(result));
      assert.equal(result.scanFailed, fullTimesOut);
      assert.equal(result.fallbackUsed, fullTimesOut);
      assert.equal(result.unreapedAppServers, native ? 0 : 2);
      if (!native) {
        assert.equal(calls[0], 'all');
        assert.equal(calls.includes('children'), fullTimesOut);
        assert.equal(calls.filter(call => call === 'parents').length, 2);
      }
      await until(() => !alive(registered.facts.tool) && !alive(registered.facts.grand), 'registered tools received the real signal');
      recorded.delete(registered.facts.tool);
      recorded.delete(registered.facts.grand);
      assert.equal(alive(registered.pid), true, 'app-server remains eligible for the usual graceful close');
      for (const fixture of other) {
        for (const pid of [fixture.pid, ...Object.values(fixture.facts)]) {
          assert.equal(alive(pid), true, 'the different or unproved tree must be untouched');
        }
      }
    });
}

