/**
 * pre-run-hook 执行器测试:exit code 协议(0 放行 / 2 跳过 / 其它 fail-closed)、
 * stdin JSON 上下文、超时拦截、输出捕获。
 * 全部用 `node -e` 保证 macOS / Windows 双平台可跑(shell:true 下 cmd.exe 只
 * 识别双引号,内嵌 JS 一律用单引号字符串)。
 *
 * @vitest-environment node
 */

import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

// 透传真实 spawn / execFile,只计数:用来断言某些路径根本没有启动真实命令。
// execFile 只有 findShellSyntaxError 在用,是「起了几个 sh」的观察口;
// override 供个别用例注入回调失败(ENOENT 等异步「没查成」形态)。
const spawnCalls = vi.hoisted(() => ({ count: 0 }));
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
  executePreRunHook,
  findShellSyntaxError,
  formatPreRunHookFailure,
  resolveHookNodeEnv,
  resolvePreRunHookTimeoutMs,
  type PreRunHookStdinPayload,
} from '../pre-run-hook';

const payload: PreRunHookStdinPayload = {
  event: 'schedule-pre-run',
  scheduleId: 's1',
  scheduleName: 'test schedule',
  runId: 'r1',
  firedAt: 1_700_000_000_000,
  workingDir: undefined,
};

describe('executePreRunHook', () => {
  it.each([0, 1, 2])('only successful exits can attest healthy checks (exit %s)', async (exitCode) => {
    const result = await executePreRunHook({
      command: `node -e "console.log('CINDY_PRECHECK_OK'); process.exit(${exitCode})"`,
      stdinPayload: payload,
    });
    expect(result.checkSucceeded).toBe(exitCode === 1 ? undefined : true);
  });
  // Unit: a remote viewer used to see only a generic warning. Use the real
  // process boundary and ensure the executing device overrides script input.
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
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.spawnError).toBeUndefined();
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

  it('命令不存在(shell 报错退出)fail-closed → decision block', async () => {
    const result = await executePreRunHook({
      command: 'definitely-not-a-real-command-xdmaker-test',
      stdinPayload: payload,
    });
    expect(result.decision).toBe('block');
    expect(result.status).toBe('failed');
    expect(result.exitCode).not.toBe(2);
  });

  // Bug: a PR follow-up's check script was deleted and every run reported only
  // "pre-run hook failed with exit code 1: node:internal/modules/cjs/loader:1520",
  // Node's crash location, instead of the missing file. Real Node process boundary.
  it('a crashed Node check reports the error line, not the crash location', async () => {
    const missing = path.join(os.tmpdir(), `cindy-missing-check-${process.pid}`, 'gate.mjs');
    const result = await executePreRunHook({ command: `node "${missing}"`, stdinPayload: payload });
    expect(result.decision).toBe('block');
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
        // 2026-10 真实事故:单引号没配平,sh 以 2 退出,被误记为"本轮跳过"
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
    const result = await executePreRunHook({
      command: 'node -e "process.exit(0)"',
      cwd: 'Z:/definitely/not/a/real/pre-run-hook-directory',
      stdinPayload: payload,
    });
    expect(result.status).toBe('failed');
    expect(result.decision).toBe('block');
    expect(result.spawnError || result.error).toBeTruthy();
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
    // 树杀 + 1s 强制 settle 兜底:远小于 60s 超时即返回
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 15_000);
});

describe.skipIf(process.platform === 'win32')('前置检查命令语法预检', () => {
  it('语法正确的命令(含引号路径、管道、heredoc)不报错,且不会被执行', async () => {
    await expect(findShellSyntaxError(`node '/a b/x.mjs' --flag`)).resolves.toBeUndefined();
    await expect(findShellSyntaxError('git fetch -q && python3 - scan <<EOF\nx\nEOF')).resolves.toBeUndefined();
    // -n 只解析:即使命令会失败也不报语法错误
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
    // nonce 保证语法预检真正起 sh(缓存命中会让预检瞬时返回,1ms 预算耗不掉,
    // 真实命令就会照常启动 —— 那是另一条路径,不是本用例要锁的行为)。
    const result = await executePreRunHook({
      command: `node -e "process.exit(0)" budget-${Date.now()}-${Math.random()}`,
      timeoutMs: 1,
      stdinPayload: payload,
    });
    expect(result.status).toBe('timed_out');
    expect(result.decision).toBe('block');
    expect(result.timedOut).toBe(true);
    expect(spawnCalls.count).toBe(0);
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

// 降噪:预检不再对同一命令反复起 sh(Main 空转噪音第 3 股)。
// cindy-node-script 字面脚本路径不经 shell,预检整个跳过;其余命令的有结论
// 结果(有/无语法错误)进 128 条 LRU,DB 里静态的 command 第二轮起直接命中。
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
      expect(shellCheckCalls.count).toBe(baseline); // 一个 sh 都没起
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
    expect(shellCheckCalls.count).toBe(baseline + 1); // 第一次:恰好 1 次 sh -n
    expect((await executePreRunHook({ command, stdinPayload: payload })).decision).toBe('run');
    expect(shellCheckCalls.count).toBe(baseline + 1); // 第二次:命中缓存,sh 为 0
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
    // Greptile P2(13793):「没查成」不只走同步 catch——err.code 为字符串的回调
    // 失败(ENOENT / 超时被杀 / 取消)也要停在无结论;若被误缓存成「无语法错误」,
    // 第二次会命中缓存、sh 为 0,这条用例即红。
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
      expect(shellCheckCalls.count).toBe(baseline + 2); // 两次都真实起 sh:没缓存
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
    expect(shellCheckCalls.count).toBe(baseline + 130); // first 已被挤出:重新起 sh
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
      // A stale, non-executable POSIX candidate must not hide the installed Node.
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
