/**
 * repoAccountResolver — 本机登录了多个 gh 账号时,按仓库选该用哪个账号读 PR。
 *
 * 动机:有人用不同 GitHub 账号维护不同项目。私有仓库对没有权限的账号返回 404
 * (不是 403),只认活跃账号就会把「另一个账号能看到」的 PR 显示成不存在。
 *
 * 约束:
 *   - 活跃账号仍是默认;只有它 404 之后才按仓库去试其它已登录账号,正常路径零额外请求。
 *   - 判断依据是**仓库**权限,不是某一条 PR:否则一次查错的 PR 编号会把整个仓库记成读不到。
 *   - 选中的账号按仓库记住(默认 30 分钟);确认所有账号都读不到时也记 10 分钟。
 *   - 没查成(网络/限流/5xx/账号列表读不到)不算「读不到」,不写失败记忆,下一次刷新重试;
 *     也不能当成「没有别的账号能读」(那会让调用方把 404 缓存成「PR 不存在」)。
 *   - 记着的账号也会失去权限:它自己 404 时按失败的那份 token 重新探测,而不是一直用它。
 *   - 401/403 不换账号:凭证失效、限流和无权限是不同的事,不能靠换身份掩盖。
 */

import type { PrIdentity } from '@cindy/maker-shared';
import type { GhCliLoginList, GhCliTokenReadResult } from './ghCliTokenSource.js';

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MISS_TTL_MS = 10 * 60_000;
/** 长期缓存的全局上限:TTL 只在同一仓库再次访问时生效,不设就随仓库数无界增长。 */
const MAX_TRACKED_REPOS = 200;

export interface RepoAccountDeps {
  /**
   * 当前活跃账号(原 gh → 插件 PAT → GitHub App 的同一条链);`source` 说明这份凭证来自哪一环,
   * 没有它就分不清「被拒的是某个 gh 登录」还是「CLI 临时失败后的插件 PAT 回退」。
   */
  readToken(): Promise<(GhCliTokenReadResult & { source?: 'gh-cli' | 'github-app' | 'plugin-pat' })>;
  /** 本机登录的账号;`null` 表示这次探测没做成(不能当成「没有备用账号」)。 */
  listLogins(): Promise<GhCliLoginList | null>;
  readTokenForLogin(login: string): Promise<string | null>;
  /** 这个 token 对这个仓库有没有读权限;'unknown' 表示没查成,不能当成没有权限。 */
  repoAccess(token: string, pr: PrIdentity): Promise<boolean | 'unknown'>;
  ttlMs?: number;
  missTtlMs?: number;
  now?: () => number;
}

/**
 * recover() 的三种结论:`{ok:true,token}` 换到了能读的账号;`null` 确定本机没有别的账号
 * 能读;**`{ok:false,reason:'unknown'}` 这次没查成**(账号列表/钥匙串/网络没给出结论)。
 * 最后一种不能当成「没有备用账号」:调用方拿它去缓存「PR 不存在」会把一条能读到的 PR
 * 钉死到缓存过期。
 */
export type RepoAccountRecovery =
  | { ok: true; token: string }
  | { ok: false; reason: 'unknown' }
  | null;

/** recover() 没查出结论:本机是否有别的账号能读这个仓库,这次没法回答。 */
const UNKNOWN_RECOVERY = { ok: false, reason: 'unknown' } as const;

export interface RepoAccountResolver {
  /** 这个仓库该用哪个账号:记过的账号优先,否则活跃账号。永不抛错。 */
  tokenFor(pr: PrIdentity): Promise<GhCliTokenReadResult>;
  /**
   * 404 之后换一个能读到它的账号并记住;`null` 表示确定没有这样的账号,
   * `{ok:false,reason:'unknown'}` 表示这次没查成(调用方不该据此下结论)。永不抛错。
   * failedToken 是刚被拒的那份凭证:如果它就是记住的账号,丢掉这个记忆重新探测。
   */
  recover(pr: PrIdentity, failedToken?: string): Promise<RepoAccountRecovery>;
  reset(): void;
}

export function createRepoAccountResolver(deps: RepoAccountDeps): RepoAccountResolver {
  const ttl = deps.ttlMs ?? DEFAULT_TTL_MS;
  const missTtl = deps.missTtlMs ?? DEFAULT_MISS_TTL_MS;
  const now = deps.now ?? Date.now;
  const chosen = new Map<string, { login: string; until: number }>();
  const missing = new Map<string, number>();
  const pending = new Map<string, Promise<RepoAccountRecovery>>();
  const key = (pr: PrIdentity) => `${pr.owner}/${pr.repo}`.toLowerCase();
  // 登录态变化会重置缓存;重置前发起的探测不能把旧结果写回来。
  let generation = 0;

  /** 超过上限时丢掉最早写入的仓库;TTL 命中只在同一仓库访问时才会清理。 */
  function remember<K, V>(map: Map<K, V>, k: K, value: V): void {
    if (map.size >= MAX_TRACKED_REPOS && !map.has(k)) map.delete(map.keys().next().value!);
    map.set(k, value);
  }

  async function saved(pr: PrIdentity): Promise<{ ok: true; token: string } | null> {
    const k = key(pr);
    const hit = chosen.get(k);
    if (!hit) return null;
    if (hit.until <= now()) {
      chosen.delete(k);
      return null;
    }
    const gen = generation;
    const token = await deps.readTokenForLogin(hit.login).catch(() => null);
    // 读完要确认「这次选择仍然有效」:登录态变过(换 GitHub 设置、断开插件 PAT)时,
    // 这份 token 已经过期;同一代次里同仓库另一次 recover 把它换成了别的账号时,
    // 这份结果也不再是调用方该用的那个账号(审查 P2)。
    if (gen !== generation || chosen.get(k) !== hit) return null;
    if (token) return { ok: true, token };
    // 那个账号登出了:忘掉它,回到活跃账号。
    chosen.delete(k);
    return null;
  }

  async function find(
    pr: PrIdentity,
    failedToken?: string,
    gen: number = generation,
  ): Promise<RepoAccountRecovery> {
    const k = key(pr);
    // 这个仓库已经选好账号了:直接用,不必再探一遍。
    const known = await saved(pr).catch(() => null);
    if (known) return known;
    if ((missing.get(k) ?? 0) > now()) return null;
    let unknown = false;
    const active = await deps.readToken();
    // 活跃凭证这次没读成(钥匙串/子进程失败、App 刷新失败):默认凭证链没有结论。
    // 这时候「列表里也没有能读的账号」不能写成 10 分钟失败记忆,否则一次瞬时失败会让
    // 本机另一份能读的凭证被挡住(审查 P2)。
    if (!active.ok) unknown = true;
    const listed = await deps.listLogins();
    // 账号列表没探测成功:整体当没查成,不留失败记忆(下次重新探测)。
    if (!listed) return UNKNOWN_RECOVERY;
    // 刚被拒的就是活跃账号的凭证:按登录名跳过它,不必为一个已知要跳过的账号再 spawn 一次
    // `gh auth token`(钥匙串子进程带 3 秒超时)。列表没标 active 时退回读 token 再比对。
    // 只有确实来自 gh 登录的凭证才能按登录名跳过:CLI 主凭证临时失败时 `readToken` 会回退成
    // GitHub App / 插件 PAT,那份 token 没有 gh 登录身份,拿它认领 activeLogin 会把一个真正
    // 能读仓库的账号白白跳过(回退凭证上不推断 gh 登录名)。
    const rejectedActiveLogin = active.ok && failedToken !== undefined && active.token === failedToken
      && (active.source === undefined || active.source === 'gh-cli')
      ? listed.activeLogin
      : undefined;
    for (const login of listed.logins) {
      if (login === rejectedActiveLogin) continue;
      const token = await deps.readTokenForLogin(login);
      // 账号在列表里但读不到它的 token(钥匙串/子进程失败)不等于「这个账号读不到仓库」,
      // 不能据此写失败记忆。
      if (!token) {
        unknown = true;
        continue;
      }
      // 刚被拒的凭证已经单独复核过;没有它的时候按老规矩跳过活跃账号。
      if (token === failedToken || (!failedToken && active.ok && active.token === token)) continue;
      const access = await deps.repoAccess(token, pr);
      if (access === 'unknown') {
        unknown = true;
        continue;
      }
      if (!access) continue;
      if (gen !== generation) return UNKNOWN_RECOVERY;
      remember(chosen, k, { login, until: now() + ttl });
      missing.delete(k);
      return { ok: true, token };
    }
    // 回退凭证(GitHub App / 插件 PAT)不是 gh 登录,不在 listed.logins 里,上面的循环覆盖不到它。
    // 刚被拒的是另一份凭证时,这份回退凭证对这个仓库的读权限还没查过:直接收口会把「本机
    // 有一份能读这个仓库的凭证」记成 10 分钟读不到,并让调用方把 404 缓存成 not-found。
    if (
      active.ok &&
      active.source !== undefined &&
      active.source !== 'gh-cli' &&
      active.token !== failedToken
    ) {
      const access = await deps.repoAccess(active.token, pr);
      if (access === 'unknown') unknown = true;
      else if (access) {
        // 探测期间登录态变了(GitHub 设置或插件 PAT 被换掉):这份回退凭证已经过期,
        // 不能交回调用方——它紧接着就会用刚被替换的凭证去读 PR(审查 P2)。
        if (gen !== generation) return UNKNOWN_RECOVERY;
        // 回退凭证没有 gh 登录名,不写进 chosen(那会让 tokenFor 去 spawn 一个不存在的登录),
        // 只清掉这次失败记忆。
        missing.delete(k);
        return { ok: true, token: active.token };
      }
    }
    // 没查成、列表不完整,或者登录态刚变过:不留下失败记忆,下一次刷新重新探测。
    if (unknown || !listed.complete || gen !== generation) return UNKNOWN_RECOVERY;
    remember(missing, k, now() + missTtl);
    return null;
  }

  return {
    async tokenFor(pr: PrIdentity): Promise<GhCliTokenReadResult> {
      const gen = generation;
      const known = await saved(pr);
      if (known) return known;
      const active = await deps.readToken();
      // 读活跃凭证期间登录态变过:这份结果来自上一轮设置,重读一次再交出去(审查 P2)。
      return gen === generation ? active : deps.readToken();
    },
    async recover(pr: PrIdentity, failedToken?: string): Promise<RepoAccountRecovery> {
      const k = key(pr);
      const gen = generation;
      // Coalesce only identical probes: the same repository with a different rejected
      // credential must not reuse a verdict about another one (审查 P2).
      const pendingKey = `${k}\u0000${failedToken ?? ''}`;
      const inflight = pending.get(pendingKey);
      if (inflight) return inflight;
      const choiceAtStart = chosen.get(k);
      // 同一仓库的多条 PR 共用一次探测。
      const p = (async () => {
        // 这个仓库刚在 10 分钟内确认过「本机没有账号能读」:结论还没过期,不必为了它再发
        // 一次预检请求,也不必重新探测账号。过期后照常从头查。
        if ((missing.get(k) ?? 0) > now()) return null;
        // 先复核「刚被拒的那份凭证」本身能不能读这个仓库:PR 编号写错或 PR 已删时,
        // PR 接口同样回 404,那不是权限问题,不该因此在这个仓库上换账号或写失败记忆。
        // 只有确定「读不到」才继续换账号;没查成("unknown")也不下结论——把这种 404
        // 当成「没有别的账号能读」会写进 not-found 缓存,让一条读得到的 PR 显示不存在。
        if (failedToken) {
          const access = await deps.repoAccess(failedToken, pr);
          if (access === 'unknown') return UNKNOWN_RECOVERY;
          if (access !== false) return null;
        }
        // 探测期间登录态变了:这次恢复已经过期,不能删掉新选择、也不能写入新结果。
        if (gen !== generation) return UNKNOWN_RECOVERY;
        // 能走到这一步就是因为这个 token 被拒了,而它可能就是记住的选择。
        // 不先丢掉,find() 会把同一个 token 原样取回来,后面的账号探测一次都不跑。
        // 但只丢掉本次恢复开始时的那次选择:探测期间同仓库另一次 recover 已经换成别的账号时,
        // 那个新选择不是这次 404 的对象,删掉只会让下一次读取重新枚举探测(审查 P2)。
        if (chosen.get(k) === choiceAtStart) chosen.delete(k);
        return find(pr, failedToken, gen);
      })()
        .catch(() => UNKNOWN_RECOVERY)
        .finally(() => {
          if (pending.get(pendingKey) === p) pending.delete(pendingKey);
        });
      pending.set(pendingKey, p);
      return p;
    },
    reset() {
      generation += 1;
      chosen.clear();
      missing.clear();
      pending.clear();
    },
  };
}
