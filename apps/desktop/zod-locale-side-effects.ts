import type { Plugin } from 'vite';

const ZOD_DEFAULT_LOCALE_ENTRY =
  /[/\\]zod[/\\](?:index|v4[/\\](?:index|classic[/\\](?:index|external)))\.js$/;

export function zodLocaleSideEffectsPlugin(): Plugin {
  return {
    name: 'cindy-zod-locale-side-effects',
    enforce: 'pre',
    transform: {
      filter: { id: ZOD_DEFAULT_LOCALE_ENTRY },
      handler(code, id) {
        if (!ZOD_DEFAULT_LOCALE_ENTRY.test(id)) return null;
        return { code, map: null, moduleSideEffects: true };
      },
    },
  };
}
