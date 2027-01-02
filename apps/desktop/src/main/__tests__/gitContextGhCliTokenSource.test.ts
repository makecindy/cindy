import { createGlabCliTokenSource } from '../git-context/glabCliTokenSource';

import { describe, it, expect, vi } from 'vitest';

const ghLogWarn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({ createLogger: () => ({ debug: () => {}, info: () => {}, warn: ghLogWarn, error: () => {} }) }));

import { createGhCliTokenSource } from '../git-context/ghCliTokenSource';

type ExecCb = (err: Error | null, stdout: string, stderr: string) => void;

function execMock(impl: (file: string, cb: ExecCb) => void) {
  return vi.fn((file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
    impl(file, cb),
  );
}

describe('createGhCliTokenSource', () => {
  it('优先用存在的绝对路径候选,读到 token 并 trim', async () => {
    const execFileFn = execMock((_file, cb) => cb(null, 'gho_abc123\n', ''));
    const src = createGhCliTokenSource({
      execFileFn,
      existsFn: (p) => p === '/opt/homebrew/bin/gh',
      platform: 'darwin',
    });
    expect(await src.readToken()).toBe('gho_abc123');
    expect(execFileFn.mock.calls[0][0]).toBe('/opt/homebrew/bin/gh');
    expect(execFileFn.mock.calls[0][1]).toEqual(['auth', 'token', '--hostname', 'github.com']);
  });

  it('候选都不存在时退回裸 gh(win32 用 gh.exe)', async () => {
    const execFileFn = execMock((_file, cb) => cb(null, 't', ''));
    const src = createGhCliTokenSource({
      execFileFn,
      existsFn: () => false,
      platform: 'win32',
    });
    await src.readToken();
    expect(execFileFn.mock.calls[0][0]).toBe('gh.exe');
  });

  it('未安装 / 未登录(err)与空输出都返回 null', async () => {
    const errSrc = createGhCliTokenSource({
      execFileFn: execMock((_f, cb) => cb(new Error('ENOENT'), '', '')),
      existsFn: () => false,
    });
    expect(await errSrc.readToken()).toBeNull();

    const emptySrc = createGhCliTokenSource({
      execFileFn: execMock((_f, cb) => cb(null, '\n', '')),
      existsFn: () => false,
    });
    expect(await emptySrc.readToken()).toBeNull();
  });

  it('正/负结果都缓存,TTL 过期后重新探测', async () => {
    let now = 0;
    let result: string | null = null;
    const execFileFn = execMock((_f, cb) =>
      result ? cb(null, result, '') : cb(new Error('not logged in'), '', ''),
    );
    const src = createGhCliTokenSource({
      execFileFn,
      existsFn: () => false,
      cacheTtlMs: 100,
      negativeCacheTtlMs: 100,
      now: () => now,
    });
    expect(await src.readToken()).toBeNull();
    expect(await src.readToken()).toBeNull();
    expect(execFileFn).toHaveBeenCalledTimes(1);
    now = 200;
    result = 'gho_new';
    expect(await src.readToken()).toBe('gho_new');
    expect(execFileFn).toHaveBeenCalledTimes(2);
  });

  it('负缓存比正缓存短:gh auth login 后无需等满正缓存 TTL', async () => {
    let now = 0;
    let result: string | null = null;
    const execFileFn = execMock((_f, cb) =>
      result ? cb(null, result, '') : cb(new Error('not logged in'), '', ''),
    );
    const src = createGhCliTokenSource({
      execFileFn,
      existsFn: () => false,
      cacheTtlMs: 10_000,
      negativeCacheTtlMs: 100,
      now: () => now,
    });
    expect(await src.readToken()).toBeNull();
    now = 150;
    result = 'gho_fresh';
    expect(await src.readToken()).toBe('gho_fresh');
    now = 200;
    expect(await src.readToken()).toBe('gho_fresh');
    expect(execFileFn).toHaveBeenCalledTimes(2);
  });

  it('并发调用共享同一次 in-flight 探测', async () => {
    let resolveCb!: ExecCb;
    const execFileFn = execMock((_f, cb) => {
      resolveCb = cb;
    });
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });
    const p1 = src.readToken();
    const p2 = src.readToken();
    resolveCb(null, 'gho_x', '');
    expect(await Promise.all([p1, p2])).toEqual(['gho_x', 'gho_x']);
    expect(execFileFn).toHaveBeenCalledTimes(1);
  });

  it('没有 github.com 账号时返回完整的空列表', async () => {
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
        cb(null, JSON.stringify({ hosts: {} }), ''),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.listLogins()).toEqual({ logins: [], complete: true });
  });

  it('零退出但带 state=error 的账号时保留可用账号并标记列表不完整', async () => {
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
        cb(
          null,
          JSON.stringify({
            hosts: {
              'github.com': [
                { login: 'me', state: 'success', active: true },
                { login: 'work', state: 'error' },
              ],
            },
          }),
          '',
        ),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.listLogins()).toEqual({ logins: ['me'], complete: false, activeLogin: 'me' });
  });

  it('没查完的账号(state=timeout)也算列表不完整,不能当成没有账号能读', async () => {
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
        cb(
          null,
          JSON.stringify({
            hosts: {
              'github.com': [{ login: 'me', state: 'success', active: true }, { login: 'work', state: 'timeout' }],
            },
          }),
          '',
        ),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.listLogins()).toEqual({ logins: ['me'], complete: false, activeLogin: 'me' });
  });

  it('采信企业托管用户的下划线登录名', async () => {
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
        cb(
          null,
          JSON.stringify({
            hosts: {
              'github.com': [
                { login: 'alice_acme', state: 'success', active: true },
                { login: 'bob', state: 'success' },
              ],
            },
          }),
          '',
        ),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.listLogins())
      .toEqual({ logins: ['alice_acme', 'bob'], complete: true, activeLogin: 'alice_acme' });
  });

  it('读不出登录名的成功账号会让列表不完整', async () => {
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
        cb(
          null,
          JSON.stringify({
            hosts: {
              'github.com': [
                { login: 'me', state: 'success', active: true },
                { login: 'not a login', state: 'success' },
              ],
            },
          }),
          '',
        ),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.listLogins()).toEqual({ logins: ['me'], complete: false, activeLogin: 'me' });
  });

  it('gh auth status 非零退出时返回 null,不当成空列表', async () => {
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
        cb(new Error('timeout'), '', ''),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.listLogins()).toBeNull();
  });

  it('gh 二进制不存在(ENOENT)时按读完的空账号列表收口', async () => {
    ghLogWarn.mockClear();
    const err = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) => cb(err, '', ''),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.listLogins()).toEqual({ logins: [], complete: true });
    expect(ghLogWarn).not.toHaveBeenCalled();
  });

  it('gh 二进制不存在(ENOENT)时读取候选账号 token 不记录失败告警', async () => {
    ghLogWarn.mockClear();
    const err = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) => cb(err, '', ''),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.readTokenForLogin('work')).toBeNull();
    expect(ghLogWarn).not.toHaveBeenCalled();
  });

  it('gh 二进制不存在(spawn 抛出 ENOENT)时读取候选账号 token 不记录失败告警', async () => {
    ghLogWarn.mockClear();
    const err = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    const execFileFn = vi.fn(() => { throw err; });
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });

    expect(await src.readTokenForLogin('work')).toBeNull();
    expect(ghLogWarn).not.toHaveBeenCalled();
  });

  it('候选账号凭证读取失败记录受控诊断并节流，不泄露原始错误', async () => {
    ghLogWarn.mockClear();
    let now = 0;
    const execFileFn = execMock((_f, cb) =>
      cb(Object.assign(new Error('secret-token-error'), { code: 'ETIMEDOUT' }), '', ''),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false, now: () => now });
    expect(await src.readTokenForLogin('work')).toBeNull();
    expect(ghLogWarn).toHaveBeenCalledTimes(1);
    expect(ghLogWarn.mock.calls[0][0]).toBe('gh auth token read failed');
    expect(ghLogWarn.mock.calls[0][1]).toEqual({ stage: 'exec', reason: 'gh-exec-failed' });
    expect(JSON.stringify(ghLogWarn.mock.calls[0])).not.toContain('secret-token-error');
    expect(await src.readTokenForLogin('work')).toBeNull();
    expect(ghLogWarn).toHaveBeenCalledTimes(1);
    now = 61_000;
    expect(await src.readTokenForLogin('work')).toBeNull();
    expect(ghLogWarn).toHaveBeenCalledTimes(2);
  });

  it('零退出但账号状态失败时记录受控诊断并节流，不泄露原始 JSON', async () => {
    ghLogWarn.mockClear();
    let now = 0;
    const execFileFn = vi.fn(
      (_file: string, _args: string[], _opts: { timeout: number }, cb: ExecCb) =>
        cb(
          null,
          JSON.stringify({
            hosts: {
              'github.com': [
                { login: 'me', state: 'success', active: true },
                { login: 'work', state: 'error' },
              ],
            },
          }),
          '',
        ),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false, now: () => now });

    expect(await src.listLogins()).toEqual({ logins: ['me'], complete: false, activeLogin: 'me' });
    expect(ghLogWarn).toHaveBeenCalledTimes(1);
    expect(ghLogWarn.mock.calls[0][0]).toBe('gh auth account list failed');
    expect(ghLogWarn.mock.calls[0][1]).toEqual({ stage: 'parse', reason: 'account-error' });
    expect(JSON.stringify(ghLogWarn.mock.calls[0])).not.toContain('work');
    expect(await src.listLogins()).toEqual({ logins: ['me'], complete: false, activeLogin: 'me' });
    expect(ghLogWarn).toHaveBeenCalledTimes(1);
    now = 61_000;
    expect(await src.listLogins()).toEqual({ logins: ['me'], complete: false, activeLogin: 'me' });
    expect(ghLogWarn).toHaveBeenCalledTimes(2);
  });

  it('账号列表读取失败记录受控诊断并节流，不泄露原始错误', async () => {
    ghLogWarn.mockClear();
    let now = 0;
    const execFileFn = execMock((_f, cb) =>
      cb(Object.assign(new Error('secret-list-error'), { killed: true, signal: 'SIGTERM' }), '', 'secret-stderr'),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false, now: () => now });
    expect(await src.listLogins()).toBeNull();
    expect(ghLogWarn).toHaveBeenCalledTimes(1);
    expect(ghLogWarn.mock.calls[0][0]).toBe('gh auth account list failed');
    expect(ghLogWarn.mock.calls[0][1]).toEqual({ stage: 'exec', reason: 'gh-timeout' });
    expect(JSON.stringify(ghLogWarn.mock.calls[0])).not.toContain('secret');
    expect(await src.listLogins()).toBeNull();
    expect(ghLogWarn).toHaveBeenCalledTimes(1);
    now = 61_000;
    expect(await src.listLogins()).toBeNull();
    expect(ghLogWarn).toHaveBeenCalledTimes(2);
  });

  it('账号列表读准后丢掉已登出账号的 token 缓存', async () => {
    let now = 0;
    let hosts = [
      { login: 'me', state: 'success', active: true },
      { login: 'work', state: 'success' },
    ];
    const execFileFn = vi.fn(
      (_file: string, args: string[], _opts: { timeout: number }, cb: ExecCb) => {
        if (args[1] === 'status') {
          cb(null, JSON.stringify({ hosts: { 'github.com': hosts } }), '');
          return;
        }
        cb(null, `token-${args.at(-1)}`, '');
      },
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false, now: () => now });
    const tokenProbes = () =>
      execFileFn.mock.calls.filter((call) => call[1].includes('--user') && call[1].includes('work')).length;

    expect(await src.listLogins()).toEqual({ logins: ['me', 'work'], complete: true, activeLogin: 'me' });
    now = 5 * 60_000;
    expect(await src.readTokenForLogin('work')).toBe('token-work');
    expect(tokenProbes()).toBe(1);

    hosts = [{ login: 'me', state: 'success', active: true }];
    now = 11 * 60_000;
    expect(await src.listLogins()).toEqual({ logins: ['me'], complete: true, activeLogin: 'me' });
    expect(await src.readTokenForLogin('work')).toBe('token-work');
    expect(tokenProbes()).toBe(2);
  });

  it('可用性探测只执行静默账号 API，不读取或污染 token cache', async () => {
    const execFileFn = vi.fn(
      (_file: string, args: string[], opts: { timeout: number }, cb: ExecCb) => {
        if (args[0] === 'api') {
          cb(opts.timeout < 2_000 ? new Error('deadline exceeded') : null, '', '');
        } else {
          expect(opts.timeout).toBe(3_000);
          cb(null, 'gho_after_probe', '');
        }
      },
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });
    const expectedGhExecutable = process.platform === 'win32' ? 'gh.exe' : 'gh';

    expect(await src.probeAvailability()).toBe(true);
    expect(execFileFn).toHaveBeenCalledWith(
      expectedGhExecutable,
      ['api', '--hostname', 'github.com', 'user', '--silent'],
      { timeout: 15_000, env: expect.any(Object), windowsHide: true },
      expect.any(Function),
    );
    expect(await src.readToken()).toBe('gho_after_probe');
    expect(execFileFn).toHaveBeenCalledTimes(2);
  });

  it('可用性探测失败只返回 false，不把 stderr/输出写进日志', async () => {
    const execFileFn = execMock((_file, cb) =>
      cb(new Error('not logged in'), 'secret-like-output', ''),
    );
    const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });
    expect(await src.probeAvailability()).toBe(false);
    expect(execFileFn).toHaveBeenCalledTimes(1);
  });

  it('keeps a recent confirmation on timeout but clears it on HTTP 401', async () => {
    const probe = execMock((_file, cb) => cb(null, '', ''));
    const source = createGhCliTokenSource({ execFileFn: probe, existsFn: () => false });
    for (const [error, stderr, expected] of [
      [null, '', true],
      [new Error('timeout'), '', true],
      [new Error('rejected'), 'gh: Bad credentials (HTTP 401)', false],
      [new Error('timeout'), '', false],
    ] as const) {
      probe.mockImplementationOnce((_bin, _args, _opts, cb: ExecCb) => cb(error, '', stderr));
      expect(await source.probeAvailability()).toBe(expected);
    }
  });

  describe('readTokenDetailed 保留失败原因', () => {
    function errWith(extra: Record<string, unknown>): Error {
      return Object.assign(new Error('gh failed'), extra);
    }

    it('ENOENT → gh-missing;spawn 抛错也归为 gh-missing', async () => {
      const enoent = createGhCliTokenSource({
        execFileFn: execMock((_f, cb) => cb(errWith({ code: 'ENOENT' }), '', '')),
        existsFn: () => false,
      });
      expect(await enoent.readTokenDetailed()).toEqual({ ok: false, reason: 'gh-missing' });

      const thrown = createGhCliTokenSource({
        execFileFn: vi.fn(() => {
          throw new Error('spawn EACCES');
        }),
        existsFn: () => false,
      });
      expect(await thrown.readTokenDetailed()).toEqual({ ok: false, reason: 'gh-missing' });
    });

    it('非零退出(exit 1)与空输出 → gh-not-logged-in', async () => {
      const exit1 = createGhCliTokenSource({
        execFileFn: execMock((_f, cb) => cb(errWith({ code: 1 }), '', 'not logged in')),
        existsFn: () => false,
      });
      expect(await exit1.readTokenDetailed()).toEqual({ ok: false, reason: 'gh-not-logged-in' });

      const empty = createGhCliTokenSource({
        execFileFn: execMock((_f, cb) => cb(null, '\n', '')),
        existsFn: () => false,
      });
      expect(await empty.readTokenDetailed()).toEqual({ ok: false, reason: 'gh-not-logged-in' });
    });

    it('子进程超时(killed + signal)→ gh-timeout', async () => {
      const src = createGhCliTokenSource({
        execFileFn: execMock((_f, cb) => cb(errWith({ killed: true, signal: 'SIGTERM' }), '', '')),
        existsFn: () => false,
      });
      expect(await src.readTokenDetailed()).toEqual({ ok: false, reason: 'gh-timeout' });
    });

    it('EACCES / ENOEXEC 等 spawn 字符串错误 → gh-exec-failed,不当成未登录', async () => {
      for (const code of ['EACCES', 'ENOEXEC'] as const) {
        const src = createGhCliTokenSource({
          execFileFn: execMock((_f, cb) => cb(errWith({ code }), '', '')),
          existsFn: () => false,
        });
        expect(await src.readTokenDetailed()).toEqual({ ok: false, reason: 'gh-exec-failed' });
      }
    });

    it('与 readToken 共享同一份缓存与 in-flight:两种读法交替调用只 spawn 一次', async () => {
      const execFileFn = execMock((_f, cb) => cb(errWith({ code: 1 }), '', ''));
      const src = createGhCliTokenSource({ execFileFn, existsFn: () => false });
      const [detailed, plain] = await Promise.all([src.readTokenDetailed(), src.readToken()]);
      expect(detailed).toEqual({ ok: false, reason: 'gh-not-logged-in' });
      expect(plain).toBeNull();
      expect(await src.readTokenDetailed()).toEqual({ ok: false, reason: 'gh-not-logged-in' });
      expect(execFileFn).toHaveBeenCalledTimes(1);
    });
  });
});

describe('GitLab CLI credentials', () => {
  it('uses each host config, isolates caches and retries negative results after invalidation', async () => {
    let signedIn = false;
    const exec = vi.fn((_file: string, args: string[], _options: unknown, cb: ExecCb) => {
      cb(null, args.at(-1) === 'one.example.com' || signedIn ? 'fake-token' : '', '');
    });
    const source = createGlabCliTokenSource({
      exec: exec as unknown as typeof import('node:child_process').execFile,
      binary: () => 'glab',
    });
    expect(await source.readTokenDetailed('one.example.com')).toEqual({
      ok: true,
      token: 'fake-token',
    });
    expect(await source.readTokenDetailed('two.example.com')).toEqual({
      ok: false,
      reason: 'glab-not-logged-in',
    });
    signedIn = true;
    expect((await source.readTokenDetailed('two.example.com')).ok).toBe(false);
    source.invalidateNegativeCache();
    expect((await source.readTokenDetailed('two.example.com')).ok).toBe(true);
    expect((await source.readTokenDetailed('one.example.com')).ok).toBe(true);
    expect(exec.mock.calls.map((call) => call[1])).toEqual([
      ['config', 'get', 'token', '--host', 'one.example.com'],
      ['config', 'get', 'token', '--host', 'two.example.com'],
      ['config', 'get', 'token', '--host', 'two.example.com'],
    ]);
    source.rejectToken('two.example.com');
    expect(await source.readTokenDetailed('two.example.com')).toEqual({
      ok: false,
      reason: 'glab-not-logged-in',
      authExpired: true,
    });
    source.invalidateNegativeCache();
    expect((await source.readTokenDetailed('two.example.com')).ok).toBe(true);
    expect((await source.readTokenDetailed('one.example.com')).ok).toBe(true);
    expect(exec).toHaveBeenCalledTimes(4);
  });
  it.each([
    ['ENOENT', 'glab-missing'],
    [1, 'glab-not-logged-in'],
    ['ETIMEDOUT', 'no-token'],
  ])('classifies %s without exposing command stderr', async (code, reason) => {
    const exec = vi.fn((_file: string, _args: string[], _options: unknown, cb: ExecCb) =>
      cb(Object.assign(new Error('fake-secret'), { code }), '', 'fake-secret'),
    );
    const source = createGlabCliTokenSource({
      exec: exec as unknown as typeof import('node:child_process').execFile,
    });
    expect(await source.readTokenDetailed('git.example.com')).toEqual({ ok: false, reason });
  });
});
