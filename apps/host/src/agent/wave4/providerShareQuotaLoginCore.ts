import { createHash } from 'node:crypto';
import { xaiAccountKey } from '@cindy/model-providers';
import type { createGrokOAuthService } from '../../../../desktop/src/main/maker-host/grok-oauth-login.js';
import { subscriptionUsageFingerprint } from '../../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import type { SubscriptionProvider } from '../../../../desktop/src/shared/subscriptionAccounts.js';
import type { HostSubscriptionAccountFactsSource, SubscriptionAccountUsageInput } from './providerGroup/subscriptionAccountFactsCore.js';
import type { SharePoolPlacement, StandaloneShareLogin } from './providerShareQuotaInputsCore.js';

export const PROVIDER_SHARE_QUOTA_LOGIN_NOTES = {
  source: '额度动作的登录事实只取自 #24139 订阅账号事实来源，不另读凭据。同步判断只看已知值（known）；未知、未登录、正在登录或不可达时回 null，不拿旧值顶上。事实来源必须与分组调度是同一个实例，否则同一账号会被读两遍。',
  prepare: '每次额度请求先经 prepareLogin 取一遍事实（facts）：有效期内直接命中，过期才重读，同一账号的并发请求由事实来源合并成一次。额度读完、返回之前再取一遍：已知值（known）不看有效期，读取慢到超过有效期时，只有重读才能发现用户在应用外换了登录。取不到时（读取失败，或账号这一刻不在池里）不报错，该账号在下次取到之前按未知处理，不沿用过期的旧值，额度就报不可用；调用方的权限核对失败照常抛出。',
  fingerprint: '用量指纹与桌面落盘额度用的是同一条规则（subscriptionUsageFingerprint）：openai 取 accountKey，anthropic 取归一身份的摘要。',
  usage: '池成员的用量优先取同一条事实里的实读用量，并要求登录仍是取池名单时的那一份；Host 不落盘 Claude 池成员的用量，只靠落盘快照冷启动后永远没有额度。',
  generation: '代次单调递增：事实来源每发一次账号变化就加一；换属主或 hold 代次变化时也加一，旧代次绑定的额度读取随之作废。quotaGeneration 与两项订阅登录事实共用这一份代次。',
  standalone: '没有订阅池的供应商按其默认账号位取登录事实，用量也优先用同一条事实里的实读值，和来宾的保留额度判断同源；不是订阅供应商或只用 API 密钥的回 not-applicable，订阅用量读取没有登录戳仍一律拒绝。',
  xai: 'xAI 不在事实来源覆盖范围内，登录戳取自 xAI 登录服务：归一账号的摘要，加上每次换登录都递增的代次。登录、退出和重置都会推进登录服务的凭据代次，令牌续期不会；登录服务实例、属主或 hold 换过也算新登录。用量快照里的指纹来自 xAI 的用户编号，登录里存的是邮箱或名字，两者对不上，因此靠读取前后凭据代次不变来绑定，不比较指纹；登录里没有账号身份时指纹是固定值，换登录只靠代次识别。hold 期间或已关闭时回 null；没有 xAI 登录时回 not-applicable。login 必须始终给同一个登录服务对象，每次给新对象会被当成换过登录。',
  xaiStored: 'hold 期间桌面可以换掉或移除落盘的 xAI 登录，而 Host 登录服务仍握着旧令牌，凭据代次也不变。因此每份新登录戳先核对一次落盘令牌（stored）与内存令牌是否相同，不同就回 null，直到登录服务重读凭据。这里只拒绝，不替登录服务重置缓存。',
} as const;

type Login = NonNullable<ReturnType<SharePoolPlacement['login']>>;
type XaiLogins = Pick<ReturnType<typeof createGrokOAuthService>,
  'hasGrokOAuthLoginReadOnly' | 'grokAccountIdentity' | 'getGrokOAuthCredentialGeneration' | 'peekGrokAccessToken'>;

export interface ShareQuotaLoginSources {
  facts: Pick<HostSubscriptionAccountFactsSource, 'facts' | 'known' | 'onAccountChange'>;
  owner(): string;
  held(): boolean;
  holdGeneration(): number;
  resolve(providerId: string): { kind: SubscriptionProvider; ownAccount?: string; apiKey?: true } | null;
  xai: { owns(providerId: string): boolean; login(): XaiLogins | null; stored(providerId: string): string | null };
}

function storedXaiToken(raw: string | null): unknown {
  try { return JSON.parse(raw ?? 'null')?.access_token; } catch { return undefined; }
}

export function createShareQuotaLogins(sources: ShareQuotaLoginSources) {
  let generation = 0;
  let seen = JSON.stringify([sources.owner(), sources.holdGeneration()]);
  let closed = false;
  let xaiGeneration = 0;
  const unread = new Set<string>();
  const xaiSeen = new Map<string, { service: XaiLogins; key: string; generation: number }>();
  const off = sources.facts.onAccountChange(() => { generation++; });

  function current(): number {
    const scope = JSON.stringify([sources.owner(), sources.holdGeneration()]);
    if (scope !== seen) {
      seen = scope;
      generation++;
    }
    return generation;
  }

  function known(kind: SubscriptionProvider, accountId: string) {
    if (closed || unread.has(`${kind}:${accountId}`)) return null;
    const at = current();
    const facts = sources.facts.known(kind, accountId);
    if (!facts?.authenticated || facts.unavailable || facts.signingIn) return null;
    const usageFingerprint = subscriptionUsageFingerprint(kind, facts);
    return usageFingerprint && current() === at ? { login: { usageFingerprint, generation: at }, usage: facts.usage } : null;
  }

  function xaiLogin(providerId: string): Login | null | 'not-applicable' {
    if (closed || sources.held()) return null;
    const service = sources.xai.login();
    if (!service?.hasGrokOAuthLoginReadOnly(providerId)) return 'not-applicable';
    const account = xaiAccountKey(service.grokAccountIdentity(providerId));
    const key = JSON.stringify([sources.owner(), sources.holdGeneration(), service.getGrokOAuthCredentialGeneration(providerId), account]);
    let entry = xaiSeen.get(providerId);
    if (entry?.service !== service || entry.key !== key) {
      const token = service.peekGrokAccessToken(providerId);
      if (!token || storedXaiToken(sources.xai.stored(providerId)) !== token) return null;
      entry = { service, key, generation: ++xaiGeneration };
      xaiSeen.set(providerId, entry);
    }
    const usageFingerprint = account ? createHash('sha256').update(account).digest('hex').slice(0, 16) : 'unnamed-account';
    return { usageFingerprint, generation: entry.generation };
  }

  return {
    quotaGeneration: (): number => current(),
    async prepareLogin(
      kind: SubscriptionProvider,
      accountId: string,
      check: () => void,
      options?: { cacheOnly?: boolean },
    ): Promise<void> {
      if (closed) return;
      const key = `${kind}:${accountId}`;
      try {
        if (await sources.facts.facts(kind, accountId, check, options)) unread.delete(key);
        else unread.add(key);
      } catch {
        unread.add(key);
        check();
      }
    },
    subscriptionLogin: (kind: SubscriptionProvider, accountId: string): Login | null => known(kind, accountId)?.login ?? null,
    subscriptionUsage(kind: SubscriptionProvider, accountId: string, login: Login): SubscriptionAccountUsageInput | undefined {
      const now = known(kind, accountId);
      return now?.login.usageFingerprint === login.usageFingerprint && now.login.generation === login.generation ? now.usage : undefined;
    },
    standaloneLogin(providerId: string): StandaloneShareLogin | null | 'not-applicable' {
      const ref = sources.resolve(providerId);
      if (ref && !ref.apiKey) {
        const id = ref.ownAccount ?? 'default';
        const now = known(ref.kind, id);
        return now && { ...now.login, ...(now.usage ? { live: { kind: ref.kind, id, usage: now.usage } } : {}) };
      }
      return !ref && sources.xai.owns(providerId) ? xaiLogin(providerId) : 'not-applicable';
    },
    close(): void {
      if (closed) return;
      closed = true;
      generation++;
      off();
    },
  };
}

export type ShareQuotaLogins = ReturnType<typeof createShareQuotaLogins>;
