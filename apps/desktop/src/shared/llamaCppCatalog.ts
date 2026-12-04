import type { LocalGgufVariant } from '@cindy/model-providers';
import {
  llamaCppModelProfile,
  type LlamaCppCatalogEntry,
  type LlamaCppSnapshot,
} from './llamaCpp.js';
import {
  isAppleSilicon,
  recommendForHost,
  resolveCuratedCatalogSpec,
  unifiedMemoryGb,
  type LocalModelRecommendInput,
} from './localModelRuntime.js';

function effectiveVariantResidentBytes(variant: LocalGgufVariant): number {
  return (
    llamaCppModelProfile({ repo: variant.repo })?.variants?.[variant.quantization]?.residentBytes ??
    variant.sizeBytes
  );
}

/** Pick the single best-fitting GGUF quantization for the host when a model declares multiple. */
export function pickLlamaCppVariantsForHost(
  variants: readonly LocalGgufVariant[],
  input: LocalModelRecommendInput,
): LocalGgufVariant[] {
  if (variants.length <= 1) return [...variants];
  const apple = isAppleSilicon(input);
  const memoryGb = unifiedMemoryGb(input.totalmemBytes);
  const eligible = variants.filter((variant) => {
    const fit = llamaCppModelProfile({ repo: variant.repo })?.variants?.[variant.quantization];
    return !fit?.appleSiliconOnly || apple;
  });
  const pool = eligible.length > 0 ? eligible : variants;
  const match = pool.find((variant) => {
    const fit = llamaCppModelProfile({ repo: variant.repo })?.variants?.[variant.quantization];
    if (fit) return memoryGb >= fit.minMemoryGb;
    return variant.sizeBytes < input.totalmemBytes;
  });
  if (match) return [match];
  return [[...pool].sort((a, b) => a.sizeBytes - b.sizeBytes)[0]!];
}

/** One shortlist for all runtimes. GGUF candidates inherit identity, never Ollama measurements. */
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

/** Reuse the existing model-level shortlist and hardware gate; keep GGUF execution provisional.
 * Missing packages and explicit withdrawals never promote unrelated candidates.
 */
export function resolveLlamaCppModelLists(
  input: LocalModelRecommendInput,
  remote?: unknown,
): {
  catalog: LlamaCppCatalogEntry[];
  recommendation: NonNullable<LlamaCppSnapshot['recommendation']>;
} {
  const fullCatalog = resolveLlamaCppCatalog(remote);
  const catalog = fullCatalog.map((entry) => ({
    ...entry,
    variants: pickLlamaCppVariantsForHost(entry.variants, input),
  }));
  const host = recommendForHost(input, remote);
  const featuredIds = [host.primary, host.secondary].flatMap((model) => {
    if (!model) return [];
    const entry = catalog.find((entry) => entry.id === model.id);
    // Weight/resident size is only an exclusion, never a claim about runtime peak memory.
    return entry?.variants.some(
      (variant) => effectiveVariantResidentBytes(variant) < input.totalmemBytes,
    )
      ? [entry.id]
      : [];
  });
  return {
    catalog,
    recommendation: { featuredIds, memoryGb: host.memoryGb, appleSilicon: host.appleSilicon },
  };
}
