import type { Plugin } from 'vite';

const ZOD_DEFAULT_LOCALE_ENTRIES = [
  '/zod/index.js',
  '/zod/v4/index.js',
  '/zod/v4/classic/index.js',
  '/zod/v4/classic/external.js',
];

function isZodDefaultLocaleEntry(id: string): boolean {
  const norm = id.replaceAll('\\', '/');
  return ZOD_DEFAULT_LOCALE_ENTRIES.some((suffix) => norm.endsWith(suffix));
}

export function zodLocaleSideEffectsPlugin(): Plugin {
  return {
    name: 'cindy-zod-locale-side-effects',
    enforce: 'pre',
    transform(code, id) {
      if (!isZodDefaultLocaleEntry(id)) return null;
      return { code, map: null, moduleSideEffects: true };
    },
  };
}
