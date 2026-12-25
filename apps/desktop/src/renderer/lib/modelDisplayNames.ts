import { sourceRouteCatalogName } from '@/features/model-groups/sourceRouteProviders';
import { localizedModelDescription } from './modelDescriptions';
import { isKnownModelBrand, modelBrand, type ModelBrand } from '@cindy/model-providers/model-brand';
import type { TFunction } from 'i18next';
import { getCrossLocaleString } from '@/i18n/crossLocale';

export { modelBrand };
export type { ModelBrand };

const familyNames: Array<[RegExp, string, string]> = [
  [/^Qwen(?=[\d\s-]|$)/i, 'qwen', 'Qwen'],
  [/^Doubao(?=[\s-]|$)/i, 'doubao', 'Doubao'],
  [/^(?:Hunyuan|Hy)(?=[\d\s-]|$)/i, 'hunyuan', 'Hunyuan'],
];

type TranslateWithDefault = (key: string, defaultValue: string) => string;

function localizeModelFamily(name: string, translate: TranslateWithDefault): string {
  for (const [pattern, key, canonical] of familyNames) {
    const prefix = pattern.exec(name)?.[0];
    if (!prefix) continue;
    const translated = translate(`modelNames.families.${key}`, prefix);
    if (translated === canonical || translated === prefix || translated.toLowerCase() === prefix.toLowerCase()) return name;
    const suffix = name.slice(prefix.length);
    return translated + (/^\d/.test(suffix) ? ' ' : '') + suffix;
  }
  return name;
}

export function workerCatalogDisplayName(modelId: string, name?: string): string | undefined {
  const catalogName = sourceRouteCatalogName(modelId);
  if (!catalogName || !name) return catalogName ?? name;
  const normalize = (value: string) => value.toLowerCase().replace(/[\s-]+/g, '');
  return normalize(name) === normalize(catalogName) ? catalogName : name;
}

export function localizedModelName(name: string, t: TFunction): string {
  return localizeModelFamily(name, (key, defaultValue) => t(key, { defaultValue }));
}

export function localizedBrandName(brand: ModelBrand, t: TFunction): string {
  if (!isKnownModelBrand(brand.key)) return brand.label;
  return t(`modelNames.manufacturers.${brand.key}`, { defaultValue: brand.label });
}

export function matchesModelName(
  model: { id: string; name?: string; displayName?: string; description?: string; group?: string; mode?: string },
  query: string,
  t: TFunction,
): boolean {
  const name = model.name ?? model.displayName ?? model.id;
  const brand = modelBrand(model);
  const haystack = [model.id, name, model.description, brand?.label,
    localizedModelName(name, t), localizedModelDescription(model, t),
    ...(['zh-CN', 'zh-TW', 'en'] as const).flatMap((lng) => {
      const inLocale: TranslateWithDefault = (key, defaultValue) =>
        getCrossLocaleString(lng, key) ?? defaultValue;
      return [
        localizeModelFamily(name, inLocale),
        brand && isKnownModelBrand(brand.key)
          ? inLocale(`modelNames.manufacturers.${brand.key}`, brand.label) : '',
      ];
    }),
  ].join(' ').toLowerCase();
  const compact = haystack.replace(/\s+/g, '');
  return query.trim().toLowerCase().split(/\s+/).every((part) => compact.includes(part));
}
