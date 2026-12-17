import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPtySpawn } from '../../ptyFactory.js';
import { PtyManager } from '../../ptyManager.js';

const owner = { isDestroyed: () => false, once: () => {} };

if (process.argv.includes('--early-dispose')) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pty-early-dispose-'));
  let ptyExited = false;
  let sinkExited = false;
  const manager = new PtyManager<typeof owner>({
    spawn: (...args) => {
      const pty = defaultPtySpawn(...args);
      pty.onExit(() => {
        ptyExited = true;
      });
      return pty;
    },
    sink: {
      emitData: () => {},
      emitExit: () => { sinkExited = true; },
    },
  });
  manager.create({
    id: 'early',
    cwd: workDir,
    owner,
    program: {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 60000)'],
    },
  });
  const startedAt = performance.now();
  manager.dispose('early');
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1000, `early dispose took too long: ${elapsedMs.toFixed(1)}ms`);
  assert.equal(manager.has('early'), false);
  process.once('beforeExit', () => {
    assert.equal(ptyExited, true, 'early dispose pty.onExit missing');
    assert.equal(sinkExited, false, 'disposed session must not emit sink exit');
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    assert.equal(fs.existsSync(workDir), false, 'early dispose workDir was not removed');
  });
} else if (process.argv.includes('--early-stop')) {
  let exited = false;
  const manager = new PtyManager<typeof owner>({
    sink: {
      emitData: () => {},
      emitExit: () => {
        exited = true;
      },
    },
  });
  manager.create({
    id: 'early-stop',
    cwd: process.cwd(),
    owner,
    program: {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 60000)'],
    },
  });
  const startedAt = performance.now();
  manager.stop('early-stop');
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1000, `early stop took too long: ${elapsedMs.toFixed(1)}ms`);
  process.once('beforeExit', () => {
    assert.equal(exited, true, 'early stop exit notification missing');
  });
} else if (process.argv.includes('--ready-dispose')) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pty-ready-dispose-'));
  let output = '';
  let disposed = false;
  let ptyExited = false;
  let sinkExited = false;
  const manager = new PtyManager<typeof owner>({
    spawn: (...args) => {
      const pty = defaultPtySpawn(...args);
      pty.onExit(() => {
        ptyExited = true;
      });
      return pty;
    },
    sink: {
      emitData: (_owner, { chunk }) => {
        output += chunk;
        if (!disposed && output.includes('CINDY_PTY_READY')) {
          disposed = true;
          manager.dispose('ready');
        }
      },
      emitExit: () => { sinkExited = true; },
    },
  });
  manager.create({
    id: 'ready',
    cwd: workDir,
    owner,
    program: {
      command: process.execPath,
      args: ['-e', "process.stdout.write('CINDY_PTY_READY\\n');process.stdin.resume()"],
    },
  });
  process.once('beforeExit', () => {
    assert.equal(disposed, true, 'ready dispose did not trigger');
    assert.equal(ptyExited, true, 'ready dispose pty.onExit missing');
    assert.equal(sinkExited, false, 'disposed session must not emit sink exit');
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    assert.equal(fs.existsSync(workDir), false, 'ready dispose workDir was not removed');
  });
} else if (process.argv.includes('--background-child')) {
  const id = 'background';
  const token = 'CINDY_PTY_BACKGROUND_READY';
  let output = '';
  let shellExits = 0;
  let exitDeadline: ReturnType<typeof setTimeout> | undefined;
  const manager = new PtyManager<typeof owner>({
    spawn: (command, args, options) => defaultPtySpawn(command, ['-NoProfile', ...args], {
      ...options,
      env: {
        ...Object.fromEntries(Object.entries(options.env ?? {}).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')),
        PSModulePath: path.join(path.dirname(command), 'Modules'),
      },
    }),
    sink: {
      emitData: (_owner, { chunk }) => {
        output += chunk;
        if (shellExits === 0 && !exitDeadline && output.includes(token)) {
          exitDeadline = setTimeout(() => assert.fail('PowerShell exit notification missing with a background child'), 4000);
          manager.write(id, 'exit 0\r');
        }
      },
      emitExit: (_owner, { exit }) => {
        assert.equal(exit.code, 0);
        assert.equal(manager.list(owner)[0]?.status, 'exited');
        shellExits++;
        if (shellExits === 1) {
          assert.ok(output.includes(token), 'background command did not complete');
          clearTimeout(exitDeadline);
          queueMicrotask(() => {
            manager.restart(id, owner);
            manager.write(id, "Write-Output ('CINDY_PTY_' + 'RESTARTED'); exit 0\r");
          });
        } else {
          assert.ok(output.includes('CINDY_PTY_RESTARTED'), 'missing output from restarted PowerShell');
        }
      },
    },
  });
  const result = manager.create({ id, cwd: process.cwd(), owner, shellPref: 'powershell' });
  assert.equal(result.shellId, 'powershell');
  manager.write(id, 'cmd /c "start /b ping -n 10 127.0.0.1 >nul"; if ($LASTEXITCODE -eq 0) { Write-Output (\'CINDY_PTY_\' + \'BACKGROUND_READY\') }\r');
  process.once('beforeExit', () => assert.equal(shellExits, 2));
} else {
  const token = 'CINDY_PTY_OUTPUT_0123456789';
  let output = '';
  let exited = false;
  const manager = new PtyManager<typeof owner>({ sink: {
    emitData: (_owner, { chunk }) => { output += chunk; },
    emitExit: (_owner, { exit }) => {
      assert.equal(exit.code, 0);
      assert.ok(output.includes(token), 'missing final shell output');
      exited = true;
      if (process.argv.includes('--dispose')) manager.dispose('cmd');
    },
  } });
  manager.create({ id: 'cmd', cwd: process.cwd(), owner, program: {
    command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/q', '/c', 'echo ' + token],
  } });
  process.once('beforeExit', () => assert.ok(exited, 'shell exit notification missing'));
}
