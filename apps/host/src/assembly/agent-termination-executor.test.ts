import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { getCodexOwnerGuard } from '@cindy/maker-core/spawn-owned-codex';
import { EventEmitter, on, once } from 'node:events';
import { realpathSync, watch } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStdioTransport } from '../../../../packages/maker-core/src/agents/codex/app-server/stdioTransport.js';
import { createAgentTerminationExecutor } from './agent-termination-executor.js';
import {
  listCodexProcessReapTargets,
  normalizeProcessExecutable,
  readRegisteredProcessIdentity,
  registerCodexProcessRole,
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

const posixOwnerLauncher = process.platform === 'linux' || process.platform === 'darwin';

test('owned Codex task-host can be stopped independently of protocol output', {
  skip: !posixOwnerLauncher && 'requires the POSIX owner launcher',
  timeout: 45_000,
}, async t => {
  for (const mode of ['silent', 'stderr', 'delayed-stdout', 'stdout', 'early-exit', 'exec-failure']) {
    await t.test(mode, async () => {
      const profile = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'owned codex-')));
      const target = path.join(profile, 'apps', 'codex-bin', 'fixture');
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, [
          '#!/bin/sh',
          'printf "booting\\n" >&2',
          'IFS= read -r action || exit 1',
          '[ "$action" = exec ] || exit 2',
          'exec "$0" "$@"',
        ].join('\n'), { mode: 0o700 });
        await fs.writeFile(path.join(profile, 'app-server'), `
          const fs = require('node:fs');
          const mode = process.argv[2];
          if (mode === 'stderr') console.error('diagnostic');
          if (mode === 'stdout') console.log('ready');
          if (mode === 'delayed-stdout') process.stdin.once('data', () => console.log('ready'));
          fs.writeFileSync('executed.tmp', String(process.pid));
          fs.renameSync('executed.tmp', 'executed');
          setInterval(() => {}, 10000);
        `);
        let pid = 0;
        let taskChild: ChildProcessWithoutNullStreams | undefined;
        let guard: Readonly<{ pid?: number }> | undefined;
        const transport = createStdioTransport({
          binaryPath: target,
          cwd: profile,
          extraArgs: [mode],
          onProcessSpawned(childPid, child) {
            pid = childPid;
            taskChild = child;
            guard = getCodexOwnerGuard(child);
            return registerCodexProcessRole(pid, 'task-host', child);
          },
        });
        try {
          const timeout = AbortSignal.timeout(7_000);
          const events = new EventEmitter();
          const stdout: string[] = [];
          const stderr: string[] = [];
          assert.ok(transport.onStderr);
          transport.onStderr(line => { stderr.push(line); events.emit('stderr', line); });
          transport.onLine(line => { stdout.push(line); events.emit('line', line); });
          transport.onClose(info => events.emit('close', info));
          assert.deepEqual(await once(events, 'stderr', { signal: timeout }), ['booting']);
          assert.equal(taskChild?.stdout.listenerCount('data'), 1);
          const before = resolveAgentProcessRegistration(pid);
          assert.ok(before);
          assert.equal(before.osIdentity, undefined);
          assert.equal(listCodexProcessReapTargets().find(target => target.pid === pid)?.isCurrent(), true);

          let signals = 0;
          let mismatch: 'start' | 'commandHash' | null = null;
          const document = {};
          const execute = createAgentTerminationExecutor({
            profileDir: profile,
            admission: () => ({ profile, assertCurrent() {} }),
            captureDocument: value => value === document ? () => {} : null,
          }, {
            selfPid: process.pid,
            platform: process.platform,
            classify: classifyMonitoredAgentCommandLine,
            isAcpHarnessCmd: isElectronNodeUtilityCommandLine,
            resolveAgentRegistration(targetPid) {
              const reg = resolveAgentProcessRegistration(targetPid);
              if (mismatch && reg?.osIdentity) reg.osIdentity[mismatch] = 'changed';
              return reg;
            },
            ownershipScanSync: scanOsProcessesSync,
            killTree() { throw new Error('unexpected Windows termination'); },
            signalProcess(targetPid, signal) {
              assert.ok(targetPid === pid || targetPid === guard?.pid);
              signals++;
              process.kill(targetPid, signal);
            },
            log: { info() {}, warn() {} },
          });
          const request = { pid, processInstanceId: before.instanceId };
          const terminate = () => execute(document, request, timeout);
          assert.throws(() => terminate(), /owned by this app|Agent process identity changed/);
          assert.equal(signals, 0);

          if (mode === 'early-exit' || mode === 'exec-failure') {
            if (mode === 'exec-failure') await fs.unlink(target);
            await Promise.all([
              once(events, 'close', { signal: timeout }),
              transport.writeLine(mode === 'early-exit' ? 'fail' : 'exec'),
            ]);
            assert.equal(resolveAgentProcessRegistration(pid), null);
            assert.equal(listCodexProcessReapTargets().some(target => target.pid === pid), false);
            return;
          }

          const replacement = target + '.native';
          await fs.symlink(process.execPath, replacement);
          await fs.rename(replacement, target);
          const output = mode === 'stdout' ? once(events, 'line', { signal: timeout })
            : mode === 'stderr' ? once(events, 'stderr', { signal: timeout }) : Promise.resolve([]);
          const watcher = watch(profile);
          const changes = on(watcher, 'change', { signal: timeout, close: ['close'] });
          const executed = async () => {
            for await (const [, filename] of changes) {
              if (filename !== 'executed') continue;
              assert.equal(await fs.readFile(path.join(profile, 'executed'), 'utf8'), String(pid));
              return;
            }
            assert.fail('fixture did not exec');
          };
          try {
            await Promise.all([executed(), output, transport.writeLine('exec')]);
          } finally {
            watcher.close();
          }

          if (mode !== 'silent') {
            for (const field of ['start', 'commandHash'] as const) {
              mismatch = field;
              assert.throws(() => terminate(), /Agent process identity changed/);
              assert.equal(signals, 0);
            }
            mismatch = null;
          }
          const after = mode === 'silent' ? undefined : resolveAgentProcessRegistration(pid);
          if (mode === 'delayed-stdout') {
            assert.ok(after?.osIdentity);
            assert.deepEqual(stdout, []);
            await Promise.all([once(events, 'line', { signal: timeout }), transport.writeLine('output')]);
          }
          assert.deepEqual(stdout, mode === 'stdout' || mode === 'delayed-stdout' ? ['ready'] : []);
          assert.deepEqual(stderr, mode === 'stderr' ? ['booting', 'diagnostic'] : ['booting']);
          const osIdentity = readRegisteredProcessIdentity(pid);
          const closed = once(events, 'close', { signal: timeout });
          try {
            assert.deepEqual(terminate(), { pid, kind: 'codex' });
            assert.ok(signals > 0);
            assert.ok(osIdentity);
            const stopped = after ?? resolveAgentProcessRegistration(pid);
            assert.equal(stopped?.instanceId, before.instanceId);
            assert.deepEqual(stopped?.osIdentity, osIdentity);
          } finally {
            await transport.close();
            await closed;
          }
          assert.equal(resolveAgentProcessRegistration(pid), null);
        } finally {
          await transport.close();
          assert.equal(taskChild?.stdout.listenerCount('data'), 0);
        }
      } finally {
        await fs.rm(profile, { recursive: true, force: true });
      }
    });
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
