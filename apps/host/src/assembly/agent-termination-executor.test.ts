import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentTerminationExecutor } from './agent-termination-executor.js';
import {
  normalizeProcessExecutable,
  registerAgentProcess,
  resolveAgentProcessRegistration,
} from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { buildPinnedWindowsKillScript, killProcessTree } from '../../../desktop/src/main/claude-orphan-reaper.js';
import { classifyMonitoredAgentCommandLine, isElectronNodeUtilityCommandLine, scanOsProcessesSync } from '../../../desktop/src/main/process-monitor/agent-scan.js';
import type { createAgentProcessTermination } from '../../../desktop/src/main/process-monitor/terminateAgentCore.js';

test('registered child receives signals only with its original identity, document and lease', async () => {
  const profile = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'owned-agent-')));
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},10000)", 'apps/codex-bin/m10-fixture'],
    { cwd: profile, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  let unregister: (() => void) | undefined;
  try {
    await once(child.stdout, 'data');
    const pid = child.pid!;
    unregister = registerAgentProcess(pid, 'codex', 'task-host', 'fixture', child);
    const reg = resolveAgentProcessRegistration(pid)!;
    assert.ok(reg.osIdentity?.start);
    const doc = {};
    const request = { pid, processInstanceId: reg.instanceId };
    for (const change of ['old-registration', 'missing-os-identity', 'start', 'executable', 'command', 'lease', 'document', 'pid-reused', 'none'] as const) {
      let held = false;
      const signals: string[] = [];
      const backend: Parameters<typeof createAgentProcessTermination>[0] = {
        selfPid: process.pid, platform: change === 'pid-reused' || change === 'missing-os-identity' ? 'win32' : process.platform,
        classify: classifyMonitoredAgentCommandLine, isAcpHarnessCmd: isElectronNodeUtilityCommandLine,
        resolveAgentRegistration(target) {
          assert.equal(target, pid);
          const registration = resolveAgentProcessRegistration(pid)!;
          if (change === 'missing-os-identity') {
            const { osIdentity: _omitted, ...withoutIdentity } = registration;
            return withoutIdentity;
          }
          const original = registration.osIdentity!;
          if (change === 'old-registration') registration.instanceId = 'retired';
          if (change === 'start') original.start += '0';
          if (change === 'executable') original.executable += '-changed';
          if (change === 'command') original.commandHash = '';
          return registration;
        },
        ownershipScanSync() {
          const row = scanOsProcessesSync().rows.find(item => item.pid === pid && item.ppid === process.pid);
          assert.ok(row);
          if (change === 'lease') held = true;
          return { rows: [row], childrenByParent: new Map() };
        },
        signalProcess(target, signal) {
          assert.equal(target, pid);
          signals.push(signal);
          if (change === 'none') child.kill(signal);
        },
        killTree(target, children, original) {
          assert.equal(target, pid);
          if (change === 'pid-reused') {
            const replacementStart = reg.osIdentity!.start + '0';
            if (original && original.start !== replacementStart) return false;
            signals.push('taskkill');
            return true;
          }
          assert.equal(change, 'none');
          assert.deepEqual(original, reg.osIdentity);
          signals.push('taskkill');
          return killProcessTree(target, children, original);
        },
        log: { info() {}, warn() {} },
      };
      const execute = createAgentTerminationExecutor({ profileDir: profile,
        admission: () => ({ profile, assertCurrent() { assert.ok(!held, 'lease retired'); } }),
        captureDocument: handle => handle === doc ? () => {} : null,
      }, backend);
      const run = () => execute(change === 'document' ? {} : doc, request, new AbortController().signal);
      if (change === 'none') {
        assert.deepEqual(run(), { pid, kind: 'codex' });
        assert.ok(signals.length > 0);
        await exited;
      } else {
        let error: unknown;
        try { run(); } catch (caught) { error = caught; }
        assert.deepEqual(signals, [], change + ' must send zero signals');
        assert.ok(error instanceof Error, change);
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
      }
    }
  } finally {
    unregister?.();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.pid) await exited;
    child.stdout.destroy();
    await fs.rm(profile, { recursive: true, force: true });
  }
});

test('Windows pinned termination script checks CIM executable and commandHash with bounded waits', () => {
  const script = buildPinnedWindowsKillScript(4321);
  assert.ok(script.includes('Win32_Process'));
  assert.ok(script.includes('CINDY_EXPECTED_EXECUTABLE'));
  assert.ok(script.includes('CINDY_EXPECTED_COMMAND_HASH'));
  assert.equal(script.includes('MainModule'), false);
  assert.equal(script.includes('$worker.WaitForExit()'), false);
  assert.equal(
    normalizeProcessExecutable('\\\\?\\C:\\Program Files\\NodeJS\\Node.EXE', 'win32'),
    normalizeProcessExecutable('c:\\program files\\nodejs\\node.exe', 'win32'),
  );
});

test('Windows pinned termination rejects mismatched creation time or commandHash for a live child', {
  skip: process.platform !== 'win32' && 'requires a native Windows process handle',
}, async () => {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},10000)", 'apps/codex-bin/m10-fixture'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  let dispose: (() => void) | undefined;
  try {
    await once(child.stdout, 'data');
    const pid = child.pid!;
    dispose = registerAgentProcess(pid, 'codex', 'task-host', null, child);
    const identity = resolveAgentProcessRegistration(pid)!.osIdentity!;
    assert.ok(identity);
    assert.equal(killProcessTree(pid, new Map(), { ...identity, start: String(BigInt(identity.start) - 1n) }), false);
    assert.equal(killProcessTree(pid, new Map(), { ...identity, commandHash: '0'.repeat(64) }), false);
    assert.equal(child.exitCode, null);
    assert.equal(killProcessTree(pid, new Map(), { ...identity, executable: identity.executable.toUpperCase() }), true);
    await exited;
  } finally {
    dispose?.();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.pid) await exited;
    child.stdout.destroy();
  }
});
