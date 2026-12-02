import { z } from 'zod';

/**
 * Ensure Zod v4's default English locale error map is registered.
 *
 * Zod v4 declares `"sideEffects": false` in package.json while initializing its
 * default locale via a top-level `config(en())` call in `v4/classic/external.js`.
 * If a downstream bundler tree-shakes that top-level side effect, `safeParse()`
 * falls back to `"Invalid input"` for every issue. Calling this before parsing
 * guarantees structured issues always carry descriptive messages across all hosts.
 */
export function ensureZodDefaultLocale(): void {
  if (!z.config().localeError) {
    z.config(z.locales.en());
  }
}
