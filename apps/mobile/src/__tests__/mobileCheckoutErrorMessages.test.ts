import { describe, expect, it } from 'vitest';
import { ensureLocaleResources, i18n, SUPPORTED_LOCALES } from '@/i18n';
import { formatMobileCheckoutError } from '@/session/useMobileCheckout';

const checkoutBlocks = [
  'busy',
  'operation',
  'occupied',
  'changed',
  'conflict',
  'dirty',
  'dirtySubmodule',
  'diverged',
  'missing',
  'git',
] as const;

describe('mobile checkout error messages', () => {
  it('renders the localized dirtySubmodule message instead of the raw key', async () => {
    await i18n.changeLanguage('en');
    const message = formatMobileCheckoutError(i18n.t.bind(i18n) as never, 'dirtySubmodule');
    expect(message).toBe(
      'Resolve uncommitted changes in submodules before stashing and switching branches.',
    );
    expect(message).not.toContain('session.checkout.errors.');
  });

  it.each(SUPPORTED_LOCALES)(
    '%s has a localized message for every desktop checkout block',
    async (locale) => {
      ensureLocaleResources(locale);
      await i18n.changeLanguage(locale);
      const t = i18n.t.bind(i18n) as never;
      for (const code of checkoutBlocks) {
        const message = formatMobileCheckoutError(t, code, undefined, 'feature');
        expect(message, `${locale}:${code}`).not.toContain('session.checkout.errors.');
        expect(message.trim(), `${locale}:${code}`).not.toBe('');
      }
    },
  );
});
