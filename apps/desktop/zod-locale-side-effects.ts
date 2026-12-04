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

/**
 * Preserve Zod v4's top-level `config(en())` locale registration under Rollup/Vite.
 *
 * Zod v4 declares `"sideEffects": false` in package.json while initializing
 * `globalConfig.localeError` via a top-level `config(en())` call in
 * `zod/v4/classic/external.js`. Without marking those entry modules as having
 * side effects, Rollup skips evaluating `external.js` whenever callers only use
 * re-exported schema builders, collapsing every validation issue message to
 * `"Invalid input"`.
 *
 * Rollup honours `moduleSideEffects` from a `transform` result, so every module is
 * inspected by its already-known id instead of resolving each import first. That
 * keeps the plugin off the module-resolution path of the whole graph.
 */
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
