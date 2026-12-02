// Build-time market (edition) settings. Values follow the engineering region
// identity in docs/product-rules/region-and-editions.md: `global` is the
// default, `cn` is the separately built China edition.

/** @typedef {'global' | 'cn'} MarketId */

const MARKETS = {
  global: {
    id: 'global',
    site: 'https://cindy.app',
    locales: ['en', 'zh-cn'],
    defaultLocale: 'en',
  },
  cn: {
    id: 'cn',
    site: 'https://cindy.cn',
    locales: ['zh-cn'],
    defaultLocale: 'zh-cn',
  },
};

/**
 * @param {string | undefined} value
 * @returns {{ id: MarketId; site: string; locales: string[]; defaultLocale: string }}
 */
export function resolveMarket(value) {
  const key = (value ?? '').trim().toLowerCase();
  if (!key || key === 'global') return /** @type {any} */ (MARKETS.global);
  if (key === 'cn') return /** @type {any} */ (MARKETS.cn);
  throw new Error(`Unknown CINDY_DOCS_MARKET "${value}". Use "global" or "cn".`);
}

export const MARKET_IDS = /** @type {const} */ (['global', 'cn']);
