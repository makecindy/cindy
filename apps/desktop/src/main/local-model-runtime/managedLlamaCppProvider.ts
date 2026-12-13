import type { CustomProviderConfig } from '@cindy/model-providers';
import { isDeepStrictEqual } from 'node:util';
import {
  LLAMACPP_DEFAULT_CONTEXT,
  llamaCppContextSize,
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
        return {
          ...saved,
          id: model.id,
          name:
            saved?.name ??
            catalog.find((entry) =>
              entry.variants.some((v) => v.repo === model.repo && v.file === model.file),
            )?.name ??
            `${model.repo.split('/')[1]} · ${model.file.split('/').at(-1)}`,
          ...(supportsLlamaCppMillionContext(model) ? { contextWindowMax: 1_000_000 } : {}),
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
  return isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)));
}

export async function ensureManagedLlamaCppProvider(
  models: LlamaCppModel[] | undefined,
  stillActive: () => boolean,
  catalog: LlamaCppCatalogEntry[] = [],
  commit?: <T>(write: (assertWritable: () => void) => Promise<T>) => Promise<T>,
): Promise<boolean> {
  if (!stillActive()) throw new Error('OWNER_CHANGED');
  const existing = await getCustomProvider(MANAGED_LLAMACPP_PROVIDER_ID);
  if (!stillActive()) throw new Error('OWNER_CHANGED');
  if (existing && !isManagedLlamaCppProvider(existing)) throw new Error('PROVIDER_CONFLICT');
  if (existing && models === undefined) return false;
  if (!existing && models !== undefined) return false;
  const next = buildManagedLlamaCppProvider(models ?? [], existing ?? undefined, catalog);
  if (existing && sameManagedProviderConfig(next, existing)) return false;
  if (existing) {
    const updated = commit
      ? await commit(assertWritable => updateCustomProviderIfUnchanged(existing.id, existing, next, Date.now(), { assertWritable }))
      : await updateCustomProviderIfUnchanged(existing.id, existing, next);
    if (!updated) {
      if (!stillActive()) throw new Error('OWNER_CHANGED');
      const current = await getCustomProvider(existing.id);
      if (!stillActive()) throw new Error('OWNER_CHANGED');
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
    if (commit) await commit(assertWritable => createCustomProvider(next, Date.now(), { assertWritable }));
    else await createCustomProvider(next);
  }
  return true;
}
