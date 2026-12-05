import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const json = { type: 'json' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true }) as const;

const pluginId = bounded(512);
const read = { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer' } as const;

/**
 * Read-only Plugin market channels served by the Node Host.
 *
 * 4C-1 binds only the reads whose producer already exists on the Host: the author
 * usage aggregate and the local git preflight. The review family
 * (review-target/reviews/my-review) arrives with the install ledger in 4C-2: the
 * desktop review target projects the install ledger, the installed plugin list,
 * manifest identity and the organization/seed update route, so a Host that has not
 * bound those cannot publish an honest installed version. Catalog-shaped reads,
 * the local source/icon reads and every write stay out of this family as well; see
 * apps/host/src/plugins/plugin-market-reads.ts.
 */
export const PLUGIN_MARKET_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'plugin-market:author-usage', params: [pluginId],
    result: nullable(json) },
  { ...read, channel: 'plugin-market:git-preflight', params: [],
    result: object({ ok: boolean, version: nullable(text) }) },
];
