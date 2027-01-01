import { isClaudeSubscriptionProvider, isOpenAiSubscriptionProvider, type Provider, type ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey } from '../appSessionState.js';

const MAX_DEVICES = 64;
const MAX_PROVIDERS_PER_DEVICE = 256;
const CREATED_SUBSCRIPTION_ID = /^(openai|anthropic)-sub-[a-f0-9]{8}$/;

export type DeviceSubscriptionKind = 'claude' | 'codex' | 'xai';

let owner: string | undefined;
const devices = new Map<string, Map<string, ProviderView>>();

function currentDevices(): Map<string, Map<string, ProviderView>> {
  const scope = activeOwnerScopeKey();
  if (owner !== scope) {
    devices.clear();
    owner = scope;
  }
  return devices;
}

function dropOldest(entries: Map<string, unknown>, limit: number): void {
  while (entries.size > limit) entries.delete(entries.keys().next().value!);
}

export function rememberDeviceProviders(deviceId: string, views: readonly ProviderView[]): void {
  const known = currentDevices();
  const providers = known.get(deviceId) ?? new Map<string, ProviderView>();
  for (const view of views) {
    providers.delete(view.id);
    providers.set(view.id, view);
  }
  dropOldest(providers, MAX_PROVIDERS_PER_DEVICE);
  known.delete(deviceId);
  known.set(deviceId, providers);
  dropOldest(known, MAX_DEVICES);
}

export function readKnownDeviceProvider(deviceId: string, providerId: string): ProviderView | undefined {
  return currentDevices().get(deviceId)?.get(providerId);
}

export function deviceSubscriptionKind(
  providerId: string,
  provider: Provider | ProviderView | undefined,
): DeviceSubscriptionKind | null {
  if (providerId === 'anthropic') return 'claude';
  if (providerId === 'openai') return 'codex';
  if (providerId === 'xai') return 'xai';
  if (provider) {
    if (isOpenAiSubscriptionProvider(provider)) return 'codex';
    if (isClaudeSubscriptionProvider(provider) || provider.auth?.native === 'claude') return 'claude';
    return provider.auth?.native === 'xai' ? 'xai' : null;
  }
  const created = CREATED_SUBSCRIPTION_ID.exec(providerId)?.[1];
  return created === 'anthropic' ? 'claude' : created === 'openai' ? 'codex' : null;
}

export function resetDeviceProviderFactsForTests(): void {
  owner = undefined;
  devices.clear();
}
