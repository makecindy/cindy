import { getRuntimeConfig, setBrowserRuntimeConfig } from './runtime-config-snapshot.js';
import type { OpenClawConfig } from './config-contracts.js';

export interface MutateConfigFileOptions<T> {
  afterWrite?: { mode?: string };
  mutate: (draft: OpenClawConfig) => T | Promise<T>;
}

export async function mutateConfigFile<T = void>(
  options: MutateConfigFileOptions<T>,
): Promise<{ result: T }> {
  const next = structuredClone(getRuntimeConfig());
  const result = await options.mutate(next);
  setBrowserRuntimeConfig(next);
  return { result };
}

export function replaceConfigFile(next: OpenClawConfig): OpenClawConfig {
  setBrowserRuntimeConfig(next);
  return next;
}
