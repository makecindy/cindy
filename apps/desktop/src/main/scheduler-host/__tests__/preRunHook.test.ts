/**
 * pre-run-hook 执行器测试:exit code 协议(0 放行 / 2 跳过 / 其它 fail-closed)、
 * stdin JSON 上下文、超时拦截、输出捕获。
 * 全部用 `node -e` 保证 macOS / Windows 双平台可跑(shell:true 下 cmd.exe 只
 * 识别双引号,内嵌 JS 一律用单引号字符串)。
 *
 * @vitest-environment node
 */

import { withPreRunHookDiagnosis } from '../pre-run-hook-diagnosis';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

const spawnCalls = vi.hoisted(() => ({ count: 0 }));
const spawnOverride = vi.hoisted(() => ({
  fn: null as null | ((...args: Parameters<typeof import('node:child_process').spawn>) => ReturnType<typeof import('node:child_process').spawn>),
}));
const jobOverride = vi.hoisted(() => ({
  fn: null as null | ((...args: Parameters<typeof import('../windows-background-process.js').spawnWindowsJobProcess>) => ReturnType<typeof import('../windows-background-process.js').spawnWindowsJobProcess>),
}));
vi.mock('../windows-background-process.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../windows-background-process.js')>();
  return { ...actual, spawnWindowsJobProcess: (...args: Parameters<typeof actual.spawnWindowsJobProcess>) =>
    jobOverride.fn ? jobOverride.fn(...args) : actual.spawnWindowsJobProcess(...args) };
});
const scopedOverride = vi.hoisted(() => ({
  fn: null as null | typeof import('../posix-scoped-process.js').spawnPosixScopedProcess,
}));
vi.mock('../posix-scoped-process.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../posix-scoped-process.js')>();
  return { ...actual, spawnPosixScopedProcess: (...args: Parameters<typeof actual.spawnPosixScopedProcess>) =>
    scopedOverride.fn ? scopedOverride.fn(...args) : actual.spawnPosixScopedProcess(...args) };
});
const shellCheckCalls = vi.hoisted(() => ({ count: 0 }));
const execFileOverride = vi.hoisted(() => ({
  fn: null as null | ((...args: Parameters<typeof import('node:child_process').execFile>) => ReturnType<typeof import('node:child_process').execFile>),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      spawnCalls.count += 1;
      if (spawnOverride.fn) return spawnOverride.fn(...args);
      return actual.spawn(...args);
    }) as typeof actual.spawn,
    execFile: ((...args: Parameters<typeof actual.execFile>) => {
      shellCheckCalls.count += 1;
      if (execFileOverride.fn) return execFileOverride.fn(...args);
      return actual.execFile(...args);
    }) as typeof actual.execFile,
  };
});

import {
  assertPreRunHookCommandSyntax,
  configurePreRunWindowsJobAddon,
  configurePreRunPosixLauncher,
  executePreRunHook,
  findShellSyntaxError,
  formatPreRunHookFailure,
  probeSpawnWorkingDir,
  resolveHookNodeEnv,
  resolvePreRunHookTimeoutMs,
  type PreRunHookStdinPayload,
} from '../pre-run-hook';
import { MainProcessWorkdirProbeClient } from '../../workdir-probe-host/MainProcessWorkdirProbeClient';
import { installSleepAware } from '../../sleepAware.js';
import { SchedulerProcessScope } from '../proc-util';

configurePreRunWindowsJobAddon(path.resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
configurePreRunPosixLauncher(path.resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));

const payload: PreRunHookStdinPayload = {
  event: 'schedule-pre-run',
  scheduleId: 's1',
  scheduleName: 'test schedule',
  runId: 'r1',
  firedAt: 1_700_000_000_000,
  workingDir: undefined,
};

describe('executePreRunHook', () => {
  describe('UTF-8 output', () => {
    async function capture(stdout: Buffer, stderr: Buffer, split: number, exitCode: number) {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      const spawnFake = () => {
        queueMicrotask(() => {
          child.stdout.emit('data', stdout.subarray(0, split));
          child.stderr.emit('data', stderr.subarray(0, split));
          child.stdout.emit('data', stdout.subarray(split));
          child.stderr.emit('data', stderr.subarray(split));
          child.emit('exit', exitCode, null);
          child.emit('close', exitCode);
        });
        return child;
      };
      spawnOverride.fn = spawnFake as unknown as NonNullable<typeof spawnOverride.fn>;
      const scopedHandle = () => ({
        child: spawnFake() as unknown as ReturnType<typeof import('node:child_process').spawn>,
        scopeEmpty: () => true,
        terminate: (done: (confirmed: boolean) => void) => { done(true); return true; },
      });
      jobOverride.fn = scopedHandle as unknown as NonNullable<typeof jobOverride.fn>;
      scopedOverride.fn = scopedHandle as unknown as NonNullable<typeof scopedOverride.fn>;
      try {
        return await executePreRunHook({ command: 'cindy-node-script "fixture.cjs"', stdinPayload: payload });
      } finally {
        spawnOverride.fn = null;
        jobOverride.fn = null;
        scopedOverride.fn = null;
      }
    }

    it.each([1, 2, 3, 4, 5, 6])('keeps interleaved streams separate at byte %i', async split => {
      const result = await capture(Buffer.from('中😀文'), Buffer.from('错🛠误'), split, 1);
      expect(result).toMatchObject({
        stdout: '中😀文', stderr: '错🛠误', stdoutTruncated: false, stderrTruncated: false, decision: 'block',
      });
      expect(formatPreRunHookFailure(result)).toContain('错🛠误');
    });

    it.each([0, 1])('counts original bytes for a recheck marker ending at the cap plus %i', async extra => {
      const marker = '\nCINDY_RECHECK_PENDING=r1\n';
      const prefix = '界' + 'x'.repeat(8192 + extra - Buffer.byteLength('界' + marker));
      const result = await capture(Buffer.from(prefix + marker), Buffer.alloc(0), 1, 0);
      expect(result.stdout).toBe(prefix + '\n');
      expect(result.stdoutTruncated).toBe(false);
      expect(result.recheckPending).toBe(extra ? undefined : true);
    });

    it('flushes incomplete sequences at close and applies the output cap to the final text', async () => {
      const tail = Buffer.from([0xe4, 0xb8]);
      const result = await capture(Buffer.concat([Buffer.alloc(8192, 120), tail]), tail, 1, 0);
      expect(result).toMatchObject({
        stdout: 'x'.repeat(8192), stdoutTruncated: true, stderr: '\uFFFD', stderrTruncated: false,
      });
    });

    it.runIf(process.platform === 'win32')('decodes split GB18030 cmd.exe stderr without mojibake on Windows shell hooks', async () => {
      const gbkStderr = Buffer.from([
        0x27, 0x6e, 0x6f, 0x64, 0x65, 0x27, 0x20,
        0xb2, 0xbb, 0xca, 0xc7, 0xc4, 0xda, 0xb2, 0xbf, 0xbb, 0xf2, 0xcd, 0xe2, 0xb2, 0xbf, 0xc3, 0xfc, 0xc1, 0xee,
      ]);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      spawnOverride.fn = () => {
        queueMicrotask(() => {
          child.stderr.emit('data', gbkStderr.subarray(0, 8));
          child.stderr.emit('data', gbkStderr.subarray(8));
          child.emit('exit', 1, null);
          child.emit('close', 1);
        });
        return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
      };
      const scopedHandle = (() => ({
        child: spawnOverride.fn!(process.execPath, [], {}),
        scopeEmpty: () => true,
        terminate: (done: (confirmed: boolean) => void) => { done(true); return true; },
      })) as unknown as NonNullable<typeof jobOverride.fn>;
      jobOverride.fn = scopedHandle;
      scopedOverride.fn = scopedHandle as unknown as typeof scopedOverride.fn;
      try {
        const result = await executePreRunHook({ command: 'echo check', stdinPayload: payload });
        expect(result.stderr).toBe("'node' 不是内部或外部命令");
        expect(formatPreRunHookFailure(result)).toContain("'node' 不是内部或外部命令");
      } finally {
        spawnOverride.fn = null;
        jobOverride.fn = null;
        scopedOverride.fn = null;
      }
    });
  });

  it.each([0, 1, 2])('only successful exits can attest healthy checks (exit %s)', async (exitCode) => {
    const result = await executePreRunHook({
      command: `node -e "console.log('CINDY_PRECHECK_OK'); process.exit(${exitCode})"`,
      stdinPayload: payload,
    });
    expect(result.checkSucceeded).toBe(exitCode === 1 ? undefined : true);
  });

  it.each([
    ['exact line', 'report\nCINDY_RECHECK_PENDING=r1\ndetail\n', 0, true, false],
    ['different run', 'CINDY_RECHECK_PENDING=old\n', 0, false, false],
    ['extra characters', 'CINDY_RECHECK_PENDING=r1 \n', 0, false, false],
    ['duplicate', 'CINDY_RECHECK_PENDING=r1\nCINDY_RECHECK_PENDING=r1\n', 0, false, false],
    ['marker before the cap', 'CINDY_RECHECK_PENDING=r1\r\n' + 'x'.repeat(8200), 0, true, true],
    ['marker past the byte cap', '界'.repeat(2800) + '\nCINDY_RECHECK_PENDING=r1\n', 0, false, false],
    ['marker cut in half', 'x'.repeat(8190) + '\nCINDY_RECHECK_PENDING=r1\n', 0, false, true],
    ['line ending past the cap', 'x'.repeat(8167) + '\nCINDY_RECHECK_PENDING=r1\n', 0, false, true],
    ['duplicate past the cap', 'CINDY_RECHECK_PENDING=r1\n' + 'x'.repeat(8200) + '\nCINDY_RECHECK_PENDING=r1\n', 0, false, true],
    ['skip', 'CINDY_RECHECK_PENDING=r1\n', 2, false, false],
    ['failure', 'CINDY_RECHECK_PENDING=r1\n', 1, false, false],
  ] as const)('reads recheck declarations from stdout: %s', async (scenario, stdout, exitCode, pending, truncated) => {
    const outputExpression = stdout.split(/(x{100,}|界{100,})/u).map((part, index) => index % 2
      ? `String.fromCodePoint(${part.codePointAt(0)}).repeat(${part.length})`
      : `Buffer.from('${Buffer.from(part).toString('base64')}','base64').toString()`).join('+');
    const result = await executePreRunHook({
      command: `node -e "const input=JSON.parse(require('fs').readFileSync(0,'utf8')); if(input.recheckPendingSupported!==true) process.exit(8); process.stdout.write(${outputExpression},()=>process.exit(${exitCode}));"`,
      stdinPayload: payload,
    });
    expect(result.exitCode).toBe(exitCode);
    expect(result.recheckPending).toBe(pending ? true : undefined);
    expect(result.stdoutTruncated).toBe(truncated);
    if (scenario === 'exact line') expect(result.stdout).toBe('report\ndetail\n');
    if (pending) expect(result.stdout).not.toContain('CINDY_RECHECK_PENDING');
  });

  it('keeps skip control lines when 2800 Chinese characters only exceed the byte limit', async () => {
    const nextCheckAt = Date.now() + 60_000;
    const result = await executePreRunHook({
      command: `node -e "console.log('CINDY_PRECHECK_OK'); console.log('CINDY_NEXT_CHECK_AT=${nextCheckAt}'); console.log(String.fromCodePoint(30028).repeat(2800)); process.exitCode=2;"`,
      stdinPayload: payload,
    });
    expect(result).toMatchObject({ exitCode: 2, decision: 'skip', checkSucceeded: true, nextCheckAt, stdoutTruncated: false });
    expect(result.stdout).toContain('界'.repeat(2800));
  });

  it.runIf(process.platform !== 'win32')('exposes a user-installed gh only to the PR gate with Node already on PATH', async () => {
    const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs');
    const home = mkdtempSync(path.join(os.tmpdir(), 'pr gate home-'));
    const account = vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: home });
    try {
      const bin = path.join(home, '.local', 'bin');
      const wrapper = path.join(home, 'pr-node.cjs');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      symlinkSync(process.execPath, path.join(home, 'node'));
      writeFileSync(wrapper, `
        require('node:child_process').execFileSync('gh', ['--version']);
        console.log('CINDY_PRECHECK_OK');
        process.exit(2);
      `);
      const env = { HOME: home, PATH: home };
      const processPath = process.env.PATH;
      const run = (args: string) => executePreRunHook({
        command: `node "${wrapper}" ${args}`, env, stdinPayload: payload,
      });

      await expect(run('pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/19481')).resolves.toMatchObject({
        decision: 'skip', status: 'skipped', exitCode: 2, checkSucceeded: true,
      });
      await expect(run('ordinary-check.mjs')).resolves.toMatchObject({
        decision: 'block', status: 'failed', stderr: expect.stringContaining('spawnSync gh ENOENT'),
      });
      expect(env).toEqual({ HOME: home, PATH: home });
      expect(process.env.PATH).toBe(processPath);
    } finally {
      account.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('records a blocked PR probe with its own device and retry deadline', async () => {
    const probe = { kind: 'dns', host: 'api.github.com', retryAt: 1_800_000, failures: 3, device: 'viewer' };
    const data = Buffer.from(JSON.stringify(probe)).toString('base64');
    const result = await executePreRunHook({
      command: `node -e "console.log('CINDY_PR_CHECK_DIAGNOSIS '+Buffer.from('${data}','base64'));process.exit(1)"`,
      stdinPayload: payload,
    });
    expect(result.prCheckDiagnosis).toEqual({ ...probe, device: expect.any(String) });
    expect(result.prCheckDiagnosis).not.toHaveProperty('device', 'viewer');
  });
  it('exit 0 → decision run', async () => {
    const result = await executePreRunHook({
      command: 'node -e "process.exit(0)"',
      stdinPayload: payload,
    });
    expect(result.decision).toBe('run');
    expect(result.status).toBe('passed');
    expect(result.checkSucceeded).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.spawnError).toBeUndefined();
  });

  it('exit 0 attests checkSucceeded even when stdout is truncated while exit 2 still requires untruncated CINDY_PRECHECK_OK', async () => {
    const passed = await executePreRunHook({
      command: 'node -e "process.stdout.write(\'x\'.repeat(10000)); process.exit(0)"',
      stdinPayload: payload,
    });
    expect(passed.status).toBe('passed');
    expect(passed.stdoutTruncated).toBe(true);
    expect(passed.checkSucceeded).toBe(true);

    const truncatedSkip = await executePreRunHook({
      command: 'node -e "process.stdout.write(\'CINDY_PRECHECK_OK\\n\' + \'x\'.repeat(10000)); process.exit(2)"',
      stdinPayload: payload,
    });
    expect(truncatedSkip.status).toBe('skipped');
    expect(truncatedSkip.stdoutTruncated).toBe(true);
    expect(truncatedSkip.checkSucceeded).toBeUndefined();
  });

  it('exit 2 → decision skip', async () => {
    const result = await executePreRunHook({
      command: 'node -e "process.exit(2)"',
      stdinPayload: payload,
    });
    expect(result.decision).toBe('skip');
    expect(result.status).toBe('skipped');
    expect(result.checkSucceeded).toBeUndefined();
    expect(result.exitCode).toBe(2);
  });

  it('其它退出码 fail-closed → decision block', async () => {
    const result = await executePreRunHook({
      command: 'node -e "process.exit(3)"',
      stdinPayload: payload,
    });
    expect(result.decision).toBe('block');
    expect(result.status).toBe('failed');
    expect(result.exitCode).toBe(3);
  });

  it('stdin 能读到 JSON 上下文(按 scheduleId 决策)', async () => {
    const js =
      "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const j=JSON.parse(d);console.log('sid='+j.scheduleId);process.exit(j.scheduleId==='s1'?2:0)})";
    const result = await executePreRunHook({
      command: `node -e "${js}"`,
      stdinPayload: payload,
    });
    expect(result.decision).toBe('skip');
    expect(result.stdout).toContain('sid=s1');
  });

  it('超时 fail-closed → decision block + timedOut', async () => {
    const result = await executePreRunHook({
      command: 'node -e "setTimeout(function(){process.exit(2)},30000)"',
      timeoutMs: 400,
      stdinPayload: payload,
    });
    expect(result.timedOut).toBe(true);
    expect(result.decision).toBe('block');
    expect(result.status).toBe('timed_out');
  }, 15_000);

  it.each([
    { mode: 'enforce', suspend: true, finish: true, scenario: 'lets a running hook finish after wake' },
    { mode: 'enforce', suspend: true, finish: false, scenario: 'expires after the remaining awake budget' },
    { mode: 'enforce', suspend: false, finish: false, scenario: 'keeps the ordinary awake timeout' },
    { mode: 'shadow', suspend: true, finish: false, scenario: 'logs the decision and expires after the remaining awake budget' },
  ] as const)('$mode $scenario', async ({ mode, suspend, finish }) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const events = new EventEmitter();
    const log = vi.fn();
    const stopSleepAware = installSleepAware({
      platform: 'darwin', mode,
      subscribe(event, listener) {
        events.on(event, listener);
        return () => { events.off(event, listener); };
      },
      now: Date.now, getSystemIdleTime: () => Infinity, startSampling: () => () => {}, log,
    });
    const childEvents = new EventEmitter();
    let empty = false;
    const exit = (code: number | null) => {
      empty = true;
      childEvents.emit('exit', code, null);
      childEvents.emit('close', code, null);
    };
    const child = Object.assign(childEvents, {
      kill: vi.fn(() => exit(null)),
    });
    const spawnHook = vi.fn(() => child as unknown as ReturnType<typeof import('node:child_process').spawn>);
    spawnOverride.fn = spawnHook;
    const handle = () => ({
      child: spawnHook(), scopeEmpty: () => empty,
      terminate: (done: (confirmed: boolean) => void) => { child.kill(); done(true); },
    });
    jobOverride.fn = handle;
    scopedOverride.fn = handle;
    try {
      const result = executePreRunHook({
        command: 'cindy-node-script "fixture.cjs"', timeoutMs: 180_000, stdinPayload: payload,
      });
      expect(spawnHook).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(11_000);
      if (suspend) {
        events.emit('suspend');
        await vi.advanceTimersByTimeAsync(220_000);
        expect(child.kill).not.toHaveBeenCalled();
        events.emit('resume');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(child.kill).not.toHaveBeenCalled();
        events.emit('unlock-screen');
        await vi.advanceTimersByTimeAsync(166_999);
      } else {
        await vi.advanceTimersByTimeAsync(168_999);
      }
      expect(child.kill).not.toHaveBeenCalled();
      if (finish) exit(0);
      else await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject(finish
        ? { status: 'passed', decision: 'run' }
        : { status: 'timed_out', decision: 'block', error: 'pre-run hook timed out after 180000ms' });
      expect(child.kill).toHaveBeenCalledTimes(finish ? 0 : 1);
      expect(log.mock.calls.some(([message]) => message === 'would-hold')).toBe(mode === 'shadow');
    } finally {
      spawnOverride.fn = null;
      jobOverride.fn = null;
      scopedOverride.fn = null;
      stopSleepAware();
      vi.useRealTimers();
    }
  });

  it('命令不存在(shell 报错退出)fail-closed → decision block', async () => {
    const result = await executePreRunHook({
      command: 'definitely-not-a-real-command-xdmaker-test',
      stdinPayload: payload,
    });
    expect(result.decision).toBe('block');
    expect(result.status).toBe('failed');
    expect(result.exitCode).not.toBe(2);
  });

  it('a crashed Node check reports the error line, not the crash location', async () => {
    const missing = path.join(os.tmpdir(), `cindy-missing-check-${process.pid}`, 'gate.mjs');
    const result = await executePreRunHook({ command: `node "${missing}"`, stdinPayload: payload });
    expect(result.decision).toBe('block');
    expect(formatPreRunHookFailure(result)).toBe(
      `pre-run hook failed with exit code 1: Error: Cannot find module '${missing}'`,
    );
    const noisy = await withPreRunHookDiagnosis({
      ...result, stderr: `Windows service lookup failed (10108)\r\n${result.stderr}`,
    }, 'node gate.mjs', undefined);
    expect(noisy.precheckContext?.code).toBe('MODULE_NOT_FOUND');
    expect(formatPreRunHookFailure(noisy)).toBe(formatPreRunHookFailure(result));
    expect(formatPreRunHookFailure({ ...noisy, stderrTruncated: true })).toContain('10108');
    expect(formatPreRunHookFailure({ ...noisy, error: 'explicit failure' })).toBe('pre-run hook failed: explicit failure');
  });

  it.each([
    ['single loader', ['- C:\\project\\gate.cjs']],
    ['nested loader', ['- C:\\work tree\\step.cjs', '- C:\\work tree\\gate.cjs']],
  ])('recognizes a CommonJS require stack after a startup warning (%s)', async (_case, entries) => {
    const error = "Error: Cannot find module 'missing.cjs'";
    const stderr = [
      'Windows service lookup failed (10108)', 'node:internal/modules/cjs/loader:1524',
      '  throw err;', '  ^', '', error, 'Require stack:', ...entries,
      '    at Function._resolveFilename (node:internal/modules/cjs/loader:1421:15)',
      "  code: 'MODULE_NOT_FOUND',",
    ].join('\r\n');
    const result = await withPreRunHookDiagnosis({
      status: 'failed', decision: 'block', exitCode: 1, durationMs: 1,
      stdout: '', stderr, stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
    }, 'cindy-node-script "gate.cjs"', undefined);
    expect(result.precheckContext?.code).toBe('MODULE_NOT_FOUND');
    expect(formatPreRunHookFailure(result)).toBe('pre-run hook failed with exit code 1: ' + error);
    expect(formatPreRunHookFailure({ ...result, stderrTruncated: true })).toContain('10108');
  });

  it('reports a missing dependency when node -e prints a warning before require fails', async () => {
    const missing = `./cindy-missing-check-${process.pid}.cjs`;
    const command = `node -e "console.error('Windows service lookup failed (10108)'); require('${missing}')"`;
    const result = await executePreRunHook({ command, stdinPayload: payload });
    expect(result.decision).toBe('block');
    expect(result.stderr).toContain('Windows service lookup failed (10108)');
    expect(result.stderr).toContain('Require stack:');
    expect(formatPreRunHookFailure(result)).toBe(
      `pre-run hook failed with exit code 1: Error: Cannot find module '${missing}'`,
    );
  });

  it('recognizes a Node crash location before truncating a long path', () => {
    const location = `/tmp/${'x'.repeat(220)}/gate.mjs:1520`;
    expect(formatPreRunHookFailure({
      status: 'failed', decision: 'block', exitCode: 1, durationMs: 1,
      stdout: '', stderr: `${location}\nthrow new Error('boom');\n^\nError: boom\n`,
      stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
    })).toBe('pre-run hook failed with exit code 1: Error: boom');
  });

  it.each([
    ['multiline JSON', JSON.stringify({ error: { message: ' upstream request\r\n  timed out\u2028retry later ' } }, null, 2), false, 'upstream request timed out retry later'],
    ['long JSON message', JSON.stringify({ error: { message: 'x'.repeat(201) } }), false, `${'x'.repeat(200)}…`],
    ['malformed JSON', '{\n  "error":', false, '{'],
    ['truncated capture', '{\n  "error": {"message": "partial capture"}\n}', true, '{'],
    ['blank message', '{\n  "error": {"message": "  \\n"}\n}', false, '{'],
    ['non-string message', '{\n  "error": {"message": 42}\n}', false, '{'],
    ['plain text', 'gh not found\nsecond line', false, 'gh not found'],
    ['unrelated error', 'check failed\nError: detail\n    at test', false, 'check failed'],
    ['location without stack', 'check failed\n/file.js:42\n^\nError: quoted', false, 'check failed'],
    ['empty require stack', "check failed\n/file.js:42\n^\nError: Cannot find module 'x'\nRequire stack:\n    at fn", false, 'check failed'],
    ['require stack without frame', "check failed\n/file.js:42\n^\nError: Cannot find module 'x'\nRequire stack:\n- /x.js", false, 'check failed'],
    ['unrelated stack text', 'check failed\n/file.js:42\n^\nError: quoted\nRequire stack:\n- /x.js\n    at fn', false, 'check failed'],
    ['earlier error', 'Error: primary\nnode:internal/test:1\n^\nError: later\n    at fn', false, 'Error: primary'],
  ])('formats a failed hook with %s', (_case, stderr, stderrTruncated, reason) => {
    expect(formatPreRunHookFailure({
      status: 'failed', decision: 'block', exitCode: 1, durationMs: 1,
      stdout: '', stderr, stdoutTruncated: false, stderrTruncated, timedOut: false, aborted: false,
    })).toBe(`pre-run hook failed with exit code 1: ${reason}`);
  });

  it('stdout / stderr 分别捕获', async () => {
    const result = await executePreRunHook({
      command: 'node -e "console.log(\'to-out\');console.error(\'to-err\');process.exit(0)"',
      stdinPayload: payload,
    });
    expect(result.stdout).toContain('to-out');
    expect(result.stderr).toContain('to-err');
  });

  it('JavaScript 语法错误会阻止执行', async () => {
    const result = await executePreRunHook({
      command: 'node -e "const ="',
      stdinPayload: payload,
    });
    expect(result.status).toBe('failed');
    expect(result.decision).toBe('block');
    expect(result.exitCode).not.toBe(0);
  });

  it.skipIf(process.platform === 'win32')(
    'shell 语法错误(sh 退出码同为 2)按失败阻止,不当成跳过',
    async () => {
      const result = await executePreRunHook({
        command: `node -e "process.exit(0)" '//`,
        stdinPayload: payload,
      });
      expect(result.status).toBe('failed');
      expect(result.decision).toBe('block');
      expect(result.error).toMatch(/^shell syntax error in command: /);
      expect(result.stderr).not.toBe('');
      expect(formatPreRunHookFailure(result)).toContain('shell syntax error');
    },
  );

  it('spawn 失败会保留启动错误并阻止执行', async () => {
    const missingCwd = path.join(os.tmpdir(), `cindy-missing-hook-cwd-${process.pid}-${Date.now()}`);
    const result = await executePreRunHook({
      command: 'node -e "process.exit(0)"',
      cwd: missingCwd,
      stdinPayload: payload,
    });
    expect(result.status).toBe('failed');
    expect(result.decision).toBe('block');
    expect(result.spawnError).toContain('working directory does not exist');
    expect(result.spawnError).toContain(missingCwd);
    expect(result.spawnError).not.toContain('spawn /bin/sh ENOENT');
    expect(result.error).toBe(result.spawnError);
    expect(formatPreRunHookFailure(result)).toContain('working directory does not exist');
  });

  it('reports non-directory cwd clearly instead of a shell spawn ENOENT', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cindy-hook-notdir-'));
    try {
      const filePath = path.join(dir, 'not-a-dir.txt');
      writeFileSync(filePath, 'hello', 'utf8');
      const result = await executePreRunHook({
        command: 'node -e "process.exit(0)"',
        cwd: filePath,
        stdinPayload: payload,
      });
      expect(result.status).toBe('failed');
      expect(result.decision).toBe('block');
      expect(result.spawnError).toContain('working directory is not a directory');
      expect(result.spawnError).toContain(filePath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports missing cwd clearly for cindy-node-script hooks too', async () => {
    const missingCwd = path.join(os.tmpdir(), `cindy-missing-node-script-cwd-${process.pid}-${Date.now()}`);
    const result = await executePreRunHook({
      command: 'cindy-node-script "gate.mjs"',
      cwd: missingCwd,
      stdinPayload: payload,
    });
    expect(result.status).toBe('failed');
    expect(result.decision).toBe('block');
    expect(result.spawnError).toContain('working directory does not exist');
    expect(result.spawnError).toContain(missingCwd);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves trailing whitespace in cwd instead of redirecting to the trimmed sibling directory',
    async () => {
      const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('node:fs');
      const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-hook-ws-cwd-'));
      const trimmedDir = path.join(root, 'repo');
      const spacedDir = `${trimmedDir} `;
      try {
        mkdirSync(trimmedDir, { recursive: true });
        mkdirSync(spacedDir, { recursive: true });
        writeFileSync(path.join(trimmedDir, 'gate.mjs'), 'console.log("wrong-trimmed"); process.exit(0);\n', 'utf8');
        writeFileSync(path.join(spacedDir, 'gate.mjs'), 'console.log("exact-spaced"); process.exit(2);\n', 'utf8');

        const nodeScriptResult = await executePreRunHook({
          command: 'cindy-node-script "gate.mjs"',
          cwd: spacedDir,
          stdinPayload: payload,
        });
        expect(nodeScriptResult.status).toBe('skipped');
        expect(nodeScriptResult.stdout.trim()).toBe('exact-spaced');

        const shellResult = await executePreRunHook({
          command: 'node -e "console.log(JSON.stringify(process.cwd())); process.exit(2)"',
          cwd: spacedDir,
          stdinPayload: payload,
        });
        expect(shellResult.status).toBe('skipped');
        expect(realpathSync(JSON.parse(shellResult.stdout.trim()) as string)).toBe(realpathSync(spacedDir));

        rmSync(spacedDir, { recursive: true, force: true });
        const missingSpaced = await executePreRunHook({
          command: 'cindy-node-script "gate.mjs"',
          cwd: spacedDir,
          stdinPayload: payload,
        });
        expect(missingSpaced.status).toBe('failed');
        expect(missingSpaced.decision).toBe('block');
        expect(missingSpaced.spawnError).toContain('working directory does not exist');
        expect(missingSpaced.spawnError).toContain(spacedDir);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('distinguishes TOCTOU deleted cwd from a genuinely missing shell on spawn ENOENT without close dropping spawnError', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cindy-hook-toctou-'));
    const rawError = process.platform === 'win32'
      ? 'CreateProcessW (job list): The system cannot find the path specified. (os error 3)'
      : 'spawn /bin/sh ENOENT';
    const failJob = (removeCwd: boolean) => () => {
      if (removeCwd) rmSync(dir, { recursive: true, force: true });
      throw Object.assign(new Error(rawError), { code: 'GenericFailure' });
    };
    try {
      jobOverride.fn = failJob(true);
      spawnOverride.fn = (() => {
        rmSync(dir, { recursive: true, force: true });
        const fakeChild = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() }),
          kill: vi.fn(),
        });
        queueMicrotask(() => {
          fakeChild.emit('error', Object.assign(new Error('spawn /bin/sh ENOENT'), { code: 'ENOENT' }));
          fakeChild.emit('close', null);
        });
        return fakeChild as unknown as ReturnType<typeof import('node:child_process').spawn>;
      }) as typeof spawnOverride.fn;

      scopedOverride.fn = () => ({
        child: spawnOverride.fn!('/bin/sh', [], {}), scopeEmpty: () => true, terminate: done => done(true),
      });
      const toctouResult = await executePreRunHook({
        command: 'node -e "process.exit(0)"',
        cwd: dir,
        stdinPayload: payload,
      });
      expect(toctouResult.status).toBe('failed');
      expect(toctouResult.decision).toBe('block');
      expect(toctouResult.spawnError).toContain('working directory does not exist');
      expect(toctouResult.spawnError).toContain(dir);
      expect(toctouResult.spawnError).not.toContain(rawError);

      const existingDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-hook-existing-'));
      try {
        jobOverride.fn = failJob(false);
        spawnOverride.fn = (() => {
          const fakeChild = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() }),
            kill: vi.fn(),
          });
          queueMicrotask(() => {
            fakeChild.emit('error', Object.assign(new Error('spawn /bin/sh ENOENT'), { code: 'ENOENT' }));
            fakeChild.emit('close', null);
          });
          return fakeChild as unknown as ReturnType<typeof import('node:child_process').spawn>;
        }) as typeof spawnOverride.fn;

        scopedOverride.fn = () => ({
          child: spawnOverride.fn!('/bin/sh', [], {}), scopeEmpty: () => true, terminate: done => done(true),
        });
        const missingShellResult = await executePreRunHook({
          command: 'node -e "process.exit(0)"',
          cwd: existingDir,
          stdinPayload: payload,
        });
        expect(missingShellResult.status).toBe('failed');
        expect(missingShellResult.decision).toBe('block');
        expect(missingShellResult.spawnError).toBe(rawError);
      } finally {
        rmSync(existingDir, { recursive: true, force: true });
      }
    } finally {
      spawnOverride.fn = null;
      jobOverride.fn = null;
      scopedOverride.fn = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stdout 超过 8KB 会截断并留下标记', async () => {
    const result = await executePreRunHook({
      command: 'node -e "process.stdout.write(\'x\'.repeat(9000))"',
      stdinPayload: payload,
    });
    expect(result.status).toBe('passed');
    expect(result.stdout).toHaveLength(8 * 1024);
    expect(result.stdoutTruncated).toBe(true);
  });

  it('信号已 abort(任务已 pause/delete)→ 不 spawn 直接返回 aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executePreRunHook({
      command: 'node -e "process.exit(2)"',
      signal: controller.signal,
      stdinPayload: payload,
    });
    expect(result.aborted).toBe(true);
    expect(result.status).toBe('aborted');
    expect(result.decision).toBe('block');
    expect(result.exitCode).toBeNull();
  });

  it('执行中 abort → 树杀进程并及时 settle(不等满超时)', async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = executePreRunHook({
      command: 'node -e "setTimeout(function(){process.exit(2)},30000)"',
      timeoutMs: 60_000,
      signal: controller.signal,
      stdinPayload: payload,
    });
    setTimeout(() => controller.abort(), 300);
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(result.status).toBe('aborted');
    expect(result.decision).toBe('block');
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 15_000);
});

describe.skipIf(process.platform === 'win32')('前置检查命令语法预检', () => {
  it('语法正确的命令(含引号路径、管道、heredoc)不报错,且不会被执行', async () => {
    await expect(findShellSyntaxError(`node '/a b/x.mjs' --flag`)).resolves.toBeUndefined();
    await expect(findShellSyntaxError('git fetch -q && python3 - scan <<EOF\nx\nEOF')).resolves.toBeUndefined();
    await expect(findShellSyntaxError('exit 7')).resolves.toBeUndefined();
  });

  it('引号未配平 / 结构未闭合 → 返回 shell 报错', async () => {
    await expect(findShellSyntaxError(`node '/a b/x.mjs'//'`)).resolves.toBeTruthy();
    await expect(findShellSyntaxError('if true; then echo')).resolves.toBeTruthy();
  });

  it('命令含 NUL:预检不同步抛错,执行仍折叠成失败结果', async () => {
    await expect(findShellSyntaxError('node -e "1"\0')).resolves.toBeUndefined();
    const result = await executePreRunHook({ command: 'node -e "1"\0', stdinPayload: payload });
    expect(result.status).toBe('failed');
    expect(result.decision).toBe('block');
    expect(result.spawnError || result.error).toBeTruthy();
  });

  it('预检耗尽超时预算 → 直接 timed_out,不再启动真实命令', async () => {
    spawnCalls.count = 0;
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    type ExecFile = typeof import('node:child_process').execFile;
    execFileOverride.fn = ((...args: Parameters<ExecFile>) => {
      now.mockReturnValue(1_700_000_000_001);
      const callback = args[args.length - 1] as (error: null, stdout: string, stderr: string) => void;
      callback(null, '', '');
      return undefined as unknown as ReturnType<ExecFile>;
    }) as ExecFile;
    try {
      const result = await executePreRunHook({
        command: 'node -e "process.exit(0)" exhausted-precheck-budget',
        timeoutMs: 1,
        stdinPayload: payload,
      });
      expect(result.status).toBe('timed_out');
      expect(result.decision).toBe('block');
      expect(result.timedOut).toBe(true);
      expect(spawnCalls.count).toBe(0);
    } finally {
      execFileOverride.fn = null;
      now.mockRestore();
    }
  });

  it('预检响应取消信号:已取消时不再预检,执行返回 aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(findShellSyntaxError(`node '/a b/x.mjs'//'`, { signal: controller.signal }))
      .resolves.toBeUndefined();
  });

  it('保存时校验:语法错误抛 invalid,正确命令放行', async () => {
    await expect(assertPreRunHookCommandSyntax(`node '/a b/x.mjs'//'`)).rejects.toThrow(
      /^invalid pre-run hook configuration: shell syntax error in command: /,
    );
    await expect(assertPreRunHookCommandSyntax(`xdt-node '/a b/x.mjs'`)).resolves.toBeUndefined();
  });
});

describe('syntax check process ownership', () => {
  it.each(['shutdown', 'abort'] as const)('owns a running check during %s', async mode => {
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const scope = new SchedulerProcessScope();
    const controller = new AbortController();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    let pid: number | undefined;
    execFileOverride.fn = ((...args: Parameters<typeof actual.execFile>) => {
      const callback = args[args.length - 1] as (error: Error | null, stdout: string, stderr: string) => void;
      const child = actual.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true });
      pid = child.pid;
      child.once('close', () => callback(Object.assign(new Error('terminated'), { code: 'ABORT_ERR' }), '', ''));
      if (mode === 'abort') controller.abort();
      return child;
    }) as typeof actual.execFile;
    try {
      const running = scope.run(() => executePreRunHook({
        command: `echo ownership-${Math.random()}`, signal: controller.signal, stdinPayload: payload,
      }));
      expect(pid).toBeDefined();
      expect(scope.hasChildren).toBe(true);
      if (mode === 'shutdown') {
        const rejected = expect(running).rejects.toThrow('scope is closed');
        expect(await scope.shutdown(5000)).toBe(true);
        await rejected;
      } else {
        expect((await running).status).toBe('aborted');
        expect(await scope.shutdown(5000)).toBe(true);
      }
      expect(() => process.kill(pid!, 0)).toThrow();
      expect(scope.hasChildren).toBe(false);
    } finally {
      await scope.shutdown(5000);
      execFileOverride.fn = null;
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('does not launch a check in a closed scope', async () => {
    const scope = new SchedulerProcessScope();
    await scope.shutdown();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const baseline = shellCheckCalls.count;
      await expect(scope.run(() => executePreRunHook({ command: `echo closed-${Math.random()}`, stdinPayload: payload })))
        .rejects.toThrow('scope is closed');
      expect(shellCheckCalls.count).toBe(baseline);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

describe.skipIf(process.platform === 'win32')('语法预检降噪(跳过 + 缓存)', () => {
  it('cindy-node-script 全程不起 sh:执行走真实脚本进程,退出码协议不变;保存校验同样跳过', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'script-hook-noise-'));
    try {
      const script = path.join(dir, 'gate.mjs');
      writeFileSync(script, 'process.exit(2)\n', 'utf8');
      const command = `cindy-node-script "${script}"`;
      const baseline = shellCheckCalls.count;
      const result = await executePreRunHook({ command, stdinPayload: payload });
      expect(result.decision).toBe('skip');
      expect(result.exitCode).toBe(2);
      expect(shellCheckCalls.count).toBe(baseline);
      await expect(assertPreRunHookCommandSyntax(command)).resolves.toBeUndefined();
      expect(shellCheckCalls.count).toBe(baseline);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('无语法错误的结论进缓存:同一命令第二次执行不再起 sh', async () => {
    const command = `node -e "process.exit(0)" cache-ok-${Date.now()}-${Math.random()}`;
    const baseline = shellCheckCalls.count;
    expect((await executePreRunHook({ command, stdinPayload: payload })).decision).toBe('run');
    expect(shellCheckCalls.count).toBe(baseline + 1);
    expect((await executePreRunHook({ command, stdinPayload: payload })).decision).toBe('run');
    expect(shellCheckCalls.count).toBe(baseline + 1);
  });

  it('语法错误的结论同样缓存:两次都拦截,sh 只起一次', async () => {
    const command = `node -e "process.exit(0)" '// cache-err-${Date.now()}-${Math.random()}`;
    const baseline = shellCheckCalls.count;
    for (let round = 0; round < 2; round++) {
      const result = await executePreRunHook({ command, stdinPayload: payload });
      expect(result.decision).toBe('block');
      expect(result.error).toMatch(/^shell syntax error in command: /);
    }
    expect(shellCheckCalls.count).toBe(baseline + 1);
  });

  it('没查成的不缓存(NUL 参数同步抛错属无结论):同命令两次预检各自起 sh', async () => {
    const command = 'node -e "1"\0';
    const baseline = shellCheckCalls.count;
    await expect(findShellSyntaxError(command)).resolves.toBeUndefined();
    await expect(findShellSyntaxError(command)).resolves.toBeUndefined();
    expect(shellCheckCalls.count).toBe(baseline + 2);
  });

  it('异步回调失败(ENOENT 形态)同样不缓存:同命令两次预检各自起 sh', async () => {
    const command = `node -e "process.exit(0)" async-inject-${Date.now()}-${Math.random()}`;
    const baseline = shellCheckCalls.count;
    type ExecFile = typeof import('node:child_process').execFile;
    execFileOverride.fn = ((...args: Parameters<ExecFile>) => {
      const cb = args[args.length - 1] as (err: Error | null) => void;
      cb(Object.assign(new Error('spawn /bin/sh ENOENT'), { code: 'ENOENT' }));
      return undefined as unknown as ReturnType<ExecFile>;
    }) as ExecFile;
    try {
      await expect(findShellSyntaxError(command)).resolves.toBeUndefined();
      await expect(findShellSyntaxError(command)).resolves.toBeUndefined();
      expect(shellCheckCalls.count).toBe(baseline + 2);
    } finally {
      execFileOverride.fn = null;
    }
  });

  it('缓存有界(128 条 LRU):第 129 条把最旧挤出,再查最旧一条会重新起 sh', async () => {
    const make = (n: number) => `node -e "process.exit(0)" evict-${Date.now()}-${n}`;
    const first = make(0);
    const baseline = shellCheckCalls.count;
    await expect(findShellSyntaxError(first)).resolves.toBeUndefined();
    for (let n = 1; n < 129; n++) await expect(findShellSyntaxError(make(n))).resolves.toBeUndefined();
    expect(shellCheckCalls.count).toBe(baseline + 129);
    await expect(findShellSyntaxError(first)).resolves.toBeUndefined();
    expect(shellCheckCalls.count).toBe(baseline + 130);
  }, 20_000);
});

describe('resolvePreRunHookTimeoutMs(无默认超时)', () => {
  it('未传 / 非法 / ≤0 → undefined(不限时,不回落任何默认值)', () => {
    expect(resolvePreRunHookTimeoutMs(undefined)).toBeUndefined();
    expect(resolvePreRunHookTimeoutMs(Number.NaN)).toBeUndefined();
    expect(resolvePreRunHookTimeoutMs(0)).toBeUndefined();
    expect(resolvePreRunHookTimeoutMs(-5)).toBeUndefined();
  });

  it('显式正数原样生效(取整,无上限钳制)', () => {
    expect(resolvePreRunHookTimeoutMs(400.9)).toBe(400);
    expect(resolvePreRunHookTimeoutMs(10 * 60_000)).toBe(10 * 60_000);
  });
});

describe('resolveHookCommand(xdt-node 前缀解析)', () => {
  it('Electron 中旧命令执行真实 Node 脚本，入口缺失则阻止', async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'legacy-hook-'));
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'test' });
    try {
      const script = path.join(dir, 'check.mjs');
      if (process.platform !== 'win32') writeFileSync(path.join(dir, 'node'), '', { mode: 0o644 });
      const env = { ...process.env, PATH: [dir, path.dirname(process.execPath)].join(path.delimiter) };
      const run = () => executePreRunHook({ command: `xdt-node "${script}"`, cwd: dir, env, stdinPayload: payload });
      expect((await run()).decision).toBe('block');
      writeFileSync(script, "import fs from 'node:fs'; fs.writeFileSync('ran', 'yes'); process.exit(2)");
      expect((await run()).decision).toBe('skip');
      expect(readFileSync(path.join(dir, 'ran'), 'utf8')).toBe('yes');
    } finally {
      Reflect.deleteProperty(process.versions, 'electron');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('端到端:xdt-node 命令真实执行(测试环境 execPath 即 node)→ exit 2 = skip', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const pathMod = await import('node:path');
    const dir = mkdtempSync(pathMod.join(tmpdir(), 'xdt-node-hook-'));
    try {
      const script = pathMod.join(dir, 'gate.mjs');
      writeFileSync(script, 'process.exit(2)\n', 'utf8');
      const result = await executePreRunHook({
        command: `xdt-node "${script}"`,
        stdinPayload: payload,
      });
      expect(result.decision).toBe('skip');
      expect(result.exitCode).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CINDY_NEXT_CHECK_AT, CINDY_PR_WEBHOOK_HEALTHY and fallback Node PATH', () => {
  it('parses CINDY_NEXT_CHECK_AT on skip (clamped to 24h) and injects CINDY_PR_WEBHOOK_HEALTHY=1', async () => {
    const targetTs = Date.now() + 3 * 3_600_000;
    const result = await executePreRunHook({
      command: `node -e "const fs=require('fs'); const s=JSON.parse(fs.readFileSync(0,'utf8')); if (process.env.CINDY_PR_WEBHOOK_HEALTHY==='1' && s.webhookHealthy===true) { console.log('CINDY_NEXT_CHECK_AT=${targetTs}'); console.log('CINDY_PRECHECK_OK'); process.exit(2); } process.exit(1);"`,
      stdinPayload: { ...payload, webhookHealthy: true },
    });
    expect(result.decision).toBe('skip');
    expect(result.checkSucceeded).toBe(true);
    expect(result.nextCheckAt).toBe(targetTs);

    const farFuture = Date.now() + 96 * 3_600_000;
    const clamped = await executePreRunHook({
      command: `node -e "console.log('CINDY_NEXT_CHECK_AT=${farFuture}'); process.exit(2);"`,
      stdinPayload: payload,
    });
    expect(clamped.decision).toBe('skip');
    expect(clamped.nextCheckAt).toBeDefined();
    expect(clamped.nextCheckAt!).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000 + 5_000);
  });

  it('appends only executable user tools to a PR gate when standard Node directories are empty', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const home = mkdtempSync(path.join(os.tmpdir(), 'pr gate tools-'));
    const account = vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: home });
    try {
      const bin = path.join(home, '.local', 'bin');
      const nodeBin = path.join(home, '.local', 'node', 'bin');
      const node = path.join(nodeBin, process.platform === 'win32' ? 'node.exe' : 'node');
      const gh = path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh');
      mkdirSync(nodeBin, { recursive: true });
      mkdirSync(bin, { recursive: true });
      writeFileSync(node, '', { mode: 0o755 });
      writeFileSync(gh, '', { mode: 0o755 });
      const env = { HOME: home, PATH: path.join(home, 'empty') };
      const options = { prGate: true, fallbackDirs: [] };
      const resolved = await resolveHookNodeEnv(env, options);
      if (process.platform === 'win32') {
        expect(resolved).toEqual({ env, executable: undefined });
      } else {
        expect(resolved.executable).toBe(node);
        expect(resolved.env.PATH).toBe([env.PATH, nodeBin, bin].join(path.delimiter));
        const repeated = await resolveHookNodeEnv(resolved.env, options);
        expect(repeated.env.PATH).toBe(resolved.env.PATH);
      }
      for (const HOME of ['.', home + path.delimiter + 'other']) {
        const badHome = { ...env, HOME };
        expect((await resolveHookNodeEnv(badHome, options)).env).toBe(badHome);
      }
    } finally {
      account.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('resolveHookNodeEnv appends fallback Node dir to PATH only when node is absent from PATH', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-node-fallback-'));
    try {
      const binName = process.platform === 'win32' ? 'node.exe' : 'node';
      writeFileSync(path.join(dir, binName), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const missingEnv: NodeJS.ProcessEnv = { PATH: '/nonexistent-dir-cindy-test' };
      const resolved = await resolveHookNodeEnv(missingEnv, {
        fallbackDirs: [dir],
        webhookHealthy: true,
        skipCache: true,
      });
      expect(resolved.executable).toBe(path.join(dir, binName));
      expect(resolved.env.PATH).toBe(`/nonexistent-dir-cindy-test${path.delimiter}${dir}`);
      expect(resolved.env.CINDY_PR_WEBHOOK_HEALTHY).toBe('1');

      const existingEnv: NodeJS.ProcessEnv = { PATH: dir };
      const preserved = await resolveHookNodeEnv(existingEnv, {
        fallbackDirs: ['/should-not-be-used'],
        skipCache: true,
      });
      expect(preserved.executable).toBe(path.join(dir, binName));
      expect(preserved.env.PATH).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('probeSpawnWorkingDir bounded concurrency', () => {
  it('deduplicates repeated hung probes for the same path and caps concurrent underlying stat calls via shared probe pool', async () => {
    const client = new MainProcessWorkdirProbeClient({
      log: { warn: vi.fn() },
      maxInFlight: 2,
    });
    const runBounded = client.runBounded.bind(client);
    const pendingResolvers: Array<() => void> = [];
    let samePathStatCalls = 0;
    const hungSameStat = () => {
      samePathStatCalls += 1;
      return new Promise<{ isDirectory(): boolean }>((resolve) => {
        pendingResolvers.push(() => resolve({ isDirectory: () => true }));
      });
    };

    try {
      const sameTarget = '/mnt/hung-nfs/project';
      const sameResults = await Promise.all([
        probeSpawnWorkingDir(sameTarget, { timeoutMs: 25, statDir: hungSameStat, runBounded }),
        probeSpawnWorkingDir(sameTarget, { timeoutMs: 25, statDir: hungSameStat, runBounded }),
        probeSpawnWorkingDir(sameTarget, { timeoutMs: 25, statDir: hungSameStat, runBounded }),
      ]);
      expect(sameResults).toEqual([undefined, undefined, undefined]);
      expect(samePathStatCalls).toBe(1);

      const retryAfterTimeout = await probeSpawnWorkingDir(sameTarget, {
        timeoutMs: 25,
        statDir: hungSameStat,
        runBounded,
      });
      expect(retryAfterTimeout).toBeUndefined();
      expect(samePathStatCalls).toBe(1);

      let distinctStatCalls = 0;
      const hungDistinctStat = () => {
        distinctStatCalls += 1;
        return new Promise<{ isDirectory(): boolean }>((resolve) => {
          pendingResolvers.push(() => resolve({ isDirectory: () => true }));
        });
      };
      const distinctResults = await Promise.all([
        probeSpawnWorkingDir('/mnt/hung-nfs/dir-a', { timeoutMs: 25, statDir: hungDistinctStat, runBounded }),
        probeSpawnWorkingDir('/mnt/hung-nfs/dir-b', { timeoutMs: 25, statDir: hungDistinctStat, runBounded }),
        probeSpawnWorkingDir('/mnt/hung-nfs/dir-c', { timeoutMs: 25, statDir: hungDistinctStat, runBounded }),
      ]);
      expect(distinctResults).toEqual([undefined, undefined, undefined]);
      expect(samePathStatCalls + distinctStatCalls).toBeLessThanOrEqual(2);

      for (const release of pendingResolvers) release();
      await Promise.resolve();
      const missingResult = await probeSpawnWorkingDir('/missing/recovered-check', {
        timeoutMs: 200,
        statDir: async () => {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
        runBounded,
      });
      expect(missingResult).toBe('working directory does not exist: /missing/recovered-check');
    } finally {
      for (const release of pendingResolvers) release();
      client.dispose();
    }
  });
});

it('keeps the check filename and HTTP error even when the first 200 characters omit the cause', async () => {
  const hook = { status: 'failed', decision: 'block', exitCode: 1, durationMs: 1,
    stdout: '', stderr: 'x'.repeat(220) + ' (HTTP 404)', stdoutTruncated: false,
    stderrTruncated: false, timedOut: false, aborted: false } as const;
  for (const command of ["node '/private/path/watch.mjs'", 'node "C:\\local path\\watch.mjs"']) {
    expect((await withPreRunHookDiagnosis(hook, command, undefined)).precheckContext)
      .toEqual({ script: 'watch.mjs', code: 'HTTP 404' });
  }
  for (const command of [
    'cindy-node-script "../.memory-review-check-v1.cjs"',
    'cindy-node-script "C:\\local path\\.memory-review-check-v1.cjs"',
  ]) {
    expect((await withPreRunHookDiagnosis(hook, command, undefined)).precheckContext)
      .toEqual({ script: '.memory-review-check-v1.cjs', code: 'HTTP 404' });
  }
  for (const command of [
    'node watch.mjs --extra private',
    'cindy-node-script "watch.cjs" --extra private',
    'cindy-node-script "private.txt"',
    'cindy-node-script "private$secret.cjs"',
  ]) {
    expect((await withPreRunHookDiagnosis(hook, command, undefined)).precheckContext)
      .toEqual({ code: 'HTTP 404' });
  }
});
