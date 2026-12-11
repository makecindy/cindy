import type { ProviderView } from '@cindy/model-providers';
import { extractGeneratedSubscriptionBrand } from '../../shared/subscriptionProviderName';

export const PROVIDER_TITLE_KEY: Record<string, string> = {
  anthropic: 'settings.providers.anthropic.title',
  openai: 'settings.providers.openai.title',
  xd: 'settings.providers.xd.title',
};

type TFunc = (key: string) => string;

const poolAliasSuffix = (t: TFunc) => ` · ${t('newChat.modelSelector.accountPoolAlias')}`;

export function providerDisplayName(provider: Pick<ProviderView, 'id' | 'name' | 'subscriptionPoolAlias'>, t: TFunc): string {
  const key = PROVIDER_TITLE_KEY[provider.id];
  const name = provider.id === 'xd' && !provider.name?.startsWith('Cindy AI · ') && key
    ? t(key)
    : provider.name || (key ? t(key) : provider.id);
  if (provider.id === 'gemini') return `${name} · ${t('settings.providers.imagesOnly')}`;
  return provider.subscriptionPoolAlias ? `${name}${poolAliasSuffix(t)}` : name;
}

export function providerDisplayNameById(
  providerId: string,
  providers: readonly ProviderView[],
  t: TFunc,
): string {
  const provider = providers.find((item) => item.id === providerId);
  if (provider) return providerDisplayName(provider, t);
  const key = PROVIDER_TITLE_KEY[providerId];
  return key ? t(key) : providerId;
}

export function providerAccountLabel(
  label: string,
  identity: string | undefined,
  t: TFunc,
  customName?: boolean,
): string {
  if (!identity || label === identity) return label;
  const suffix = poolAliasSuffix(t);
  const hasAliasSuffix = label.endsWith(suffix);
  const connectionName = hasAliasSuffix ? label.slice(0, -suffix.length) : label;
  if (connectionName === identity) return label;
  const baseLabel = connectionName.replace(/ \(\d+\)$/, '');
  if (baseLabel.endsWith(` · ${identity}`)) return label;
  const separator = baseLabel.indexOf(' · ');
  if (
    separator >= 0 &&
    baseLabel.length === 50 &&
    `${baseLabel.slice(0, separator)} · ${identity}`.slice(0, 50) === baseLabel
  )
    return label;
  if (!customName && connectionName.includes(' · ')) {
    const generatedBrand = extractGeneratedSubscriptionBrand(connectionName);
    if (generatedBrand) {
      return `${generatedBrand}${hasAliasSuffix ? suffix : ''} · ${identity}`;
    }
  }
  return `${label} · ${identity}`;
}
