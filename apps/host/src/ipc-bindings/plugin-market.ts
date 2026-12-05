import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields } from './index.js';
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

export const PLUGIN_MARKET_RESULT_FIELDS: HostIpcResultFields = {
  'plugin-market:git-preflight': {
    'result': { ok: 'required', version: 'required' },
  },
};
