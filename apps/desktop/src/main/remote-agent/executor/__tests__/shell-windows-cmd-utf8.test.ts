import './foregroundScopeFixture.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveExecutorShell, runOnce, ShellSession } from '../shell';

const describeWin = process.platform === 'win32' ? describe : describe.skip;

function readHostCodePage(): string {
  const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'chcp'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 2],
    windowsHide: true,
  });
  return /\b(\d+)\b/.exec(r.stdout ?? '')?.[1] ?? '';
}

describeWin('Windows cmd fallback UTF-8 script execution', () => {
  const tempDirs: string[] = [];
  let savedGitBashEnv: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedGitBashEnv === undefined) delete process.env.CLAUDE_CODE_GIT_BASH_PATH;
    else process.env.CLAUDE_CODE_GIT_BASH_PATH = savedGitBashEnv;
    for (const dir of tempDirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function forceCmdFallback(): void {
    savedGitBashEnv = process.env.CLAUDE_CODE_GIT_BASH_PATH;
    delete process.env.CLAUDE_CODE_GIT_BASH_PATH;
    const realExistsSync = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      if (typeof p === 'string' && /[/\\]bash\.exe$/i.test(p)) return false;
      return realExistsSync(p);
    });
    expect(resolveExecutorShell().dialect).toBe('cmd');
  }

  async function makeBaseDir(): Promise<string> {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-cmd-utf8-'));
    tempDirs.push(base);
    return base;
  }

  it('switches child cmd code page to 65001 for Chinese cwd without changing host code page', async () => {
    forceCmdFallback();
    const hostCpBefore = readHostCodePage();
    const base = await makeBaseDir();
    const zhCwd = path.join(base, '中文项目目录');
    await fsp.mkdir(zhCwd, { recursive: true });

    const result = await runOnce('chcp\r\necho CMD_UTF8_OK', { cwd: zhCwd, timeoutMs: 10_000 });
    expect(result.exitCode).toBe(0);
    const out = result.output.toString('utf8');
    expect(out).toMatch(/\b65001\b/);
    expect(out).toContain('CMD_UTF8_OK');
    expect(readHostCodePage()).toBe(hostCpBefore);
  });

  it('runs a multi-line Chinese script and reads Chinese filenames via ShellSession.run', async () => {
    forceCmdFallback();
    const base = await makeBaseDir();
    const zhCwd = path.join(base, '工作区中文');
    const tempDir = path.join(base, 'tmp');
    await fsp.mkdir(zhCwd, { recursive: true });
    await fsp.writeFile(path.join(zhCwd, '说明.txt'), '第二行内容', 'utf8');

    const session = new ShellSession({
      workingDir: zhCwd,
      tempDir,
      isAllowedCwd: () => true,
    });
    try {
      const script = [
        'set "GREETING=第一行你好"',
        'echo %GREETING%',
        'type "说明.txt"',
      ].join('\r\n');
      const result = await session.run(script, zhCwd, 10_000);
      expect(result.isError).toBe(false);
      expect(result.text).toContain('第一行你好');
      expect(result.text).toContain('第二行内容');
    } finally {
      await session.close();
    }
  });

  it('preserves percent signs, double quotes, and non-zero exit codes', async () => {
    forceCmdFallback();
    const base = await makeBaseDir();
    const zhCwd = path.join(base, '引号测试目录');
    await fsp.mkdir(zhCwd, { recursive: true });

    const quoted = await runOnce('set "VAL=进度 100%%"\r\necho "%VAL%"', { cwd: zhCwd, timeoutMs: 10_000 });
    expect(quoted.exitCode).toBe(0);
    expect(quoted.output.toString('utf8').trim()).toBe('"进度 100%"');

    const nonZero = await runOnce('echo FAIL_BODY\r\nexit /b 42', { cwd: zhCwd, timeoutMs: 10_000 });
    expect(nonZero.exitCode).toBe(42);
    expect(nonZero.output.toString('utf8')).toContain('FAIL_BODY');

    const badCwd = await runOnce('echo NEVER', { cwd: path.join(base, '不存在目录'), timeoutMs: 10_000 });
    expect(badCwd.exitCode).toBe(1);
    expect(badCwd.output.toString('utf8')).not.toContain('NEVER');
  });

  it('does not fail or pollute output when chcp is missing or shadowed by a failing chcp.cmd', async () => {
    forceCmdFallback();
    const base = await makeBaseDir();
    const asciiDir = path.join(base, 'ascii-work');
    const fakeBin = path.join(base, 'fake-bin');
    await fsp.mkdir(asciiDir, { recursive: true });
    await fsp.mkdir(fakeBin, { recursive: true });
    await fsp.writeFile(path.join(fakeBin, 'chcp.cmd'), '@exit /b 9\r\n', 'utf8');

    const strippedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: fakeBin,
      Path: fakeBin,
      PATHEXT: '.CMD;.EXE;.BAT',
    };
    const res = await runOnce('echo ERR=%ERRORLEVEL%', {
      cwd: asciiDir,
      env: strippedEnv,
      timeoutMs: 10_000,
    });
    expect(res.exitCode).toBe(0);
    expect(res.output.toString('utf8').trim()).toBe('ERR=0');
  });

  it('switches code page to 65001 in ShellSession.startBackground for Chinese cwd and output', async () => {
    forceCmdFallback();
    const hostCpBefore = readHostCodePage();
    const base = await makeBaseDir();
    const zhCwd = path.join(base, '中文后台目录');
    const tempDir = path.join(base, 'tmp');
    await fsp.mkdir(zhCwd, { recursive: true });
    await fsp.writeFile(path.join(zhCwd, '数据.txt'), '后台文件正文', 'utf8');

    const writtenScripts: string[] = [];
    const realWriteFile = fsp.writeFile.bind(fsp);
    vi.spyOn(fsp, 'writeFile').mockImplementation(((file: Parameters<typeof fsp.writeFile>[0], data: Parameters<typeof fsp.writeFile>[1], options?: Parameters<typeof fsp.writeFile>[2]) => {
      if (typeof file === 'string' && file.endsWith('script.cmd') && typeof data === 'string') {
        writtenScripts.push(data);
      }
      return realWriteFile(file, data, options);
    }) as typeof fsp.writeFile);

    const session = new ShellSession({
      workingDir: zhCwd,
      tempDir,
      isAllowedCwd: () => true,
    });
    try {
      const started = await session.startBackground('chcp\r\ntype "数据.txt"', zhCwd);
      expect(started.isError).toBe(false);
      expect(writtenScripts).toHaveLength(1);
      expect(writtenScripts[0]).toContain('chcp.com 65001 >nul 2>&1 || ver >nul');
      const id = /bash_[0-9a-f]{8}/.exec(started.text)?.[0];
      expect(id).toBeDefined();
      let combined = '';
      await vi.waitFor(async () => {
        const res = await session.readBackground(id!);
        combined += res.text;
        expect(res.text).toContain('<status>completed</status>');
      }, { timeout: 10_000 });
      expect(combined).toContain('<exit_code>0</exit_code>');
      expect(combined).toMatch(/\b65001\b/);
      expect(combined).toContain('后台文件正文');
      expect(readHostCodePage()).toBe(hostCpBefore);
    } finally {
      await session.close();
    }
  });

  it('captures Chinese stdout, stderr, and non-zero exit code in ShellSession.startBackground without altering host code page', async () => {
    forceCmdFallback();
    const hostCpBefore = readHostCodePage();
    const base = await makeBaseDir();
    const zhCwd = path.join(base, '中文后台错误目录');
    const tempDir = path.join(base, 'tmp');
    await fsp.mkdir(zhCwd, { recursive: true });

    const session = new ShellSession({
      workingDir: zhCwd,
      tempDir,
      isAllowedCwd: () => true,
    });
    try {
      const started = await session.startBackground('echo 后台标准输出\r\necho 后台错误输出>&2\r\nexit /b 37', zhCwd);
      expect(started.isError).toBe(false);
      const id = /bash_[0-9a-f]{8}/.exec(started.text)?.[0];
      expect(id).toBeDefined();
      let combined = '';
      await vi.waitFor(async () => {
        const res = await session.readBackground(id!);
        combined += res.text;
        expect(res.text).toContain('<status>completed</status>');
      }, { timeout: 10_000 });
      expect(combined).toContain('<exit_code>37</exit_code>');
      expect(combined).toContain('后台标准输出');
      expect(combined).toContain('后台错误输出');
      expect(readHostCodePage()).toBe(hostCpBefore);
    } finally {
      await session.close();
    }
  });

  it('closes the session and removes output files while cmd background commands are still running', async () => {
    forceCmdFallback();
    const base = await makeBaseDir();
    const tempDir = path.join(base, 'tmp');
    const session = new ShellSession({ workingDir: base, tempDir, isAllowedCwd: () => true });
    try {
      for (const marker of ['FIRST', 'SECOND']) {
        const started = await session.startBackground(`echo ${marker}\r\nping -n 30 127.0.0.1 >nul`, base);
        const id = /bash_[0-9a-f]{8}/.exec(started.text)![0];
        await vi.waitFor(async () => {
          expect(await fsp.readFile(path.join(tempDir, `${id}.output`), 'utf8')).toContain(marker);
        }, { timeout: 10_000 });
      }
    } finally {
      await expect(session.close()).resolves.toBeUndefined();
    }
    expect((await fsp.readdir(tempDir)).filter((name) => name.endsWith('.output'))).toEqual([]);
  });

  it('releases the output file before cmd opens it', async () => {
    forceCmdFallback();
    const base = await makeBaseDir();
    const realCloseSync = fs.closeSync.bind(fs);
    vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      realCloseSync(fd);
    });
    const session = new ShellSession({ workingDir: base, tempDir: path.join(base, 'tmp'), isAllowedCwd: () => true });
    try {
      const started = await session.startBackground('echo OUTPUT_OK', base);
      const id = /bash_[0-9a-f]{8}/.exec(started.text)![0];
      let combined = '';
      await vi.waitFor(async () => {
        const res = await session.readBackground(id);
        combined += res.text;
        expect(res.text).toContain('<status>completed</status>');
      }, { timeout: 10_000 });
      expect(combined).toContain('<exit_code>0</exit_code>');
      expect(combined).toContain('OUTPUT_OK');
    } finally {
      await session.close();
    }
  });
});
