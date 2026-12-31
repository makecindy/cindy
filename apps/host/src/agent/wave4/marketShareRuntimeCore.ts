import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { getActiveAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { pluginMarketIpcError } from '../../../../desktop/src/main/plugin-market/ipcError.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { LocalPluginShareBinding, ShareOptions } from '../../../../desktop/src/shared/share.js';
import type { RequestDocumentScope } from '../../assembly/request-document.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { hostPackageRegion } from '../../auth/region-policy.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createHostMarketServiceOwner } from '../../plugins/marketServiceOwner.js';
import { registerMarketShareOwner } from '../m7/marketShareOwner.js';
import type { createAccountMarketOwnerBridge } from './accountMarketOwnerBridge.js';
import { createMarketShareSessions } from './marketShareSessions.js';

export const MARKET_SHARE_CHANNELS = [
  'plugin-market:public-share-preview',
  'plugin-market:local-share-detail',
  'plugin-market:prepare-local-share',
  'plugin-market:prepare-share',
  'plugin-market:release-local-share',
] as const;

export type MarketShareChannel = typeof MARKET_SHARE_CHANNELS[number];

const MARKET_SHARE_CHANNEL_SET = new Set<string>(MARKET_SHARE_CHANNELS);

export function isMarketShareChannel(channel: string): channel is MarketShareChannel {
  return MARKET_SHARE_CHANNEL_SET.has(channel);
}

type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type MarketPorts = Parameters<typeof createHostMarketServiceOwner>[0];
type ShareAccount = Pick<ReturnType<typeof createAccountMarketOwnerBridge>, 'registerShare'>;

export interface MarketShareRuntimePorts {
  profileDir: string;
  market: MarketPorts;
  account?: () => ShareAccount;
  admission: () => Lease;
  profileHoldGeneration: () => number;
  assertWritable: () => void;
  scope: (request: HostIpcHandlerContext) => (RequestDocumentScope & { assertBeforeCommit(): void }) | null;
  tempRoot?: () => string;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original market sharing service unavailable');
}

export function createMarketShareRuntimeCore(ports: MarketShareRuntimePorts) {
  const { market } = ports;
  const profile = realpathSync.native(ports.profileDir);
  const tempRoot = realpathSync.native((ports.tempRoot ?? tmpdir)());
  const region = hostPackageRegion();

  function endpoints() {
    const realm = market.account.realm === 'cn' || market.account.realm === 'global' ? market.account.realm : region;
    const overrideDir = process.env.CINDY_HOST_ENDPOINT_DIR?.trim() || market.layout.configDir;
    const urls = readAuthEndpoints(realm, overrideDir);
    return {
      plugin: urls.pluginApiBaseUrl ?? '',
      share: urls.shareBaseUrl ?? '',
      realm,
      region,
      membership: market.accountUser?.membershipKind ?? 'local',
    };
  }

  const sessions = createMarketShareSessions({
    account: {
      registerShare(sources, registration) {
        const session = getActiveAppSession();
        if (session.mode === 'cloud') {
          if (!ports.account) unavailable();
          return ports.account().registerShare(sources, registration);
        }
        if (session.mode !== 'local' || market.account.authenticated || market.accountUser || market.currentSessionToken) {
          unavailable();
        }
        const lease = ports.admission();
        if (lease.profile !== profile || realpathSync.native(ports.profileDir) !== profile) unavailable();
        const delivery = {
          profile,
          assertCurrent() {
            if (ports.admission() !== lease || realpathSync.native(ports.profileDir) !== profile) unavailable();
            (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
          },
        };
        const assertLocal = () => {
          registration.assertCurrent();
          delivery.assertCurrent();
          const live = getActiveAppSession();
          if (live.mode !== 'local' || live.dataOwnerId !== session.dataOwnerId || live.generation !== session.generation ||
              market.account.authenticated || market.accountUser || market.currentSessionToken) {
            unavailable();
          }
        };
        return registerMarketShareOwner({
          ...sources,
          admission: { profile, current: () => delivery },
          token: () => null,
          refresh: async () => false,
          profileHoldGeneration: ports.profileHoldGeneration,
          assertWritable() {
            assertLocal();
            ports.assertWritable();
            lease.assertCurrent();
          },
        }, {
          ...registration,
          assertCurrent: assertLocal,
        });
      },
    },
    sources: {
      manager: () => market.plugins?.manager ?? unavailable(),
      tempRoot,
      packaged: market.layout.packaged,
      version: market.layout.version,
      endpoints,
      request: market.serverApi,
    },
    scope: ports.scope,
  });

  return {
    async invoke(channel: MarketShareChannel, request: HostIpcHandlerContext, args: readonly unknown[]): Promise<unknown> {
      switch (channel) {
        case 'plugin-market:prepare-share':
          return sessions['plugin-market:prepare-share'](
            request,
            args[0] as string,
            args[1] as ShareOptions | undefined,
          );
        case 'plugin-market:public-share-preview':
          return sessions['plugin-market:public-share-preview'](request, args[0] as string)
            .catch(() => throwIpcError('SHARE_READ_FAILED', 'Could not read public plugin share'));
        case 'plugin-market:local-share-detail':
          try {
            return await sessions['plugin-market:local-share-detail'](request, args[0] as string);
          } catch (error) {
            const mapped = pluginMarketIpcError(error);
            if (mapped) throw mapped;
            throwIpcError('SHARE_READ_FAILED', 'Could not read local plugin share');
          }
        case 'plugin-market:prepare-local-share':
          return sessions['plugin-market:prepare-local-share'](
            request,
            args[0] as string,
            args[1] as string,
            args[2] as ShareOptions,
            args[3] as LocalPluginShareBinding,
            args[4] as boolean,
          );
        case 'plugin-market:release-local-share':
          return sessions['plugin-market:release-local-share'](request, args[0] as string);
      }
    },
    close: () => sessions.close(),
  };
}
