// @ts-check
import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import starlight from '@astrojs/starlight';
import starlightLinksValidator from 'starlight-links-validator';
import { markdownOutput } from './scripts/markdown-output.mjs';
import { resolveMarket } from './src/lib/market.mjs';
import { remarkMarket } from './src/lib/remark-market.mjs';
import { DOC_SECTIONS } from './src/lib/sections.mjs';

const market = resolveMarket(process.env.CINDY_DOCS_MARKET);

/** @type {Record<string, { label: string; lang: string }>} */
const locales = market.locales.reduce((acc, code) => {
  acc[code] = code === 'en' ? { label: 'English', lang: 'en' } : { label: '简体中文', lang: 'zh-CN' };
  return acc;
}, /** @type {Record<string, { label: string; lang: string }>} */ ({}));

export default defineConfig({
  site: market.site,
  cacheDir: `./node_modules/.astro-${market.id}`,
  base: '/docs',
  trailingSlash: 'always',
  markdown: {
    processor: unified({ remarkPlugins: [[remarkMarket, { market: market.id }]] }),
  },
  // Published page paths stay stable because the app links to them. When a
  // page must move, keep the old path here, e.g. '/zh-cn/old/': '/docs/zh-cn/new/'.
  redirects: {},
  integrations: [
    starlight({
      title: { en: 'Cindy Docs', 'zh-CN': 'Cindy 文档' },
      description: market.defaultLocale === 'en'
        ? 'Guides for installing, configuring and troubleshooting Cindy.'
        : 'Cindy 的安装、配置与排障指南。',
      favicon: '/favicon.png',
      defaultLocale: market.defaultLocale,
      locales,
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/makecindy/cindy' }],
      editLink: { baseUrl: 'https://github.com/makecindy/cindy/edit/main/apps/docs/' },
      lastUpdated: false,
      components: {
        Header: './src/components/Header.astro',
        SiteTitle: './src/components/SiteTitle.astro',
        Search: './src/components/Search.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
        Hero: './src/components/Hero.astro',
        PageTitle: './src/components/PageTitle.astro',
        Pagination: './src/components/Pagination.astro',
        LastUpdated: './src/components/VerifiedDate.astro',
      },
      customCss: [
        '@fontsource/anton/latin.css',
        '@fontsource/anton/latin-ext.css',
        '@fontsource-variable/geist',
        '@fontsource-variable/geist-mono',
        './src/styles/custom.css',
      ],
      sidebar: DOC_SECTIONS.map((sec) => ({
        label: market.defaultLocale === 'en' ? sec.en : sec.zh,
        translations: { en: sec.en, 'zh-CN': sec.zh },
        items: [{ autogenerate: { directory: sec.id } }],
      })),
      plugins: [
        starlightLinksValidator({ errorOnInconsistentLocale: true }),
      ],
    }),
    markdownOutput(market),
  ],
});
