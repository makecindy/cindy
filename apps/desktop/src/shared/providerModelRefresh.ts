export const BUILTIN_REFRESHABLE_PROVIDER_IDS = ['xd', 'anthropic', 'openai', 'xai'] as const;

export type BuiltinRefreshableProviderId = (typeof BUILTIN_REFRESHABLE_PROVIDER_IDS)[number];

export function isBuiltinRefreshableProviderId(
  value: unknown,
): value is BuiltinRefreshableProviderId {
  return (
    typeof value === 'string' &&
    (BUILTIN_REFRESHABLE_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export interface ProviderModelRefreshResult {
  ok: true;
  providerId: BuiltinRefreshableProviderId;
}

export const PROVIDER_MODEL_AUTO_REFRESH_RENDERER_TRIGGERS = [
  'providers-open',
  'model-selector-open',
  'network-restored',
] as const;

export type ProviderModelAutoRefreshRendererTrigger =
  (typeof PROVIDER_MODEL_AUTO_REFRESH_RENDERER_TRIGGERS)[number];

export type ProviderModelAutoRefreshTrigger =
  | ProviderModelAutoRefreshRendererTrigger
  | 'foreground'
  | 'system-resume'
  | 'screen-unlock'
  | 'startup'
  | 'catalog-updated';

export const PROVIDER_MODEL_FORCED_AUTO_REFRESH_TRIGGERS: readonly ProviderModelAutoRefreshTrigger[] =
  ['startup', 'catalog-updated'];

export function isForcedProviderModelAutoRefreshTrigger(
  trigger: ProviderModelAutoRefreshTrigger,
): boolean {
  return PROVIDER_MODEL_FORCED_AUTO_REFRESH_TRIGGERS.includes(trigger);
}

export function isFailureRetryProviderModelAutoRefreshTrigger(
  trigger: ProviderModelAutoRefreshTrigger,
): boolean {
  return trigger === 'network-restored';
}

export function isProviderModelAutoRefreshRendererTrigger(
  value: unknown,
): value is ProviderModelAutoRefreshRendererTrigger {
  return (
    typeof value === 'string' &&
    (PROVIDER_MODEL_AUTO_REFRESH_RENDERER_TRIGGERS as readonly string[]).includes(value)
  );
}

export interface ProviderModelAutoRefreshResult {
  ok: true;
}
