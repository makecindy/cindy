import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { pluginMarketIpcError } from '../../../desktop/src/main/plugin-market/ipcError.js';
import type { HostPluginMarketReads } from '../plugins/plugin-market-reads.js';
import type { PluginMarketReadPorts } from '../assembly/plugin-market-ports.js';

import type { createHostOfficialModelPages } from '../plugins/official-model-pages.js';
import type { OfficialModelPluginPage } from '../../../desktop/src/shared/pluginMarket.js';

export interface PluginMarketIpcDeps {
  pluginMarket: {
    reads: HostPluginMarketReads;
    pages: ReturnType<typeof createHostOfficialModelPages>;
    owner: () => { dataOwnerId: string | null; ownerGeneration: number };
    isBoundaryPending: () => boolean;
  };
}

export function pluginMarketIpcBindings(
  { pluginMarket }: PluginMarketIpcDeps,
  ports?: Partial<PluginMarketReadPorts>,
): Record<string, HostIpcBinding> {
  const assertCaller = (ctx: HostIpcHandlerContext): void => {
    const current = pluginMarket.owner();
    if (pluginMarket.isBoundaryPending() || current.dataOwnerId !== ctx.owner.dataOwnerId
      || current.ownerGeneration !== ctx.owner.ownerGeneration) {
      throw createIpcError('PRECONDITION_FAILED', 'The active account changed during the Plugin operation');
    }
  };
  const read = (handler: HostIpcBinding): HostIpcBinding => async (args, ctx) => {
    assertCaller(ctx);
    try {
      return await handler(args, ctx);
    } catch (error) {
      throw pluginMarketIpcError(error) ?? error;
    }
  };
  return {
    'plugin-market:cached-server-icon': read((args, ctx) => {
      const operation = ports?.captureCachedServerIconOperation?.(ctx);
      if (!operation) throw createIpcError('PRECONDITION_FAILED', 'Icon cache unavailable');
      return operation(args);
    }),
    'plugin-market:official-model-plugins': read(([cursor], ctx) => {
      if (cursor === '') throw createIpcError('INVALID_PARAMS', 'Invalid Plugin catalog cursor');
      return pluginMarket.pages.invoke(ctx, false, (cursor ?? null) as string | null);
    }),
    'plugin-market:cancel-official-model-plugins': read((_, ctx) => pluginMarket.pages.invoke(ctx, true, null)),
    'plugin-market:author-usage': read(() => Promise.resolve(null)),
    'plugin-market:author-installations': read(([pluginId], ctx) =>
      pluginMarket.reads.authorUsage(pluginId as string, ctx.signal)),
    'plugin-market:git-preflight': read(() => pluginMarket.reads.gitPreflight()),
    'plugin-market:list-update-attention': read(() => ports?.listUpdateAttention?.() ?? []),
  };
}

type AuthorUsage = NonNullable<Awaited<ReturnType<HostPluginMarketReads['authorUsage']>>>;
type UsageDay = AuthorUsage['days'][number];

const legacyUsageKindFields = {
  tool: 'required', execution: 'required', 'main-view': 'required', panel: 'required',
  'task-view': 'required', 'card-action': 'required', 'control-point': 'required', 'engine-turn': 'required',
} as const;
const legacyDeviceCountFields = (path: string) => Object.fromEntries(
  [path + '.total', ...Object.keys(legacyUsageKindFields).map(kind => path + '.byKind.' + kind)]
    .flatMap(countPath => [
      [countPath + '|0', { state: 'required', value: 'required' }],
      [countPath + '|1', { state: 'required' }],
    ] as const),
);

export const PLUGIN_MARKET_RESULT_FIELDS: HostIpcResultFields = {
  'plugin-market:official-model-plugins': {
    result: { items: 'required', officialIds: 'required', totalOfficial: 'required', incomplete: 'optional',
      nextCursor: 'required' } satisfies ResultFields<OfficialModelPluginPage>,
    'result.items[]': { pluginId: 'required', ghostId: 'required', namespace: 'optional', name: 'required',
      description: 'required' } satisfies ResultFields<OfficialModelPluginPage['items'][number]>,
  },
  'plugin-market:author-usage': {
    result: { schemaVersion: 'required', timeZone: 'required', asOf: 'required', days: 'required', dailyAverage: 'required' },
    'result.days[]': { date: 'required', total: 'required', byKind: 'required' },
    'result.days[].byKind': legacyUsageKindFields,
    ...legacyDeviceCountFields('result.days[]'),
    'result.dailyAverage': { total: 'required', byKind: 'required' },
    'result.dailyAverage.byKind': legacyUsageKindFields,
    ...legacyDeviceCountFields('result.dailyAverage'),
  },
  'plugin-market:author-installations': {
    result: {
      schemaVersion: 'required', timeZone: 'required', asOf: 'required', days: 'required', metrics: 'optional',
    } satisfies ResultFields<AuthorUsage>,
    'result.days[]': { date: 'required', counts: 'required' } satisfies ResultFields<UsageDay>,
    'result.days[].counts': { installs: 'required', updates: 'required', uninstalls: 'required' } satisfies
      ResultFields<NonNullable<UsageDay['counts']>>,
  },
  'plugin-market:git-preflight': {
    result: { ok: 'required', version: 'required' } satisfies
      ResultFields<Awaited<ReturnType<HostPluginMarketReads['gitPreflight']>>>,
  },
  'plugin-market:list-update-attention': {
    'result[]': {
      source: 'required',
      pluginId: 'required',
      releaseKey: 'required',
      contentKey: 'required',
      busy: 'optional',
      sourceUnavailable: 'optional',
    } satisfies ResultFields<ReturnType<PluginMarketReadPorts['listUpdateAttention']>[number]>,
  },
};
