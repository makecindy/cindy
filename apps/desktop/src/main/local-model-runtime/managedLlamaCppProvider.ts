import type { CustomProviderConfig } from '@cindy/model-providers';
import { isDeepStrictEqual } from 'node:util';
import {
  LLAMACPP_DEFAULT_CONTEXT,
  llamaCppContextSize,
  llamaCppModelProfile,
  supportsLlamaCppMillionContext,
  LLAMACPP_MANAGED_ORIGIN,
  MANAGED_LLAMACPP_PROVIDER_ID,
  type LlamaCppModel,
  type LlamaCppCatalogEntry,
} from '../../shared/llamaCpp.js';
import {
  createCustomProvider,
  getCustomProvider,
  updateCustomProviderIfUnchanged,
} from '../maker-host/custom-provider-store.js';

export function isManagedLlamaCppProvider(config: CustomProviderConfig): boolean {
  return (
    config.id === MANAGED_LLAMACPP_PROVIDER_ID &&
    config.auth?.method === 'none' &&
    Object.values(config.runtimes).every(
      (r) =>
        !r || (r.baseUrl === `${LLAMACPP_MANAGED_ORIGIN}/v1` && r.wireProtocol === 'openai-chat'),
    )
  );
}
export async function assertManagedLlamaCppProvider(): Promise<void> {
  const config = await getCustomProvider(MANAGED_LLAMACPP_PROVIDER_ID);
  if (!config || !isManagedLlamaCppProvider(config)) {
    throw new Error('[LOCAL_LLAMACPP_NOT_READY] Reconnect llama.cpp in Settings → Model Providers.');
  }
}
export function buildManagedLlamaCppProvider(
  models: LlamaCppModel[],
  existing?: CustomProviderConfig,
  catalog: LlamaCppCatalogEntry[] = [],
): CustomProviderConfig {
  const runtimes: CustomProviderConfig['runtimes'] = {};
  for (const agent of ['pi', 'codex', 'claude-code'] as const) {
    const previous = existing?.runtimes[agent];
    runtimes[agent] = {
      ...previous,
      baseUrl: `${LLAMACPP_MANAGED_ORIGIN}/v1`,
      wireProtocol: 'openai-chat',
      models: models.map((model) => {
        const saved = previous?.models.find((m) => m.id === model.id);
        const profile = llamaCppModelProfile(model);
        const reasoningDefaults =
          saved?.reasoning === undefined && profile?.reasoning
            ? {
                reasoning: true,
                reasoningEfforts: [...profile.reasoning.efforts],
                reasoningDefaultEffort: profile.reasoning.defaultEffort,
                ...(agent === 'pi' ? { thinkingToggle: profile.reasoning.thinkingToggle } : {}),
              }
            : {};
        const visionDefaults =
          saved?.supportsImageInput === undefined && model.mmproj
            ? { supportsImageInput: true }
            : {};
        return {
          ...reasoningDefaults,
          ...visionDefaults,
          ...saved,
          id: model.id,
          name:
            saved?.name ??
            catalog.find((entry) =>
              entry.variants.some((v) => v.repo === model.repo && v.file === model.file),
            )?.name ??
            `${model.repo.split('/')[1]} · ${model.file.split('/').at(-1)}`,
          ...(supportsLlamaCppMillionContext(model) ? { contextWindowMax: 1_000_000 } : {}),
          // Upgrade the previous managed default, preserving explicit custom budgets.
          contextWindow:
            !saved?.contextWindow || saved.contextWindow === LLAMACPP_DEFAULT_CONTEXT
              ? llamaCppContextSize(model)
              : saved.contextWindow,
        };
      }),
    };
  }
  return {
    ...existing,
    id: MANAGED_LLAMACPP_PROVIDER_ID,
    name: existing?.name ?? 'llama.cpp',
    auth: { method: 'none' },
    runtimes,
  };
}
function sameManagedProviderConfig(
  left: CustomProviderConfig,
  right: CustomProviderConfig,
): boolean {
  // Preserve JSON value semantics (including omitted undefined properties),
  // but ignore object insertion order. Model array order remains significant.
  return isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)));
}

export async function ensureManagedLlamaCppProvider(
  models: LlamaCppModel[] | undefined,
  stillActive: () => boolean,
  catalog: LlamaCppCatalogEntry[] = [],
): Promise<boolean> {
  if (!stillActive()) throw new Error('OWNER_CHANGED');
  const existing = await getCustomProvider(MANAGED_LLAMACPP_PROVIDER_ID);
  if (!stillActive()) throw new Error('OWNER_CHANGED');
  if (existing && !isManagedLlamaCppProvider(existing)) throw new Error('PROVIDER_CONFLICT');
  // Adding a provider must not probe the runtime or replace existing model settings.
  if (existing && models === undefined) return false;
  // Only the explicit Add action may create a connection. Late downloads and
  // reconciliation must never undo deletion, including deletion during CAS.
  if (!existing && models !== undefined) return false;
  const next = buildManagedLlamaCppProvider(models ?? [], existing ?? undefined, catalog);
  if (existing && sameManagedProviderConfig(next, existing)) return false;
  if (existing) {
    if (!(await updateCustomProviderIfUnchanged(existing.id, existing, next))) {
      if (!stillActive()) throw new Error('OWNER_CHANGED');
      const current = await getCustomProvider(existing.id);
      if (!stillActive()) throw new Error('OWNER_CHANGED');
      // Another poll may have published the same inventory, or the user removed
      // the connection. Neither requires a write, a retry, or an error toast.
      if (!current) return false;
      if (
        isManagedLlamaCppProvider(current) &&
        sameManagedProviderConfig(
          buildManagedLlamaCppProvider(models ?? [], current, catalog),
          current,
        )
      )
        return false;
      throw new Error('PROVIDER_CONFLICT');
    }
  } else {
    await createCustomProvider(next);
  }
  return true;
}
