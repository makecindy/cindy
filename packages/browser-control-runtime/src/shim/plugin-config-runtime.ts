export function normalizePluginsConfig<T>(config: T): T {
  return config;
}

export interface EffectiveEnableStateParams {
  id: string;
  origin?: string;
  config?: unknown;
  rootConfig?: unknown;
  enabledByDefault?: boolean;
}

export function resolveEffectiveEnableState(params: EffectiveEnableStateParams): {
  enabled: boolean;
} {
  return { enabled: params.enabledByDefault ?? true };
}
