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
import {
  buildPinnedWindowsKillScript,
  killPinnedWindowsProcessTree,
  WINDOWS_PINNED_KILL_FAILED_EXIT_CODE,
  WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE,
  WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE,
  WINDOWS_PINNED_KILL_TIMEOUT_EXIT_CODE,
} from '../../../desktop/src/main/claude-orphan-reaper.js';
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
        killTree(target, _children, original) {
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
          return child.kill('SIGKILL');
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
  assert.ok(script.includes(`exit ${WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE}`));
  assert.ok(script.includes(`exit ${WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE}`));
  assert.ok(script.includes(`exit ${WINDOWS_PINNED_KILL_TIMEOUT_EXIT_CODE}`));
  assert.ok(script.includes(`exit ${WINDOWS_PINNED_KILL_FAILED_EXIT_CODE}`));
  assert.equal(
    normalizeProcessExecutable('\\\\?\\C:\\Program Files\\NodeJS\\Node.EXE', 'win32'),
    normalizeProcessExecutable('c:\\program files\\nodejs\\node.exe', 'win32'),
  );
});

test('Windows termination executor distinguishes identity mismatch from timeout and execution failure', async () => {
  const profile = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'owned-agent-win-')));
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

    for (const [outcome, expectedCode, expectWarn] of [
      [{ status: 'identity-mismatch' as const, via: 'native' as const }, 'NOT_FOUND', false],
      [{ status: 'not-found' as const, via: 'native' as const }, 'NOT_FOUND', false],
      [{ status: 'timeout' as const, via: 'powershell' as const, reason: 'ETIMEDOUT' }, 'INTERNAL', true],
      [{ status: 'failed' as const, via: 'native' as const, reason: 'terminate-process-failed-5' }, 'INTERNAL', true],
    ] as const) {
      const warns: Array<[string, Record<string, unknown>]> = [];
      const execute = createAgentTerminationExecutor({
        profileDir: profile,
        admission: () => ({ profile, assertCurrent() {} }),
        captureDocument: handle => handle === doc ? () => {} : null,
      }, {
        selfPid: process.pid,
        platform: 'win32',
        classify: classifyMonitoredAgentCommandLine,
        isAcpHarnessCmd: isElectronNodeUtilityCommandLine,
        resolveAgentRegistration: resolveAgentProcessRegistration,
        ownershipScanSync() {
          const row = scanOsProcessesSync().rows.find(item => item.pid === pid && item.ppid === process.pid);
          assert.ok(row);
          return { rows: [row], childrenByParent: new Map() };
        },
        signalProcess() {
          assert.fail('Windows path must not use POSIX signals');
        },
        killTree: () => outcome,
        log: { info() {}, warn(message, meta) { warns.push([message, meta]); } },
      });
      assert.throws(() => execute(doc, request, new AbortController().signal), new RegExp(expectedCode));
      assert.equal(warns.length, expectWarn ? 1 : 0);
    }
  } finally {
    unregister?.();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.pid) await exited;
    child.stdout.destroy();
    await fs.rm(profile, { recursive: true, force: true });
  }
});

test('default agent termination executor terminates a registered child through production wiring', async () => {
  const profile = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'owned-agent-default-')));
  const child = spawn(
    process.execPath,
    ['-e', "process.stdout.write('ready');setInterval(()=>{},10000)", 'apps/codex-bin/m10-fixture'],
    { cwd: profile, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const exited = once(child, 'exit');
  let unregister: (() => void) | undefined;
  try {
    await once(child.stdout, 'data');
    const pid = child.pid!;
    unregister = registerAgentProcess(pid, 'codex', 'task-host', 'fixture', child);
    const reg = resolveAgentProcessRegistration(pid)!;
    assert.ok(reg.osIdentity?.start);
    const doc = {};
    const execute = createAgentTerminationExecutor({
      profileDir: profile,
      admission: () => ({ profile, assertCurrent() {} }),
      captureDocument: (handle) => (handle === doc ? () => {} : null),
    });
    assert.deepEqual(
      execute(doc, { pid, processInstanceId: reg.instanceId }, new AbortController().signal),
      { pid, kind: 'codex' },
    );
    await exited;
  } finally {
    unregister?.();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.pid) await exited;
    child.stdout.destroy();
    await fs.rm(profile, { recursive: true, force: true });
  }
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
    assert.deepEqual(
      killPinnedWindowsProcessTree(pid, { ...identity, start: String(BigInt(identity.start) - 1n) }),
      { status: 'identity-mismatch', via: 'native' },
    );
    assert.deepEqual(
      killPinnedWindowsProcessTree(pid, { ...identity, commandHash: '0'.repeat(64) }),
      { status: 'identity-mismatch', via: 'native' },
    );
    assert.equal(child.exitCode, null);
    assert.deepEqual(
      killPinnedWindowsProcessTree(pid, { ...identity, executable: identity.executable.toUpperCase() }),
      { status: 'terminated', via: 'native' },
    );
    await exited;
  } finally {
    dispose?.();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.pid) await exited;
    child.stdout.destroy();
  }
});
