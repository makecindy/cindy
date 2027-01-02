import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { decodeOutputBuffer, runShellCommand } from '../shellCommandExecutor';

const tempDirs: string[] = [];
const trackedPids = new Set<number>();

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function expectProcessExited(pid: number, timeout = 1_500): Promise<void> {
  await vi.waitFor(
    () => {
      expect(isProcessAlive(pid)).toBe(false);
    },
    { timeout, interval: 50 },
  );
}

async function readTrackedPid(pidFile: string): Promise<number> {
  const raw = (await fs.readFile(pidFile, 'utf8')).trim();
  const pid = Number(raw);
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  trackedPids.add(pid);
  return pid;
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cmd-exec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
    }
  }
  const pids = [...trackedPids];
  trackedPids.clear();
  const dirs = tempDirs.splice(0);
  await Promise.all(pids.map((pid) => expectProcessExited(pid, 5_000)));
  for (const dir of dirs) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

const CAP_BYTES = 64 * 1024;
const CAP_SUFFIX = `\n... (truncated, ${CAP_BYTES}B cap)`;

function buildUtf8CutBuffer(keepTrailingBytes: 1 | 2): { raw: Buffer; expectedPrefix: string } {
  const unit = '中文测试';
  const unitBytes = Buffer.from(unit, 'utf8');
  const fullRepeats = Math.floor((CAP_BYTES - keepTrailingBytes) / unitBytes.length);
  const padLen = CAP_BYTES - keepTrailingBytes - fullRepeats * unitBytes.length;
  const prefixText = `${'a'.repeat(padLen)}${unit.repeat(fullRepeats)}`;
  const cutChar = Buffer.from('汉', 'utf8');
  const raw = Buffer.concat([Buffer.from(prefixText, 'utf8'), cutChar.subarray(0, keepTrailingBytes)]);
  return { raw, expectedPrefix: prefixText };
}

function buildGbkCutBuffer(): { raw: Buffer; expectedPrefix: string } {
  const gbkZhong = Buffer.from([0xd6, 0xd0]);
  const gbkWen = Buffer.from([0xce, 0xc4]);
  const pair = Buffer.concat([gbkZhong, gbkWen]);
  const repeats = Math.floor((CAP_BYTES - 1) / pair.length);
  const padLen = CAP_BYTES - 1 - repeats * pair.length;
  const raw = Buffer.concat([
    Buffer.alloc(padLen, 0x61),
    ...Array.from({ length: repeats }, () => pair),
    Buffer.from([0xd6]),
  ]);
  const expectedPrefix = `${'a'.repeat(padLen)}${'中文'.repeat(repeats)}`;
  return { raw, expectedPrefix };
}

describe('decodeOutputBuffer', () => {
  it.each([1, 2] as const)(
    'decodes truncated win32 UTF-8 cut after %i byte(s) of a 3-byte char without falling back to GB18030',
    (keepBytes) => {
      const { raw, expectedPrefix } = buildUtf8CutBuffer(keepBytes);
      expect(raw.length).toBe(CAP_BYTES);

      const decoded = decodeOutputBuffer(raw, true, 'win32');
      expect(decoded).toBe(expectedPrefix);
      expect(decoded).not.toContain('\uFFFD');
    },
  );

  it('decodes truncated win32 4-byte UTF-8 emoji without falling back to GB18030', () => {
    const prefix = '你好世界';
    const emoji = Buffer.from('🚀', 'utf8');
    for (const keep of [1, 2, 3]) {
      const raw = Buffer.concat([Buffer.from(prefix, 'utf8'), emoji.subarray(0, keep)]);
      expect(decodeOutputBuffer(raw, true, 'win32')).toBe(prefix);
    }
  });

  it('still falls back to GB18030 for mid-buffer non-UTF-8 bytes and drops truncated trailing lead byte', () => {
    const { raw, expectedPrefix } = buildGbkCutBuffer();
    expect(raw.length).toBe(CAP_BYTES);

    const decoded = decodeOutputBuffer(raw, true, 'win32');
    expect(decoded).toBe(expectedPrefix);
    expect(decoded).not.toContain('\uFFFD');
  });

  it('keeps non-truncated GB18030 fallback when trailing byte is not from truncation', () => {
    const gbkText = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
    expect(decodeOutputBuffer(gbkText, false, 'win32')).toBe('中文');
  });

  it('omits trailing replacement char on non-win32 platforms when UTF-8 is truncated mid-character', () => {
    const { raw, expectedPrefix } = buildUtf8CutBuffer(2);
    expect(decodeOutputBuffer(raw, true, 'linux')).toBe(expectedPrefix);
    expect(decodeOutputBuffer(raw, true, 'darwin')).toBe(expectedPrefix);
  });

  it('preserves leading UTF-8 BOM on non-win32 platforms for both non-truncated and truncated output', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const full = Buffer.concat([bom, Buffer.from('hello 中文', 'utf8')]);
    expect(decodeOutputBuffer(full, false, 'linux')).toBe('\uFEFFhello 中文');
    expect(decodeOutputBuffer(full, false, 'darwin')).toBe('\uFEFFhello 中文');

    const cut = Buffer.concat([bom, Buffer.from('hello ', 'utf8'), Buffer.from('汉', 'utf8').subarray(0, 2)]);
    expect(decodeOutputBuffer(cut, true, 'linux')).toBe('\uFEFFhello ');
    expect(decodeOutputBuffer(cut, true, 'darwin')).toBe('\uFEFFhello ');
  });
});

describe('runShellCommand multibyte truncation', () => {
  it('preserves UTF-8 stdout and stderr when 64KB cap cuts a multibyte Hanzi mid-sequence', async () => {
    const script = [
      "const unit = '中文测试';",
      "const unitBytes = Buffer.from(unit, 'utf8');",
      'const cap = 65536;',
      'const repeats = Math.floor((cap - 1) / unitBytes.length);',
      'const pad = cap - 1 - repeats * unitBytes.length;',
      "const payload = Buffer.from('a'.repeat(pad) + unit.repeat(repeats) + '汉尾', 'utf8');",
      'process.stdout.write(payload);',
      'process.stderr.write(payload);',
    ].join(' ');
    const cmdLine = `"${process.execPath}" -e "${script}"`;
    const result = await runShellCommand({ cmdLine, cwd: os.tmpdir() });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.endsWith(CAP_SUFFIX)).toBe(true);
    expect(result.stderr.endsWith(CAP_SUFFIX)).toBe(true);

    const stdoutBody = result.stdout.slice(0, -CAP_SUFFIX.length);
    const stderrBody = result.stderr.slice(0, -CAP_SUFFIX.length);
    expect(stdoutBody).toContain('中文测试');
    expect(stderrBody).toContain('中文测试');
    expect(stdoutBody).not.toContain('\uFFFD');
    expect(stderrBody).not.toContain('\uFFFD');
  });

  it.skipIf(process.platform !== 'win32')(
    'drops trailing half-character cleanly when CP936/GBK stdout and stderr are truncated at 64KB on Windows',
    async () => {
      const script = [
        'const pair = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);',
        'const cap = 65536;',
        'const repeats = Math.floor((cap - 1) / pair.length);',
        'const pad = cap - 1 - repeats * pair.length;',
        'const payload = Buffer.concat([Buffer.alloc(pad, 0x61), ...Array.from({ length: repeats }, () => pair), pair]);',
        'process.stdout.write(payload);',
        'process.stderr.write(payload);',
      ].join(' ');
      const cmdLine = `"${process.execPath}" -e "${script}"`;
      const result = await runShellCommand({ cmdLine, cwd: os.tmpdir() });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.endsWith(CAP_SUFFIX)).toBe(true);
      expect(result.stderr.endsWith(CAP_SUFFIX)).toBe(true);

      const stdoutBody = result.stdout.slice(0, -CAP_SUFFIX.length);
      const stderrBody = result.stderr.slice(0, -CAP_SUFFIX.length);
      expect(stdoutBody.endsWith('中文')).toBe(true);
      expect(stderrBody.endsWith('中文')).toBe(true);
      expect(stdoutBody).not.toContain('\uFFFD');
      expect(stderrBody).not.toContain('\uFFFD');
    },
  );
});

describe('runShellCommand timeout process tree cleanup', () => {
  it('completes a fast command normally with exitCode 0 and timedOut false', async () => {
    const cmdLine = `"${process.execPath}" -e "process.stdout.write('quick-ok')"`;
    const result = await runShellCommand({ cmdLine, cwd: os.tmpdir(), timeoutMs: 2_000, killGraceMs: 300 });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toBe('quick-ok');
    expect(result.stderr).toBe('');
  });

  it('terminates spawned child process trees on timeout and preserves prior output', async () => {
    const dir = await makeTempDir();
    const pidFile = path.join(dir, 'child.pid');
    const childScript = path.join(dir, 'child.cjs');
    const parentScript = path.join(dir, 'parent.cjs');

    await fs.writeFile(
      childScript,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "process.stdout.write('started\\n');",
        "setTimeout(() => { process.stdout.write('child-still-alive\\n'); }, 30_000);",
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      parentScript,
      [
        "const { spawn } = require('node:child_process');",
        `const child = spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: 'inherit' });`,
        'child.on("exit", (code) => process.exit(code ?? 0));',
      ].join('\n'),
      'utf8',
    );

    const nodeTimeoutMs = process.platform === 'win32' ? 1_500 : 800;
    const startedAt = Date.now();
    const result = await runShellCommand({
      cmdLine: `"${process.execPath}" "${parentScript}"`,
      cwd: dir,
      timeoutMs: nodeTimeoutMs,
      killGraceMs: 400,
    });
    const elapsed = Date.now() - startedAt;
    const childPid = await readTrackedPid(pidFile);

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(result.stdout).toContain('started');
    expect(result.stdout).not.toContain('child-still-alive');
    expect(elapsed).toBeLessThan(8_000);
    await expectProcessExited(childPid);
  });

  it.skipIf(process.platform === 'win32')(
    'terminates shell pipeline descendants on timeout without leaking sleep processes',
    async () => {
      const dir = await makeTempDir();
      const pidFile = path.join(dir, 'pipeline-sleep.pid');
      const cmdLine = `echo started; (sleep 30 & echo $! > "${pidFile}"; wait; echo child-still-alive) | cat`;

      const startedAt = Date.now();
      const result = await runShellCommand({
        cmdLine,
        cwd: dir,
        timeoutMs: 500,
        killGraceMs: 300,
      });
      const elapsed = Date.now() - startedAt;
      const sleepPid = await readTrackedPid(pidFile);

      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(-1);
      expect(result.stdout).toContain('started');
      expect(result.stdout).not.toContain('child-still-alive');
      expect(elapsed).toBeLessThan(6_000);
      await expectProcessExited(sleepPid);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'terminates a backgrounded descendant still holding stdout/stderr after the shell exits',
    async () => {
      const dir = await makeTempDir();
      const pidFile = path.join(dir, 'bg-sleep.pid');
      const cmdLine = `echo started; sleep 30 & echo $! > "${pidFile}"`;

      const startedAt = Date.now();
      const result = await runShellCommand({
        cmdLine,
        cwd: dir,
        timeoutMs: 500,
        killGraceMs: 300,
      });
      const elapsed = Date.now() - startedAt;
      const bgPid = await readTrackedPid(pidFile);

      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(-1);
      expect(result.stdout).toContain('started');
      expect(elapsed).toBeLessThan(6_000);
      await expectProcessExited(bgPid);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL for a process group that ignores SIGTERM',
    async () => {
      const dir = await makeTempDir();
      const pidFile = path.join(dir, 'stubborn-child.pid');
      const stubbornChild = path.join(dir, 'stubborn-child.cjs');
      const stubbornParent = path.join(dir, 'stubborn-parent.cjs');

      await fs.writeFile(
        stubbornChild,
        [
          "const fs = require('node:fs');",
          "process.on('SIGTERM', () => {});",
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          "process.stdout.write('started\\n');",
          "setTimeout(() => { process.stdout.write('child-still-alive\\n'); }, 30_000);",
        ].join('\n'),
        'utf8',
      );
      await fs.writeFile(
        stubbornParent,
        [
          "const { spawn } = require('node:child_process');",
          "process.on('SIGTERM', () => {});",
          `const child = spawn(process.execPath, [${JSON.stringify(stubbornChild)}], { stdio: 'inherit' });`,
          'child.on("exit", (code) => process.exit(code ?? 0));',
        ].join('\n'),
        'utf8',
      );

      const startedAt = Date.now();
      const result = await runShellCommand({
        cmdLine: `"${process.execPath}" "${stubbornParent}"`,
        cwd: dir,
        timeoutMs: 800,
        killGraceMs: 350,
      });
      const elapsed = Date.now() - startedAt;
      const childPid = await readTrackedPid(pidFile);

      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(-1);
      expect(result.stdout).toContain('started');
      expect(result.stdout).not.toContain('child-still-alive');
      expect(elapsed).toBeLessThan(6_000);
      await expectProcessExited(childPid);
    },
  );

  it('settles with captured output when a detached grandchild keeps stdout open', async () => {
    const dir = await makeTempDir();
    const pidFile = path.join(dir, 'detached-grandchild.pid');
    const grandchildScript = path.join(dir, 'detached-grandchild.cjs');
    const launcherScript = path.join(dir, 'launcher.cjs');

    await fs.writeFile(
      grandchildScript,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "process.stdout.write('started\\n');",
        "setTimeout(() => { process.stdout.write('child-still-alive\\n'); }, 30_000);",
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      launcherScript,
      [
        "const { spawn } = require('node:child_process');",
        `const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { detached: true, stdio: ['ignore', 1, 2] });`,
        'child.unref();',
      ].join('\n'),
      'utf8',
    );

    const nodeTimeoutMs = process.platform === 'win32' ? 1_500 : 800;
    const startedAt = Date.now();
    const result = await runShellCommand({
      cmdLine: `"${process.execPath}" "${launcherScript}"`,
      cwd: dir,
      timeoutMs: nodeTimeoutMs,
      killGraceMs: 350,
      forceSettleMs: 250,
    });
    const elapsed = Date.now() - startedAt;
    const grandchildPid = await readTrackedPid(pidFile);

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(result.stdout).toContain('started');
    expect(result.stdout).not.toContain('child-still-alive');
    expect(elapsed).toBeLessThan(8_000);
    expect(grandchildPid).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the POSIX process-group leader alive while a detached grandchild holds stdout open until teardown',
    async () => {
      const dir = await makeTempDir();
      const grandchildPidFile = path.join(dir, 'detached-grandchild.pid');
      const launcherPidFile = path.join(dir, 'launcher.pid');
      const pgidFile = path.join(dir, 'group-leader.pid');
      const grandchildScript = path.join(dir, 'detached-grandchild.cjs');
      const launcherScript = path.join(dir, 'launcher.cjs');

      await fs.writeFile(
        grandchildScript,
        [
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));`,
          "process.stdout.write('started\\n');",
          "setTimeout(() => { process.stdout.write('child-still-alive\\n'); }, 30_000);",
        ].join('\n'),
        'utf8',
      );
      await fs.writeFile(
        launcherScript,
        [
          "const fs = require('node:fs');",
          "const { spawn } = require('node:child_process');",
          `fs.writeFileSync(${JSON.stringify(launcherPidFile)}, String(process.pid));`,
          `const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { detached: true, stdio: ['ignore', 1, 2] });`,
          'child.unref();',
        ].join('\n'),
        'utf8',
      );

      const cmdLine = `ps -o pgid= -p $$ > "${pgidFile}"; "${process.execPath}" "${launcherScript}"`;
      const pending = runShellCommand({
        cmdLine,
        cwd: dir,
        timeoutMs: 900,
        killGraceMs: 300,
        forceSettleMs: 250,
      });

      let groupLeaderPid = 0;
      let launcherPid = 0;
      await vi.waitFor(
        async () => {
          const pgidRaw = (await fs.readFile(pgidFile, 'utf8')).trim();
          const launcherRaw = (await fs.readFile(launcherPidFile, 'utf8')).trim();
          const grandchildRaw = (await fs.readFile(grandchildPidFile, 'utf8')).trim();
          expect(Number(pgidRaw)).toBeGreaterThan(0);
          expect(Number(launcherRaw)).toBeGreaterThan(0);
          expect(Number(grandchildRaw)).toBeGreaterThan(0);
          groupLeaderPid = Number(pgidRaw);
          launcherPid = Number(launcherRaw);
          trackedPids.add(Number(grandchildRaw));
          trackedPids.add(groupLeaderPid);
          expect(isProcessAlive(launcherPid)).toBe(false);
        },
        { timeout: 1_500, interval: 50 },
      );

      expect(isProcessAlive(groupLeaderPid)).toBe(true);

      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(-1);
      expect(result.stdout).toContain('started');
      expect(result.stdout).not.toContain('child-still-alive');
      await expectProcessExited(groupLeaderPid);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves default SIGINT and SIGQUIT dispositions and INT traps for POSIX commands',
    async () => {
      const sigintResult = await runShellCommand({
        cmdLine: `kill -INT $$; echo survived-int`,
        cwd: os.tmpdir(),
        timeoutMs: 3_000,
        killGraceMs: 300,
      });
      expect(sigintResult.timedOut).toBe(false);
      expect(sigintResult.exitCode).not.toBe(0);
      expect(sigintResult.stdout).not.toContain('survived-int');

      const sigquitResult = await runShellCommand({
        cmdLine: `kill -QUIT $$; echo survived-quit`,
        cwd: os.tmpdir(),
        timeoutMs: 3_000,
        killGraceMs: 300,
      });
      expect(sigquitResult.timedOut).toBe(false);
      expect(sigquitResult.exitCode).not.toBe(0);
      expect(sigquitResult.stdout).not.toContain('survived-quit');

      const trapResult = await runShellCommand({
        cmdLine: `trap 'echo int-caught; exit 42' INT; kill -INT $$; echo missed-trap`,
        cwd: os.tmpdir(),
        timeoutMs: 3_000,
        killGraceMs: 300,
      });
      expect(trapResult.timedOut).toBe(false);
      expect(trapResult.exitCode).toBe(42);
      expect(trapResult.stdout).toContain('int-caught');
      expect(trapResult.stdout).not.toContain('missed-trap');
    },
  );
});
