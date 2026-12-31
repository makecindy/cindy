import { readGhostCindyInflightLimit } from '../../../desktop/src/main/cindy-brain/cindyPrefsStore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { ModelAccessStatus } from '../../../desktop/src/shared/modelAccess.js';
import type { GatewayMediaServices } from '../agent/wave4/modelServicesCore.js';
import { hostOutbound } from '../outbound.mjs';
import type { HostPluginCindySearchPorts } from '../plugins/pluginCindySearchCore.js';

export interface HostPluginCindySearchSources {
  gatewayMedia(): Pick<GatewayMediaServices, 'captureGateway'> | null | undefined;
  modelAccess(): { gateway: { credential: string; endpoint: string }; sync: { getStatus(): ModelAccessStatus } } | null;
  holdGeneration(): number;
  assertWritable(): void;
  fetch?: typeof fetch;
}

export function createHostPluginCindySearchPorts(
  sources: HostPluginCindySearchSources,
): Omit<HostPluginCindySearchPorts, 'claims'> {
  const log = createLogger('host-plugin-search');
  return {
    gateway() {
      try {
        return sources.gatewayMedia()?.captureGateway() ?? null;
      } catch {
        log.warn('plugin search could not capture the Cindy gateway');
        return null;
      }
    },
    fetch: sources.fetch ?? ((input, init) => hostOutbound.outboundFetch(input, init)),
    captureWriter() {
      sources.assertWritable();
      const hold = sources.holdGeneration();
      return () => {
        sources.assertWritable();
        if (sources.holdGeneration() !== hold) throw new Error('the Host profile was held during the plugin search');
      };
    },
    modelAccess: {
      ready() {
        const access = sources.modelAccess();
        return Boolean(access?.gateway.credential && access.gateway.endpoint);
      },
      transient() {
        const state = sources.modelAccess()?.sync.getStatus().state;
        return state === 'syncing' || state === 'failed';
      },
    },
    inflightLimit: ghostId => readGhostCindyInflightLimit(ghostId),
    log,
  };
}
