import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { pluginMarketIpcError } from '../../../desktop/src/main/plugin-market/ipcError.js';
import type { HostPluginMarketReads } from '../plugins/plugin-market-reads.js';

export interface PluginMarketIpcDeps {
  pluginMarket: {
    reads: HostPluginMarketReads;
    /** Current owner; the Host fails a read once it no longer matches the caller. */
    owner: () => { dataOwnerId: string | null; ownerGeneration: number };
    isBoundaryPending: () => boolean;
  };
}

export function pluginMarketIpcBindings({ pluginMarket }: PluginMarketIpcDeps): Record<string, HostIpcBinding> {
  const assertCaller = (ctx: HostIpcHandlerContext): void => {
    const current = pluginMarket.owner();
    if (pluginMarket.isBoundaryPending() || current.dataOwnerId !== ctx.owner.dataOwnerId
      || current.ownerGeneration !== ctx.owner.ownerGeneration) {
      throw createIpcError('PRECONDITION_FAILED', 'The active account changed during the Plugin operation');
    }
  };
  /**
   * A failure still has to leave the wire in the shape the desktop proxy knows: the route
   * re-checks the owner after a failure and answers owner_scope_changed, and allowlisted
   * server business codes are converted here exactly as the desktop's registerIpc does.
   */
  const read = (handler: HostIpcBinding): HostIpcBinding => async (args, ctx) => {
    assertCaller(ctx);
    try {
      return await handler(args, ctx);
    } catch (error) {
      throw pluginMarketIpcError(error) ?? error;
    }
  };
  return {
    'plugin-market:author-usage': read(([pluginId], ctx) =>
      pluginMarket.reads.authorUsage(pluginId as string, ctx.signal)),
    'plugin-market:git-preflight': read(() => pluginMarket.reads.gitPreflight()),
  };
}

type AuthorUsage = NonNullable<Awaited<ReturnType<HostPluginMarketReads['authorUsage']>>>;
type UsageDay = AuthorUsage['days'][number];
type UsageAverage = AuthorUsage['dailyAverage'];
type DailyCount = UsageDay['total'];
type AverageCount = UsageAverage['total'];

const usageKindFields = {
  tool: 'required', execution: 'required', 'main-view': 'required', panel: 'required',
  'task-view': 'required', 'card-action': 'required', 'control-point': 'required', 'engine-turn': 'required',
} as const satisfies ResultFields<UsageDay['byKind']> & ResultFields<UsageAverage['byKind']>;
const exactCountFields = { state: 'required', value: 'required' } as const satisfies
  ResultFields<Extract<DailyCount, { state: 'exact' }>> & ResultFields<Extract<AverageCount, { state: 'exact' }>>;
const hiddenCountFields = { state: 'required' } as const satisfies
  ResultFields<Exclude<DailyCount, { state: 'exact' }>> & ResultFields<Exclude<AverageCount, { state: 'exact' }>>;

const deviceCountFields = (path: string) => Object.fromEntries(
  [path + '.total', ...Object.keys(usageKindFields).map(kind => path + '.byKind.' + kind)]
    .flatMap(countPath => [[countPath + '|0', exactCountFields], [countPath + '|1', hiddenCountFields]] as const),
);

export const PLUGIN_MARKET_RESULT_FIELDS: HostIpcResultFields = {
  'plugin-market:author-usage': {
    result: {
      schemaVersion: 'required', timeZone: 'required', asOf: 'required', days: 'required', dailyAverage: 'required',
    } satisfies ResultFields<AuthorUsage>,
    'result.days[]': { date: 'required', total: 'required', byKind: 'required' } satisfies ResultFields<UsageDay>,
    'result.days[].byKind': usageKindFields,
    ...deviceCountFields('result.days[]'),
    'result.dailyAverage': { total: 'required', byKind: 'required' } satisfies ResultFields<UsageAverage>,
    'result.dailyAverage.byKind': usageKindFields,
    ...deviceCountFields('result.dailyAverage'),
  },
  'plugin-market:git-preflight': {
    result: { ok: 'required', version: 'required' } satisfies
      ResultFields<Awaited<ReturnType<HostPluginMarketReads['gitPreflight']>>>,
  },
};
