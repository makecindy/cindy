import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true }) as const;
const enumText = (...values: string[]) => ({ type: 'string', enum: values }) as const;

const exactCount = object({ state: enumText('exact'), value: text });
const deviceCount = (...hiddenStates: string[]) => ({
  type: 'oneOf', variants: [exactCount, object({ state: enumText(...hiddenStates) })],
}) as const;
const deviceCounts = (count: HostIpcSchema) => ({
  total: count,
  byKind: object({
    tool: count, execution: count, 'main-view': count, panel: count, 'task-view': count,
    'card-action': count, 'control-point': count, 'engine-turn': count,
  }),
});
const authorUsage = object({
  schemaVersion: { type: 'number', integer: true },
  timeZone: enumText('UTC'),
  asOf: text,
  days: { type: 'array', maxItems: 7, items: object({
    date: text, ...deviceCounts(deviceCount('unavailable', 'suppressed', 'below_minimum')),
  }) },
  dailyAverage: object(deviceCounts(deviceCount('unavailable', 'suppressed'))),
});

const count = { type: 'number', integer: true } as const;
const authorInstallations = object({
  schemaVersion: count,
  metrics: { type: 'array', optional: true, maxItems: 3, items: enumText('installs', 'updates', 'uninstalls') },
  timeZone: enumText('UTC'),
  asOf: text,
  days: { type: 'array', maxItems: 14, items: object({
    date: text, counts: nullable(object({
      installs: nullable(count), updates: nullable(count), uninstalls: nullable(count),
    })),
  }) },
});

const pluginId = bounded(512);
const read = { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer' } as const;

export const PLUGIN_MARKET_IPC: readonly HostIpcEntry[] = [

  { ...read, channel: 'plugin-market:author-installations', params: [pluginId],
    result: nullable(authorInstallations) },
  { ...read, channel: 'plugin-market:author-usage', params: [pluginId],
    result: nullable(authorUsage) },
  { ...read, access: 'write', nativeOnly: true, documentScope: 'connection', channel: 'plugin-market:cached-server-icon',
    params: [object({ sha256: bounded(64), variant: enumText('thumb', 'full'), url: { ...bounded(2048), optional: true, nullable: true },
      fetch: { ...boolean, optional: true } })], result: nullable({ ...text, maxLength: 1_398_150 }) },
  { ...read, contractVersion: 2, nativeOnly: true, channel: 'plugin-market:cancel-official-model-plugins', params: [], result: { type: 'void' } },
  { ...read, channel: 'plugin-market:git-preflight', params: [],
    result: object({ ok: boolean, version: nullable(text) }) },
  { ...read, channel: 'plugin-market:list-update-attention', params: [],
    result: { type: 'array', items: object({
      source: enumText('server', 'custom'),
      pluginId: text,
      releaseKey: text,
      contentKey: text,
      busy: { ...boolean, optional: true },
      sourceUnavailable: { ...boolean, optional: true },
    }) } },
  { ...read, contractVersion: 2, nativeOnly: true, channel: 'plugin-market:official-model-plugins',
    params: [{ ...text, maxLength: 4096, optional: true, nullable: true }],
    result: object({ items: { type: 'array', items: object({
      pluginId: text, ghostId: text, namespace: { ...text, optional: true, nullable: true }, name: text, description: nullable(text),
    }) }, incomplete: { ...boolean, optional: true }, nextCursor: nullable(text),
      officialIds: { type: 'array', items: text }, totalOfficial: nullable({ type: 'number', integer: true }) }) },
];
