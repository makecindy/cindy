import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
import { docsSchema } from '@astrojs/starlight/schema';
import { resolveMarket } from './lib/market.mjs';

const market = resolveMarket(process.env.CINDY_DOCS_MARKET);

// Same pattern as Starlight's docsLoader, narrowed to the locales this edition
// publishes. Pages marked for the other edition are dropped after loading.
const pattern = market.locales.length === 1
  ? `${market.locales[0]}/**/[^_]*.{md,mdx}`
  : '**/[^_]*.{md,mdx}';

const baseLoader = glob({ base: './src/content/docs', pattern });

export const collections = {
  docs: defineCollection({
    loader: {
      name: 'cindy-docs-loader',
      async load(context) {
        await baseLoader.load(context);
        for (const entry of [...context.store.values()]) {
          const markets = /** @type {string[] | undefined} */ (entry.data?.markets);
          if (markets && !markets.includes(market.id)) context.store.delete(entry.id);
        }
      },
    },
    schema: docsSchema({
      extend: z.object({
        sources: z.array(z.string()).optional(),
        verified: z.coerce.date().optional(),
        verifiedRevision: z.string().regex(/^[a-f0-9]{40}$/).optional(),
        markets: z.array(z.enum(['global', 'cn'])).optional(),
        generated: z.boolean().optional(),
      }),
    }),
  }),
};
