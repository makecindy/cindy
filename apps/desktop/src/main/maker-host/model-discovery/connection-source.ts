export type ConnectionSourceKind =
  'native-harness-inherited' | 'explicit-provider-oauth' | 'explicit-api-key';

export type NativeProviderId = 'anthropic' | 'openai' | 'xai';
export type NativeHarnessInheritedProviderId = 'anthropic' | 'openai';

export const NATIVE_PROVIDER_CONNECTION_SOURCE = {
  anthropic: 'native-harness-inherited',
  openai: 'native-harness-inherited',
  xai: 'explicit-provider-oauth',
} as const satisfies Record<NativeProviderId, ConnectionSourceKind>;

export function isNativeHarnessInheritedProvider(
  provider: NativeProviderId,
): provider is NativeHarnessInheritedProviderId {
  return NATIVE_PROVIDER_CONNECTION_SOURCE[provider] === 'native-harness-inherited';
}

export function isConnectionSourceKind(value: unknown): value is ConnectionSourceKind {
  return (
    value === 'native-harness-inherited' ||
    value === 'explicit-provider-oauth' ||
    value === 'explicit-api-key'
  );
}

export interface AuthoritativeAccountModelSnapshot<TModel> {
  source: ConnectionSourceKind;
  authoritative: true;
  models: readonly TModel[];
}
