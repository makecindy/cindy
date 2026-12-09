import { z } from 'zod';

export function ensureZodDefaultLocale(): void {
  if (!z.config().localeError) {
    z.config(z.locales.en());
  }
}
