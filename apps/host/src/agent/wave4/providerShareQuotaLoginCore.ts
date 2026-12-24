import { subscriptionUsageFingerprint } from '../../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import type { SubscriptionProvider } from '../../../../desktop/src/shared/subscriptionAccounts.js';
import type { HostSubscriptionAccountFactsSource } from './providerGroup/subscriptionAccountFactsCore.js';
import type { SharePoolPlacement } from './providerShareQuotaInputsCore.js';

export const PROVIDER_SHARE_QUOTA_LOGIN_NOTES = {
  source: '额度动作的登录事实只读 #24139 订阅账号事实来源的已知值（known），不另读凭据、不另发请求；未知、未登录、正在登录或不可达时回 null，不拿旧值顶上。',
  fingerprint: '用量指纹与桌面落盘额度用的是同一条规则（subscriptionUsageFingerprint）：openai 取 accountKey，anthropic 取归一身份的摘要。',
  generation: '代次单调递增：事实来源每发一次账号变化就加一；换属主或 hold 代次变化时也加一，旧代次绑定的额度读取随之作废。quotaGeneration 与两项登录事实共用这一份代次。',
  standalone: '没有订阅池的供应商按其默认账号位取登录事实；不是订阅供应商或只用 API 密钥的回 not-applicable。xAI 不在事实来源覆盖范围内，同样回 not-applicable，额度读取因此报不可用。',
} as const;

type Login = NonNullable<ReturnType<SharePoolPlacement['login']>>;

export interface ShareQuotaLoginSources {
  facts: Pick<HostSubscriptionAccountFactsSource, 'known' | 'onAccountChange'>;
  owner(): string;
  holdGeneration(): number;
  resolve(providerId: string): { kind: SubscriptionProvider; ownAccount?: string; apiKey?: true } | null;
}

export function createShareQuotaLogins(sources: ShareQuotaLoginSources) {
  let generation = 0;
  let seen = JSON.stringify([sources.owner(), sources.holdGeneration()]);
  let closed = false;
  const off = sources.facts.onAccountChange(() => { generation++; });

  function current(): number {
    const scope = JSON.stringify([sources.owner(), sources.holdGeneration()]);
    if (scope !== seen) {
      seen = scope;
      generation++;
    }
    return generation;
  }

  function subscriptionLogin(kind: SubscriptionProvider, accountId: string): Login | null {
    if (closed) return null;
    const at = current();
    const facts = sources.facts.known(kind, accountId);
    if (!facts?.authenticated || facts.unavailable || facts.signingIn) return null;
    const usageFingerprint = subscriptionUsageFingerprint(kind, facts);
    return usageFingerprint && current() === at ? { usageFingerprint, generation: at } : null;
  }

  return {
    quotaGeneration: (): number => current(),
    subscriptionLogin,
    standaloneLogin(providerId: string): Login | null | 'not-applicable' {
      const ref = sources.resolve(providerId);
      if (!ref || ref.apiKey) return 'not-applicable';
      return subscriptionLogin(ref.kind, ref.ownAccount ?? 'default');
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
