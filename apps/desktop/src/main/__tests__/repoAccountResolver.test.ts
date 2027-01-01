import { describe, expect, it, vi } from 'vitest';

import {
  createRepoAccountResolver,
  type RepoAccountDeps,
} from '../git-context/repoAccountResolver';

const PR = { owner: 'acme', repo: 'widgets', prNumber: 1 };
const active = async () => ({ ok: true as const, token: 'active-token' });

function deps(over: Partial<RepoAccountDeps> = {}): RepoAccountDeps {
  return {
    readToken: active,
    listLogins: async () => ({ logins: ['me', 'work'], complete: true }),
    readTokenForLogin: async (login) => (login === 'me' ? 'active-token' : 'work-token'),
    repoAccess: async (token) => token === 'work-token',
    ...over,
  };
}

describe('repoAccountResolver', () => {
  it('换到能看到它的账号后按仓库记住,下一次读取不再问活跃账号', async () => {
    const readToken = vi.fn(active);
    const repoAccess = vi.fn(async (token: string) => token === 'work-token');
    const resolver = createRepoAccountResolver(deps({ readToken, repoAccess }));

    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    expect(repoAccess).toHaveBeenCalledTimes(1);

    readToken.mockClear();
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'work-token' });
    expect(readToken).not.toHaveBeenCalled();
    expect(await resolver.tokenFor({ ...PR, prNumber: 2 })).toEqual({
      ok: true,
      token: 'work-token',
    });
    expect(repoAccess).toHaveBeenCalledTimes(1);
  });

  it('列表里的账号都读不到时,仍会探测能读仓库的回退凭证', async () => {
    const repoAccess = vi.fn(async (token: string) => token === 'app-token');
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: true, token: 'app-token', source: 'github-app' }),
        repoAccess,
      }),
    );

    expect(await resolver.recover(PR, 'stale-gh-token')).toEqual({ ok: true, token: 'app-token' });
    expect(repoAccess).toHaveBeenCalledWith('app-token', PR, 'candidate', expect.any(AbortSignal));
  });

  it('活跃的 gh 凭证不在过期的账号枚举里时先探测再记未命中', async () => {
    const repoAccess = vi.fn(async (token: string) => token === 'b-token');
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: true, token: 'b-token', source: 'gh-cli' }),
        listLogins: async () => ({ logins: ['a', 'c'], complete: true, activeLogin: 'a' }),
        readTokenForLogin: async (login: string) => (login === 'a' ? 'a-token' : 'c-token'),
        repoAccess,
      }),
    );

    expect(await resolver.recover(PR, 'c-token')).toEqual({ ok: true, token: 'b-token' });
    expect(repoAccess).toHaveBeenCalledWith('b-token', PR, 'candidate', expect.any(AbortSignal));
  });

  it('回退凭证被拒时不认领 gh 活跃账号,该账号仍会被探测', async () => {
    const readTokenForLogin = vi.fn(async (login: string) =>
      (login === 'me' ? 'me-token' : 'work-token'));
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: true, token: 'pat-token', source: 'plugin-pat' }),
        listLogins: async () => ({ logins: ['me', 'work'], complete: true, activeLogin: 'me' }),
        readTokenForLogin,
        repoAccess: async (token) => token === 'me-token',
      }),
    );

    expect(await resolver.recover(PR, 'pat-token')).toEqual({ ok: true, token: 'me-token' });
    expect(readTokenForLogin).toHaveBeenCalledWith('me');
  });

  it('活跃账号重新能读时,按刚失败的 token 重新探测它', async () => {
    let readable = 'b-token';
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['me', 'work'], complete: true }),
        readTokenForLogin: async (login) => (login === 'me' ? 'active-token' : 'b-token'),
        repoAccess: async (token) => token === readable,
      }),
    );

    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'b-token' });
    readable = 'active-token';
    expect(await resolver.recover(PR, 'b-token')).toEqual({ ok: true, token: 'active-token' });
  });

  it('列表不完整时仍探测读得到的账号', async () => {
    const listLogins = vi.fn(async () => ({ logins: ['work'], complete: false }));
    const resolver = createRepoAccountResolver(deps({ listLogins }));

    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
  });

  it('列表不完整且都不行时不写失败记忆', async () => {
    const listLogins = vi.fn(async () => ({ logins: ['work'], complete: false }));
    const repoAccess = vi.fn(async () => false);
    const resolver = createRepoAccountResolver(deps({ listLogins, repoAccess }));

    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    expect(listLogins).toHaveBeenCalledTimes(2);
  });

  it('复核没查成时不留任何缓存结论', async () => {
    const listLogins = vi.fn(async () => ({ logins: ['work'], complete: true }));
    const repoAccess = vi.fn(async (): Promise<boolean | 'unknown'> => 'unknown');
    const resolver = createRepoAccountResolver(deps({ listLogins, repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    expect(listLogins).not.toHaveBeenCalled();
    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    expect(repoAccess).toHaveBeenCalledTimes(2);
  });

  it('账号在列表里但 token 读不到时不写失败记忆', async () => {
    const listLogins = vi.fn(async () => ({ logins: ['work'], complete: true }));
    const readTokenForLogin = vi.fn(async () => null);
    const resolver = createRepoAccountResolver(deps({ listLogins, readTokenForLogin }));

    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    expect(readTokenForLogin).toHaveBeenCalledTimes(2);
  });

  it('PR 编号写错时先复核刚被拒的凭证,不因此换账号', async () => {
    const repoAccess = vi.fn(async (token: string) => token === 'active-token');
    const resolver = createRepoAccountResolver(deps({ repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toBeNull();
    expect(repoAccess).toHaveBeenCalledTimes(1);
    expect(repoAccess).toHaveBeenCalledWith('active-token', PR, 'precheck', expect.any(AbortSignal));
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'active-token' });
  });

  it('记住的账号被 404 后 recover 重新探测,不会把同一个 token 原样返回', async () => {
    let readable = 'work-token';
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['me', 'work', 'personal'], complete: true }),
        readTokenForLogin: async (login) =>
          ({ me: 'active-token', work: 'work-token', personal: 'personal-token' })[login] ?? null,
        repoAccess: async (token) => token === readable,
      }),
    );

    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    readable = 'personal-token';
    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'personal-token' });
  });

  it('账号列表没探测成时不写失败记忆', async () => {
    let listed: { logins: string[]; complete: boolean } | null = null;
    const resolver = createRepoAccountResolver(deps({ listLogins: async () => listed }));

    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    listed = { logins: ['me', 'work'], complete: true };
    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
  });

  it('记住的账号登出后回到活跃账号', async () => {
    let signedIn = true;
    const resolver = createRepoAccountResolver(
      deps({
        readTokenForLogin: async (login) =>
          login === 'me' ? 'active-token' : signedIn ? 'work-token' : null,
      }),
    );

    await resolver.recover(PR);
    signedIn = false;
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'active-token' });
  });

  it('确认没有账号能读时记住这次结论,不反复探测', async () => {
    const listLogins = vi.fn(async () => ({ logins: ['me', 'work'], complete: true }));
    const repoAccess = vi.fn(async () => false);
    const resolver = createRepoAccountResolver(deps({ listLogins, repoAccess }));

    expect(await resolver.recover(PR)).toBeNull();
    expect(await resolver.recover({ ...PR, prNumber: 2 })).toBeNull();
    expect(listLogins).toHaveBeenCalledTimes(1);
    expect(repoAccess).toHaveBeenCalledTimes(1);
  });

  it('确认没有账号能读后,同样的 404 不再发预检请求', async () => {
    const listLogins = vi.fn(async () => ({ logins: ['me', 'work'], complete: true }));
    const repoAccess = vi.fn(async () => false);
    const resolver = createRepoAccountResolver(deps({ listLogins, repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toBeNull();
    repoAccess.mockClear();
    expect(await resolver.recover(PR, 'active-token')).toBeNull();
    expect(repoAccess).not.toHaveBeenCalled();
    expect(listLogins).toHaveBeenCalledTimes(1);
  });

  it('预检没查成时不把 404 当成「没有账号能读」', async () => {
    const repoAccess = vi.fn(async (): Promise<boolean | 'unknown'> => 'unknown');
    const resolver = createRepoAccountResolver(deps({ repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    expect(repoAccess).toHaveBeenCalledTimes(2);
  });

  it('按仓库暴露未过期的已选凭证', async () => {
    const resolver = createRepoAccountResolver(deps());

    expect(resolver.peekToken(PR)).toBeUndefined();
    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    expect(resolver.peekToken(PR)).toBe('work-token');
    resolver.reset();
    expect(resolver.peekToken(PR)).toBeUndefined();
  });

  it('账号列表没查成时仍探测已知的活跃回退凭证', async () => {
    const listLogins = vi.fn(async () => null);
    const repoAccess = vi.fn(async (token: string) => token === 'app-token');
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: true, token: 'app-token', source: 'github-app' }),
        listLogins,
        repoAccess,
      }),
    );

    expect(await resolver.recover(PR, 'stale-gh-token')).toEqual({ ok: true, token: 'app-token' });
    expect(repoAccess).toHaveBeenCalledWith('app-token', PR, 'candidate', expect.any(AbortSignal));
  });

  it('账号列表没查成时不写失败记忆', async () => {
    let reachable = false;
    const listLogins = vi.fn(async () =>
      reachable ? { logins: ['me', 'work'], complete: true } : null,
    );
    const resolver = createRepoAccountResolver(deps({ listLogins }));

    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    reachable = true;
    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    expect(listLogins).toHaveBeenCalledTimes(2);
  });

  it('记住的账号被拒后重新探测其它账号', async () => {
    const access = new Map([
      ['work-token', true],
      ['other-token', false],
    ]);
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['me', 'work', 'other'], complete: true }),
        readTokenForLogin: async (login) =>
          login === 'me' ? 'active-token' : login === 'work' ? 'work-token' : 'other-token',
        repoAccess: async (token) => access.get(token) ?? false,
      }),
    );

    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    access.set('work-token', false);
    access.set('other-token', true);
    expect(await resolver.recover(PR, 'work-token')).toEqual({ ok: true, token: 'other-token' });
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'other-token' });
  });

  it('没查成不写失败记忆,下一次刷新重新探测', async () => {
    let reachable = false;
    const listLogins = vi.fn(async () => ({ logins: ['me', 'work'], complete: true }));
    const resolver = createRepoAccountResolver(
      deps({ listLogins, repoAccess: async () => (reachable ? true : 'unknown') }),
    );

    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    reachable = true;
    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    expect(listLogins).toHaveBeenCalledTimes(2);
  });

  it('登录态变化后丢弃在途探测结果', async () => {
    const gate: { release: ((value: boolean | 'unknown') => void) | null } = { release: null };
    const readToken = vi.fn(active);
    const resolver = createRepoAccountResolver(
      deps({
        readToken,
        repoAccess: () =>
          new Promise<boolean | 'unknown'>((resolve) => {
            gate.release = resolve;
          }),
      }),
    );

    const recovering = resolver.recover(PR);
    await vi.waitFor(() => expect(gate.release).toBeTypeOf('function'));
    resolver.reset();
    gate.release?.(true);
    expect(await recovering).toEqual({ ok: false, reason: 'unknown' });

    readToken.mockClear();
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'active-token' });
    expect(readToken).toHaveBeenCalledTimes(1);
  });

  it('重置后不再把在途的回退凭证探测结果交出去', async () => {
    const gate: { release: ((value: boolean | 'unknown') => void) | null } = { release: null };
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: true as const, token: 'app-token', source: 'github-app' as const }),
        listLogins: async () => ({ logins: [], complete: true }),
        repoAccess: (token) =>
          token === 'stale-gh-token'
            ? Promise.resolve(false)
            : new Promise<boolean | 'unknown'>((resolve) => {
                gate.release = resolve;
              }),
      }),
    );

    const recovering = resolver.recover(PR, 'stale-gh-token');
    await vi.waitFor(() => expect(gate.release).toBeTypeOf('function'));
    resolver.reset();
    gate.release?.(true);
    expect(await recovering).toEqual({ ok: false, reason: 'unknown' });
  });

  it('记住的账号 token 读到一半遇到 reset 时不把它交出去', async () => {
    let release!: (token: string | null) => void;
    const gated = new Promise<string | null>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const resolver = createRepoAccountResolver(
      deps({
        readToken: active,
        readTokenForLogin: async (login: string) => {
          if (login !== 'work') return login === 'me' ? 'active-token' : null;
          reads += 1;
          return reads === 1 ? 'work-token' : gated;
        },
      }),
    );
    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });

    const remembered = resolver.tokenFor(PR);
    resolver.reset();
    release('work-token');
    expect(await remembered).toEqual({ ok: true, token: 'active-token' });
  });

  it('同仓库的选择被另一次 recover 换掉后不返回旧账号', async () => {
    let release!: (token: string | null) => void;
    const gated = new Promise<string | null>((resolve) => {
      release = resolve;
    });
    let workReads = 0;
    const readTokenForLogin = vi.fn(async (login: string) => {
      if (login === 'other') return 'other-token';
      workReads += 1;
      if (workReads === 1) return 'work-token';
      if (workReads === 2) return gated;
      return null;
    });
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['work', 'other'], complete: true }),
        readTokenForLogin,
        repoAccess: async (token: string) => token === 'work-token' || token === 'other-token',
      }),
    );

    expect(await resolver.recover(PR, 'stale-token')).toEqual({ ok: true, token: 'work-token' });

    const remembered = resolver.tokenFor(PR);
    await vi.waitFor(() => expect(workReads).toBe(2));
    expect(await resolver.recover({ ...PR, prNumber: 2 }, 'stale-token')).toEqual({
      ok: true,
      token: 'other-token',
    });

    release('work-token');
    expect(await remembered).toEqual({ ok: true, token: 'active-token' });
  });

  it('活跃凭证读到一半遇到 reset 时重读', async () => {
    let release!: (value: { ok: true; token: string }) => void;
    const gated = new Promise<{ ok: true; token: string }>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const readToken = vi.fn(async () => {
      reads += 1;
      return reads === 1 ? gated : { ok: true as const, token: 'fresh-token' };
    });
    const resolver = createRepoAccountResolver(deps({ readToken }));

    const serving = resolver.tokenFor(PR);
    await vi.waitFor(() => expect(reads).toBe(1));
    resolver.reset();
    release({ ok: true, token: 'stale-token' });
    expect(await serving).toEqual({ ok: true, token: 'fresh-token' });
    expect(reads).toBe(2);
  });

  it('活跃凭证没读成时不写失败记忆', async () => {
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: false as const, reason: 'gh-timeout' as const }),
        listLogins: async () => ({ logins: [], complete: true }),
        repoAccess: async () => false,
      }),
    );
    expect(await resolver.recover(PR, 'stale-token')).toEqual({ ok: false, reason: 'unknown' });
  });

  it('活跃账号的凭证刚被拒时,按实际 token 比对跳过它', async () => {
    const readTokenForLogin = vi.fn(async (login: string) =>
      login === 'me' ? 'active-token' : 'work-token');
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['me', 'work'], complete: true, activeLogin: 'me' }),
        readTokenForLogin,
      }),
    );

    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: true, token: 'work-token' });
    expect(readTokenForLogin.mock.calls).toEqual([['me'], ['work']]);
  });

  it('外部切换活跃账号后不按 activeLogin 跳过可读的账号', async () => {
    const readTokenForLogin = vi.fn(async (login: string) =>
      login === 'b' ? 'b-token' : 'failed-token');
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: true as const, token: 'failed-token', source: 'gh-cli' as const }),
        listLogins: async () => ({ logins: ['a', 'b'], complete: true, activeLogin: 'b' }),
        readTokenForLogin,
        repoAccess: async (token) => token === 'b-token',
      }),
    );

    expect(await resolver.recover(PR, 'failed-token')).toEqual({ ok: true, token: 'b-token' });
    expect(readTokenForLogin.mock.calls).toEqual([['a'], ['b']]);
  });

  it('在途的旧 404 不删掉同仓库更新的账号选择', async () => {
    let releaseStale!: (values: boolean) => void;
    const staleGate = new Promise<boolean>((resolve) => {
      releaseStale = resolve;
    });
    let workReadable = true;
    const readTokenForLogin = vi.fn(async (login: string) => {
      if (login === 'me') return 'active-token';
      if (login === 'other') return 'other-token';
      return workReadable ? 'work-token' : null;
    });
    const repoAccess = vi.fn(async (token: string) => {
      if (token === 'stale-token') return staleGate;
      if (token === 'work-token') return workReadable;
      return token === 'other-token';
    });
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['me', 'work', 'other'], complete: true }),
        readTokenForLogin,
        repoAccess,
      }),
    );

    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });

    const staleRecovery = resolver.recover({ ...PR, prNumber: 2 }, 'stale-token');
    await vi.waitFor(() => expect(repoAccess).toHaveBeenCalledWith('stale-token', expect.anything(), 'precheck', expect.any(AbortSignal)));

    workReadable = false;
    expect(await resolver.recover({ ...PR, prNumber: 3 }, 'work-token'))
      .toEqual({ ok: true, token: 'other-token' });
    const probesBefore = repoAccess.mock.calls.length;

    releaseStale(false);

    expect(await staleRecovery).toEqual({ ok: true, token: 'other-token' });
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'other-token' });
    expect(repoAccess.mock.calls.length).toBe(probesBefore);
  });

  it('迟到的旧 404 不会删掉其他 token 已验证的仓库选择', async () => {
    let workReadable = true;
    const repoAccess = vi.fn(async (token: string) => {
      if (token === 'stale-token') return false;
      return token === 'work-token' ? workReadable : false;
    });
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['me', 'work'], complete: true }),
        readTokenForLogin: async login => login === 'me' ? 'active-token' : 'work-token',
        repoAccess,
      }),
    );

    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    workReadable = false;
    const probes = repoAccess.mock.calls.length;

    expect(await resolver.recover({ ...PR, prNumber: 2 }, 'stale-token')).toEqual({ ok: true, token: 'work-token' });
    expect(repoAccess.mock.calls.length).toBe(probes + 1);
    expect(repoAccess).toHaveBeenLastCalledWith('stale-token', expect.anything(), 'precheck', expect.any(AbortSignal));
  });

  it('最后一个等待者取消时把取消信号传给正在运行的仓库探测并允许重试', async () => {
    let probeSignal: AbortSignal | undefined;
    let starts = 0;
    const repoAccess = vi.fn((_token: string, _pr: unknown, _phase: unknown, signal?: AbortSignal) => {
      starts += 1;
      if (starts === 1) {
        probeSignal = signal;
        return new Promise<boolean>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return Promise.resolve(true);
    });
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['work'], complete: true }),
        repoAccess,
      }),
    );
    const controller = new AbortController();
    const recovering = resolver.recover(PR, 'stale-token', controller.signal);
    await vi.waitFor(() => expect(starts).toBe(1));
    controller.abort();
    await expect(recovering).rejects.toThrow();
    expect(probeSignal?.aborted).toBe(true);
    expect(await resolver.recover(PR)).toEqual({ ok: true, token: 'work-token' });
    expect(starts).toBe(2);
  });

  it('重置账号解析器时中止仍在进行的仓库探测', async () => {
    const started = Promise.withResolvers<void>();
    let probeSignal: AbortSignal | undefined;
    const repoAccess = vi.fn((_token: string, _pr: unknown, _phase: unknown, signal?: AbortSignal) => {
      probeSignal = signal;
      started.resolve();
      return new Promise<boolean>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const resolver = createRepoAccountResolver(
      deps({ listLogins: async () => ({ logins: ['work'], complete: true }), repoAccess }),
    );
    const recovering = resolver.recover(PR, 'stale-token');
    await started.promise;
    resolver.reset();
    expect(probeSignal?.aborted).toBe(true);
    await expect(recovering).resolves.toEqual({ ok: false, reason: 'unknown' });
  });
});
