import type { MarketSource, MarketSourceSummary } from '../../../desktop/src/shared/pluginMarket.js';
import { bindMarketReadSources, type MarketReadSources } from '../agent/m7/marketReadSources.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureMarketRead: () => MarketReadSources;
  }
}

export const wave4MarketFamily = {
  family: 'wave4-market',
  ports: { captureMarketRead: 'lazy' },
  resultFields: {
    'plugin-market:list-sources': {
      'result[]': {
        name: 'required', source: 'required', addedAt: 'required', lastSyncedAt: 'required', lastRevision: 'required',
        pluginCount: 'required', skippedCount: 'required', unreadableCount: 'required', status: 'required', errorCode: 'required',
      } satisfies ResultFields<MarketSourceSummary>,
      'result[].source|0': {
        type: 'required', url: 'required', ref: 'optional', sparsePaths: 'required',
      } satisfies ResultFields<Extract<MarketSource, { type: 'git' }>>,
      'result[].source|1': { type: 'required', path: 'required' } satisfies ResultFields<Extract<MarketSource, { type: 'local' }>>,
    },
  },
  bind(ctx) {
    const reads = bindMarketReadSources(() => ctx.captureMarketRead());
    return {
      'plugin-market:list-sources': (args, request) => {
        getHostDocumentLifetime(request);
        return reads['plugin-market:list-sources'](args, request);
      },
    };
  },
} satisfies HostFamilyAssembly;
