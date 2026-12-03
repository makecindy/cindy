/** The original preset stored its derived catalog URL as an explicit override. */
export function isLegacySub2apiCatalog(route: {
  catalogPresetId?: string;
  baseUrl: string;
  modelsUrl?: string | null;
}): boolean {
  return route.catalogPresetId === 'sub2api'
    && route.modelsUrl?.trim() === `${route.baseUrl.trim().replace(/\/+$/, '')}/models?client_version=0.147.0`;
}
