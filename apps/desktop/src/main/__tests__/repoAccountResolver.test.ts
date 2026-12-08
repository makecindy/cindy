/**
 * repoAccountResolver 单测:活跃账号看不到某个私有仓库时,按仓库换本机另一个已登录账号,
 * 并记住选择。真实症状是私有仓库的 PR 被显示成「PR 不存在」。
 */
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
    // 活跃账号刚刚才 404,不必再探测它一次。
    expect(repoAccess).toHaveBeenCalledTimes(1);

    readToken.mockClear();
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'work-token' });
    expect(readToken).not.toHaveBeenCalled();
    // 同仓库的另一条 PR 共用这个选择。
    expect(await resolver.tokenFor({ ...PR, prNumber: 2 })).toEqual({
      ok: true,
      token: 'work-token',
    });
    expect(repoAccess).toHaveBeenCalledTimes(1);
  });

  it('列表里的账号都读不到时,仍会探测能读仓库的回退凭证', async () => {
    // 最小失败输入:gh 主凭证临时失败,`readToken` 回退成一份能读这个仓库的 GitHub App
    // token;gh 列表里的账号都读不到。循环只走 listed.logins,覆盖不到回退凭证,于是
    // recover 空手而归,仓库被记成 10 分钟读不到、404 被缓存成 not-found。
    const repoAccess = vi.fn(async (token: string) => token === 'app-token');
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: true, token: 'app-token', source: 'github-app' }),
        repoAccess,
      }),
    );

    expect(await resolver.recover(PR, 'stale-gh-token')).toEqual({ ok: true, token: 'app-token' });
    expect(repoAccess).toHaveBeenCalledWith('app-token', PR);
  });

  it('回退凭证被拒时不认领 gh 活跃账号,该账号仍会被探测', async () => {
    // 最小失败输入:gh CLI 主凭证临时失败,`readToken` 回退成插件 PAT(`source: 'plugin-pat'`),
    // 而这份 PAT 正是刚被拒的 token;gh 列表里 activeLogin='me' 的凭证才读得到这个私有仓库。
    // 把回退凭证当成 gh 活跃登录跳掉,recover 会空手而归并把仓库记成 10 分钟读不到。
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
    // 最小失败输入:B 先被记住;B 被撚权后,活跃账号 A 其实已经能读这个仓库了。
    // 若仍然无条件跳过活跃账号,recover 会空手而归并把仓库记成 10 分钟读不到。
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
    // 一个无关账号校验失败,不能让剩下能读的账号一起被跳过。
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
    // 没有 10 分钟 miss:两次都真的重新探测。
    expect(listLogins).toHaveBeenCalledTimes(2);
  });

  it('复核没查成时不留任何缓存结论', async () => {
    // 预检遇到限流/超时:repoAccess 返回 'unknown',既不能当「读不到」也不能当「读得到」。
    const listLogins = vi.fn(async () => ({ logins: ['work'], complete: true }));
    const repoAccess = vi.fn(async (): Promise<boolean | 'unknown'> => 'unknown');
    const resolver = createRepoAccountResolver(deps({ listLogins, repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    // 不换账号、不写 miss,也不去列账号。
    expect(listLogins).not.toHaveBeenCalled();
    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    expect(repoAccess).toHaveBeenCalledTimes(2);
  });

  it('账号在列表里但 token 读不到时不写失败记忆', async () => {
    // 钥匙串/子进程一时读不到某个账号的 token,不代表它读不到仓库。
    const listLogins = vi.fn(async () => ({ logins: ['work'], complete: true }));
    const readTokenForLogin = vi.fn(async () => null);
    const resolver = createRepoAccountResolver(deps({ listLogins, readTokenForLogin }));

    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    expect(await resolver.recover(PR)).toEqual({ ok: false, reason: 'unknown' });
    // 没有 10 分钟 miss:两次都真的重新读了一遍。
    expect(readTokenForLogin).toHaveBeenCalledTimes(2);
  });

  it('PR 编号写错时先复核刚被拒的凭证,不因此换账号', async () => {
    // 活跃账号能读仓库,只是这条 PR 不存在:PR 接口 404 不等于仓库没权限。
    const repoAccess = vi.fn(async (token: string) => token === 'active-token');
    const resolver = createRepoAccountResolver(deps({ repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toBeNull();
    expect(repoAccess).toHaveBeenCalledTimes(1);
    expect(repoAccess).toHaveBeenCalledWith('active-token', PR);
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'active-token' });
  });

  it('记住的账号被 404 后 recover 重新探测,不会把同一个 token 原样返回', async () => {
    // 最小失败输入:work 在 30 分钟 TTL 内失去仓库权限,而 personal 还能读。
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
    // 调用方拿到 work 的 token 后被 404,于是再次 recover。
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
    // 真实调用路径带 failedToken:仓库已确认读不到时,每次刷新都会带着同一份 token 再来。
    // 10 分钟的结论没过期就不该为它再发一次 GET /repos 预检。
    const listLogins = vi.fn(async () => ({ logins: ['me', 'work'], complete: true }));
    const repoAccess = vi.fn(async () => false);
    const resolver = createRepoAccountResolver(deps({ listLogins, repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toBeNull();
    repoAccess.mockClear();
    expect(await resolver.recover(PR, 'active-token')).toBeNull();
    // 结论没过期:既不再发预检,也不再重探账号。
    expect(repoAccess).not.toHaveBeenCalled();
    expect(listLogins).toHaveBeenCalledTimes(1);
  });

  it('预检没查成时不把 404 当成「没有账号能读」', async () => {
    // 刷新时最常见的组合:同一份 token 又被 404,而预检本身限流了。这时不能给调用方一个
    // 「确定换不了」的结论——那会让它把一条读得到的 PR 缓成「不存在」直到 TTL 过期。
    const repoAccess = vi.fn(async (): Promise<boolean | 'unknown'> => 'unknown');
    const resolver = createRepoAccountResolver(deps({ repoAccess }));

    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: false, reason: 'unknown' });
    expect(repoAccess).toHaveBeenCalledTimes(2);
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
    // 记住的账号失去了仓库权限:它自己被拒之后不再沿用。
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
    // Codex P2 on #12767:GitHub 设置或插件 PAT 变化时 reset() 只递增代次。回退凭证
    // (GitHub App / 插件 PAT)这条成功分支原来只守卫 missing.delete,依旧把 reset 前读到的
    // 凭证交回调用方,紧接着的 PR 读取就用上了刚被替换的凭证。
    // 最小失败输入:预检拒绝 stale-gh-token、账号列表为空、回退凭证探测在途时 reset。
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
    // Codex P2 on #12767:GitHub 设置或插件 PAT 变化只做 reset()。已 spawn 的
    // `readTokenForLogin()` 仍会带着旧账号的 token 回包，`saved()` 原来在代次判断之前就
    // 返回它，调用方接着就用刚被替换的账号发了 PR 读取。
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
    // Codex P2 on #12767:同一代次里另一个 PR 的 recover 把 chosen 换成别的账号时，
    // 在途的旧读回包不能再交给调用方（也不能删掉新选择）。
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
      // 第三次：work 登出了，saved() 忘掉这次选择，recover 换到 other。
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

    // 这次读被挂住，期间同仓库的另一次 recover 把选择换成 other。
    const remembered = resolver.tokenFor(PR);
    await vi.waitFor(() => expect(workReads).toBe(2));
    expect(await resolver.recover({ ...PR, prNumber: 2 }, 'stale-token')).toEqual({
      ok: true,
      token: 'other-token',
    });

    release('work-token');
    // 旧读属于被替换掉的那次选择：回到调用方的活跃凭证，而不是 work。
    expect(await remembered).toEqual({ ok: true, token: 'active-token' });
  });

  it('活跃凭证读到一半遇到 reset 时重读', async () => {
    // Codex P2 on #12767:没有记住账号时 `tokenFor` 直接返回 `deps.readToken()`，
    // 读的过程中换了 GitHub 设置/插件 PAT 时，交出去的还是上一轮的凭证。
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
    // Codex P2 on #12767:钥匙串/子进程失败或 App 刷新失败时 `active.ok` 为 false，
    // 默认凭证链其实没有结论。此时「列表里也没有能读的账号」若写成 10 分钟失败记忆，
    // 一次瞬时失败会把本机另一份能读的凭证挡在门外。
    const resolver = createRepoAccountResolver(
      deps({
        readToken: async () => ({ ok: false as const, reason: 'gh-timeout' as const }),
        listLogins: async () => ({ logins: [], complete: true }),
        repoAccess: async () => false,
      }),
    );
    expect(await resolver.recover(PR, 'stale-token')).toEqual({ ok: false, reason: 'unknown' });
  });

  it('活跃账号的凭证刚被拒时,按登录名跳过它,不再 spawn 读它的 token', async () => {
    // Codex P2 on #12767:404 恢复时活跃账号排在列表最前,旧实现在比对 token 之前就为它跑
    // 了一次 `gh auth token --user`(钥匙串子进程、3 秒超时)。gh 已把活跃账号标成 active,
    // 恢复探测应当据此直接跳过。
    const readTokenForLogin = vi.fn(async (login: string) =>
      login === 'me' ? 'active-token' : 'work-token');
    const resolver = createRepoAccountResolver(
      deps({
        listLogins: async () => ({ logins: ['me', 'work'], complete: true, activeLogin: 'me' }),
        readTokenForLogin,
      }),
    );

    expect(await resolver.recover(PR, 'active-token')).toEqual({ ok: true, token: 'work-token' });
    expect(readTokenForLogin.mock.calls).toEqual([['work']]);
  });

  it('在途的旧 404 不删掉同仓库更新的账号选择', async () => {
    // Codex P2 on #12767:旧请求带着 A 的 403/404 回包时，同仓库的另一次读已经把选择换成 B。
    // 无条件删掉选择会让下一次读取重新枚举探测 B，B 那次瞬时失败就把这条读变成 fetch-failed。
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
    await vi.waitFor(() => expect(repoAccess).toHaveBeenCalledWith('stale-token', expect.anything()));

    workReadable = false;
    expect(await resolver.recover({ ...PR, prNumber: 3 }, 'work-token'))
      .toEqual({ ok: true, token: 'other-token' });
    const probesBefore = repoAccess.mock.calls.length;

    releaseStale(false);

    expect(await staleRecovery).toEqual({ ok: true, token: 'other-token' });
    expect(await resolver.tokenFor(PR)).toEqual({ ok: true, token: 'other-token' });
    expect(repoAccess.mock.calls.length).toBe(probesBefore);
  });
});
