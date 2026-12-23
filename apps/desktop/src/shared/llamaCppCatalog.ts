import type { LlamaCppCatalogEntry, LlamaCppSnapshot } from './llamaCpp.js';
import {
  localMemoryBudget,
  recommendForHost,
  resolveCuratedOllamaCatalog,
  usesSystemMemoryOverflow,
  resolveCuratedCatalogSpec,
  type LocalModelRecommendInput,
} from './localModelRuntime.js';

export function resolveLlamaCppCatalog(remote?: unknown): LlamaCppCatalogEntry[] {
  const spec = resolveCuratedCatalogSpec(remote);
  const ordered = [
    ...spec.featuredIds.map((id) => spec.models.find((model) => model.id === id)!),
    ...spec.models.filter((model) => !spec.featuredIds.includes(model.id)),
  ];
  return ordered.flatMap((model) =>
    model.llamacpp?.length
      ? [
          {
            id: model.id,
            name: model.name,
            aliases: model.aliases,
            descriptions: model.descriptions,
            variants: model.llamacpp,
          },
        ]
      : [],
  );
}

export function resolveLlamaCppModelLists(
  input: LocalModelRecommendInput,
  remote?: unknown,
): {
  catalog: LlamaCppCatalogEntry[];
  recommendation: NonNullable<LlamaCppSnapshot['recommendation']>;
} {
  const catalog = resolveLlamaCppCatalog(remote);
  const host = recommendForHost(input, remote);
  const { budgetBytes } = localMemoryBudget(input);
  const featuredIds = [host.primary, host.secondary].flatMap((model) => {
    if (!model) return [];
    const entry = catalog.find((entry) => entry.id === model.id);
    return entry?.variants.some((variant) => variant.sizeBytes < budgetBytes)
      ? [entry.id]
      : [];
  });
  const hardware = host.hardware;
  const overflowIds = hardware
    ? resolveCuratedOllamaCatalog(input, remote)
        .filter((model) =>
          catalog.some((entry) => entry.id === model.id) &&
          usesSystemMemoryOverflow(hardware, host.memoryGb, model.minUnifiedMemoryGb))
        .map((model) => model.id)
    : [];
  return {
    catalog,
    recommendation: {
      featuredIds,
      memoryGb: host.memoryGb,
      appleSilicon: host.appleSilicon,
      ...(hardware ? { hardware, overflowIds } : {}),
    },
  };
}
