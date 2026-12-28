import type { ProviderView } from '@cindy/model-providers';
import { isSourceRouteProviderId } from '../../../shared/modelGroups';
import type { ByokGroupQuotaSnapshot, ByokQuotaGroup } from '../../../shared/modelAccess';

type Currency = ByokGroupQuotaSnapshot['currency'];

export function isGroupQuotaProvider(provider: ProviderView): boolean {
  return (provider.source === 'builtin' && provider.id === 'xd')
    || (provider.source === 'organization' && !isSourceRouteProviderId(provider.id));
}

export function groupQuotaMeter({ limit, spend }: Pick<ByokQuotaGroup, 'limit' | 'spend'>) {
  const exhausted = limit <= 0 || spend >= limit;
  const remaining = exhausted ? 0 : limit - spend;
  const share = exhausted ? 0 : remaining / limit;
  const used = exhausted ? 1 : spend / limit;
  return {
    exhausted, remaining, share,
    percent: exhausted ? 0 : Math.max(1, Math.floor((share + Number.EPSILON) * 100)),
    tone: used >= 0.95 ? 'hot' : used >= 0.8 ? 'warn' : 'ok',
  } as const;
}

export function groupQuotaAmount(amount: number, currency: Currency, locale: string) {
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const symbol = currency === 'CNY' ? '¥' : '$';
  const minimum = amount > 0 && amount < 0.005;
  return { amount: symbol + format.format(minimum ? 0.01 : amount), minimum };
}
