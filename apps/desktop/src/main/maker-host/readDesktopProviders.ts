import type { Catalog } from '@cindy/model-providers';
import { getDesktopProviderService } from './createDesktopProviderService.js';

export function readDesktopProviders(catalog?: Catalog) {
  return getDesktopProviderService({ allowSideEffects: false }).listProviders({
    allowSideEffects: false,
    ...(catalog ? { catalog } : {}),
  });
}
