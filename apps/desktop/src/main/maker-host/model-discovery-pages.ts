import { isOpenRouterModelsUrl, mergeDiscoveredModelMetadata, mergeModelMetadata, parseModelsListResponse, type DiscoveredModel } from '@cindy/model-providers';

export interface CollectedModelDiscoveryPages {
  models: DiscoveredModel[] | null;
  complete: boolean;
}

const MAX_MODELS = 10_000;
const NEXT_HINT = /^(next.*|has_?(more|next).*|.*cursor.*|.*page_?token.*)$/i;
const PAGE_COUNT = /^(total_?pages|page_?count|pages|last_?page|num_?pages)$/i;
const TOTAL = /^(total|total_?count|total_?items|total_?results|count_?total)$/i;
const CURRENT_PAGE = /^(current_?page|page|page_?number)$/i;
function hasUnfollowedPagination(data: Record<string, unknown>, collected: number): boolean {
  const present = (value: unknown) => value !== undefined && value !== null && value !== '' && value !== false && value !== 0;
  const scan = (node: Record<string, unknown>, depth: number): boolean => {
    const current = Object.entries(node).find(([key, value]) => CURRENT_PAGE.test(key) && typeof value === 'number');
    const currentPage = typeof current?.[1] === 'number' ? current[1] : 1;
    for (const [key, value] of Object.entries(node)) {
      if (depth === 0 && (key === 'data' || key === 'models')) continue;
      if (NEXT_HINT.test(key) && present(value)) return true;
      if (PAGE_COUNT.test(key) && typeof value === 'number' && value > currentPage) return true;
      if (TOTAL.test(key) && typeof value === 'number' && Number.isFinite(value) && value > collected) return true;
      if (depth < 2 && value && typeof value === 'object' && !Array.isArray(value)
        && scan(value as Record<string, unknown>, depth + 1)) return true;
    }
    return false;
  };
  return scan(data, 0);
}

function mergeDiscoveredModel(previous: DiscoveredModel, model: DiscoveredModel): DiscoveredModel {
  const merged = {
    ...previous,
    ...model,
    name: model.discoveredMetadata?.name ?? previous.discoveredMetadata?.name ?? previous.name,
    contextWindow: model.contextWindow ?? previous.contextWindow,
    discoveredMetadata: mergeDiscoveredModelMetadata(previous.discoveredMetadata, model.discoveredMetadata ?? {},
      { openRouterCatalog: false, nativeApiInferred: model.nativeApiInferred }),
    ...(previous.discoveredCost || model.discoveredCost
      ? { discoveredCost: { ...previous.discoveredCost, ...model.discoveredCost } } : {}),
  };
  if ([previous, model].some(m => m.discoveredMetadata?.nativeApi !== undefined && !m.nativeApiInferred)) {
    delete merged.nativeApiInferred;
  }
  return merged;
}

function outputSignature(model: DiscoveredModel): string {
  return JSON.stringify([...(model.discoveredMetadata?.modalities?.output ?? [])].sort());
}

function appendImageOutput(models: Map<string, DiscoveredModel>, model: DiscoveredModel): void {
  const image = model.discoveredMetadata?.modalities;
  if (!image?.output.includes('image')) return;
  const ordinary = models.get(model.id);
  if (!ordinary) {
    if (models.size < MAX_MODELS) models.set(model.id, model);
    return;
  }
  const original = ordinary.discoveredMetadata?.modalities;
  const modalities = {
    input: [...new Set([...(original?.input ?? []), ...image.input])],
    output: [...new Set([...(original?.output ?? []), ...image.output])],
  };
  const merged = mergeDiscoveredModel(model, ordinary);
  delete merged.openRouterTextOnly;
  merged.discoveredMetadata = mergeModelMetadata(merged.discoveredMetadata, {
    mode: 'image_generation', modalities, supportsImageInput: modalities.input.includes('image'),
  });
  models.set(model.id, merged);
}

export async function collectModelDiscoveryPages(
  first: unknown,
  endpoint: string,
  fetchPage: (url: string) => Promise<unknown>,
): Promise<DiscoveredModel[] | null> {
  return (await collectModelDiscoveryPagesWithStatus(first, endpoint, fetchPage)).models;
}

export async function collectModelDiscoveryPagesWithStatus(
  first: unknown,
  endpoint: string,
  fetchPage: (url: string) => Promise<unknown>,
  discoverOpenRouterImages = true,
): Promise<CollectedModelDiscoveryPages> {
  return collectCatalog(first, endpoint, fetchPage, discoverOpenRouterImages);
}

async function collectCatalog(
  first: unknown,
  endpoint: string,
  fetchPage: (url: string) => Promise<unknown>,
  discoverOpenRouterImages: boolean,
  supplementModality?: 'speech' | 'image',
): Promise<CollectedModelDiscoveryPages> {
  const origin = new URL(endpoint);
  const visited = new Set([origin.toString()]);
  const models = new Map<string, DiscoveredModel>();
  const openRouterIds = isOpenRouterModelsUrl(endpoint) ? new Set<string>() : undefined;
  const recordId = openRouterIds && ((id: string) => {
    if (openRouterIds.size < MAX_MODELS && id.trim()) openRouterIds.add(id);
  });
  const append = (parsed: DiscoveredModel[]) => {
    for (const model of parsed) {
      if (models.size >= MAX_MODELS) break;
      const previous = models.get(model.id);
      models.set(model.id, previous ? mergeDiscoveredModel(previous, model) : model);
    }
  };
  let imageCatalogComplete = false;
  const collectedModels = () => {
    if (openRouterIds && !imageCatalogComplete) {
      for (const model of models.values()) delete model.openRouterTextOnly;
    }
    return [...models.values()];
  };
  const partial = (): CollectedModelDiscoveryPages =>
    ({ models: models.size ? collectedModels() : null, complete: false });
  let page = first;
  let current = origin;
  let complete = false;
  let pageErrorSeen = false;
  for (let count = 0; count < 100; count++) {
    const parsed = parseModelsListResponse(page, endpoint, recordId, discoverOpenRouterImages);
    if (!parsed) return count === 0 ? { models: null, complete: false } : partial();
    const pageError = (page as { error?: unknown }).error;
    if (supplementModality && pageError != null && pageError !== '') pageErrorSeen = true;
    append(parsed);
    const collected = openRouterIds?.size ?? models.size;
    if (models.size >= MAX_MODELS || collected >= MAX_MODELS) return partial();
    if (!page || typeof page !== 'object' || Array.isArray(page)) { complete = true; break; }
    const data = page as Record<string, unknown>;
    const next = new URL(current);
    const token = data.nextPageToken ?? data.next_page_token;
    const cursor = data.next_cursor;
    const link = data.next ?? (data.links as { next?: unknown } | undefined)?.next;
    if (typeof token === 'string' && token) next.searchParams.set(typeof data.nextPageToken === 'string' ? 'pageToken' : 'page_token', token);
    else if (typeof cursor === 'string' && cursor) next.searchParams.set('cursor', cursor);
    else if (data.has_more === true && typeof data.last_id === 'string' && data.last_id)
      next.searchParams.set('after_id', data.last_id);
    else if (typeof link === 'string' && link) {
      let resolved: URL;
      try { resolved = new URL(link, current); } catch { break; }
      if (resolved.origin !== origin.origin || resolved.pathname !== origin.pathname || resolved.username || resolved.password) break;
      if (supplementModality) {
        const filters = resolved.searchParams.getAll('output_modalities');
        if (filters.length === 0) resolved.searchParams.set('output_modalities', supplementModality);
        else if (filters.length !== 1 || filters[0] !== supplementModality) break;
      }
      next.href = resolved.href;
    } else if (data.has_more === true || hasUnfollowedPagination(data, collected)) break;
    else { complete = true; break; }
    if (visited.has(next.toString())) break;
    visited.add(next.toString());
    try { page = await fetchPage(next.toString()); } catch { break; }
    current = next;
  }
  if (openRouterIds && !origin.search && !origin.username && !origin.password) {
    const ordinaryOutputs = new Map([...models.values()].map(model => [model.id, outputSignature(model)]));
    for (const modality of ['speech', 'image'] as const) {
      if (modality === 'image' && !discoverOpenRouterImages) { complete = false; break; }
      const url = new URL(origin);
      url.searchParams.set('output_modalities', modality);
      let supplement: CollectedModelDiscoveryPages;
      try {
        supplement = await collectCatalog(await fetchPage(url.href), url.href, fetchPage, discoverOpenRouterImages, modality);
      } catch {
        complete = false;
        continue;
      }
      const rows = supplement.models ?? [];
      const imageRows = rows.filter(model => model.discoveredMetadata?.modalities?.output.includes('image'));
      const repeatsOrdinaryCatalog = rows.length === ordinaryOutputs.size
        && rows.every(model => ordinaryOutputs.get(model.id) === outputSignature(model));
      const ignoredImageFilter = modality === 'image' && rows.length > 0
        && (imageRows.length === 0 || (imageRows.length < rows.length && repeatsOrdinaryCatalog));
      const supplementComplete = supplement.complete && !ignoredImageFilter;
      if (!supplementComplete) complete = false;
      if (modality === 'speech') {
        append(rows.filter(model => model.discoveredMetadata?.mode === 'audio_speech'));
      } else {
        imageCatalogComplete = supplementComplete;
        for (const model of rows) appendImageOutput(models, model);
      }
      if (models.size >= MAX_MODELS) complete = false;
    }
  }
  return { models: collectedModels(), complete: complete && !pageErrorSeen };
}
