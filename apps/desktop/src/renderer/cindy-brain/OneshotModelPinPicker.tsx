import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { resolveProviderLogoKind } from '@cindy/model-providers/branding';
import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { PROVIDER_TITLE_KEY, providerDisplayName } from '@/lib/providerDisplayName';
import { decodeCatalogModelPin } from '../../shared/catalogModelPin';

export interface OneshotPinOption {
  id: string;
  label: string;
  group: string;
  providerId: string;
  agentKind: string;
  modelId: string;
  modelName: string;
  defaultEnabled?: boolean;
  icon?: string;
  budget: boolean;
  subscription: boolean;
  routing?: import('@cindy/model-providers').Provider['routing'];
  logoKind?: ProviderView['logoKind'];
  customIcon?: ProviderView['customIcon'];
  agentSuffix?: string;
  available?: boolean;
}


function knownAgent(value: string): value is AgentKind {
  return value === 'claude-code' || value === 'codex' || value === 'pi';
}

function sourceKey(pin: string, providerId: string): string {
  const agentDeviceId = decodeCatalogModelPin(pin)?.agentDeviceId;
  return agentDeviceId ? `remote:${JSON.stringify([agentDeviceId, providerId])}` : providerId;
}

export function oneshotPickerProviders(options: readonly OneshotPinOption[]): ProviderView[] {
  const providers = new Map<string, ProviderView>();
  for (const option of options) {
    if (option.available === false || !knownAgent(option.agentKind)) continue;
    const key = sourceKey(option.id, option.providerId);
    let provider = providers.get(key);
    if (!provider) {
      provider = {
        id: key, name: option.group, source: 'builtin',
        logoKind: option.logoKind ?? (key === option.providerId ? undefined : resolveProviderLogoKind(option.providerId) ?? undefined),
        ...(option.customIcon ? { customIcon: option.customIcon } : {}),
        auth: { method: 'none' }, connected: true, agents: [], routing: {}, models: {},
      };
      providers.set(key, provider);
    }
    const agent = option.agentKind;
    if (!provider.agents.includes(agent)) provider.agents.push(agent);
    provider.routing[agent] = option.routing?.[agent] ?? provider.routing[agent] ?? {
      upstream: '', authStrategy: 'none',
    };
    const models = provider.models[agent] ??= [];
    if (!models.some((model) => model.id === option.modelId)) {
      models.push({ id: option.modelId, name: option.modelName, icon: option.icon,
        contextWindow: 0, efforts: [], defaultEffort: null, mode: 'chat', defaultEnabled: true });
    }
  }
  return [...providers.values()].map((provider) => ({
    ...provider,
    ...(options.filter((option) => sourceKey(option.id, option.providerId) === provider.id && option.available !== false)
      .every((option) => option.subscription) ? { access: { kind: 'subscription' as const, product: provider.name } } : {}),
  }));
}

export function OneshotModelPinPicker({
  value, options, onChange, ariaLabel, 'data-setting-id': settingId,
  dense, defaultOptionLabel, disabled, groupByProvider = false,
}: {
  value?: string;
  'data-setting-id'?: string;
  options: readonly OneshotPinOption[];
  onChange: (pin: string | null) => void | boolean | Promise<void | boolean>;
  ariaLabel: string;
  dense?: boolean;
  defaultOptionLabel: string;
  searchPlaceholder?: string;
  noResultsLabel?: string;
  unavailableLabel?: string;
  budgetLabel?: string;
  subscriptionLabel?: string;
  disabled?: boolean;
  groupByProvider?: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const current = value ? options.find((option) => option.id === value) : undefined;
  const decoded = value ? decodeCatalogModelPin(value) : null;
  const route = current ?? (decoded ? { ...decoded, modelId: decoded.model } : null);
  const providers = useMemo(() => oneshotPickerProviders(options).map((provider) => ({
    ...provider,
    name: provider.id === 'xd' ? providerDisplayName(provider, t)
      : groupByProvider && PROVIDER_TITLE_KEY[provider.id]
        ? t(PROVIDER_TITLE_KEY[provider.id]!) : provider.name,
  })), [options, groupByProvider, t]);
  const currentAgent = route && knownAgent(route.agentKind) ? route.agentKind : undefined;
  const vendor = currentAgent === 'claude-code' ? 'cc' : currentAgent;
  const unavailable = !!value && (!current || current.available === false);
  return <ModelSelector
    purpose="model-only"
    data-setting-id={settingId}
    localOnlyReason="one-shot-local-request"
    providersOverride={providers}
    modelId={route?.modelId ?? value ?? ''}
    currentProviderId={route && value ? sourceKey(value, route.providerId) : null}
    vendorKey={vendor}
    effort=""
    onEffortChange={() => undefined}
    onModelChange={() => false}
    onUnifiedSelect={async ({ providerId, modelId, engine }) => {
      const agent = engine === 'cc' ? 'claude-code' : engine;
      const option = options.find((item) => sourceKey(item.id, item.providerId) === providerId &&
        item.agentKind === agent && item.modelId === modelId && item.available !== false);
      if (!option) return false;
      if (option.id !== value) return (await onChange(option.id)) !== false;
      return true;
    }}
    configurationEnabled={false}
    fastModeConfigurable={false}
    triggerVariant="field"
    popoverSide="bottom"
    dense={dense}
    disabled={disabled}
    ariaContext={ariaLabel}
    unknownModelLabel={() => current?.modelName ?? value ?? defaultOptionLabel}
    sourceDisconnected={unavailable}
    fallbackOption={{ active: value === undefined, label: defaultOptionLabel,
      onSelect: () => value !== undefined ? onChange(null) : undefined }}
  />;
}
