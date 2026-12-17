import type { AuthState, Maker } from '@cindy/maker-core';
import { isProviderDisabled, type CatalogModel } from '@cindy/model-providers';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { setAnthropicDiscoveredModels, setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { mapCodexAppServerModelsToCatalog } from '../../../desktop/src/main/maker-host/codexModelMapping.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { mapAnthropicSdkModels } from '../../../desktop/src/main/maker-host/model-discovery/anthropicSdkModelsCore.js';
import { captureNativeProviderAuthorizationGeneration } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';

const log = createLogger('host-native-model-discovery');
const engines = { openai: 'codex', anthropic: 'claude-code' } as const;
type Provider = keyof typeof engines;

interface DiscoveryPorts {
  maker: Pick<Maker, 'refreshAgentLocalModels'>;
  auth: Partial<Record<Provider, () => Promise<AuthState>>>;
  current(): boolean;
  holdGeneration(): number;
  changed(): void;
  enabled?(id: Provider): boolean;
  authorization?(id: Provider): string | null;
}

export function createHostNativeModelDiscovery(ports: DiscoveryPorts) {
  const authorization = ports.authorization ?? captureNativeProviderAuthorizationGeneration;
  const enabled = ports.enabled ?? (id => !isProviderDisabled(readModelDisableOverrides(), id));
  const pending = new Map<Provider, { controller: AbortController; generation: number; done: Promise<void> }>();
  let closed = false;
  let resumedGeneration: number | undefined;

  function cancel(id: Provider) {
    pending.get(id)?.controller.abort();
    pending.delete(id);
  }

  function clear(id: Provider) {
    cancel(id);
    if (id === 'openai') setDiscoveredCodexModels([]);
    else setAnthropicDiscoveredModels([]);
  }

  async function probe(id: Provider, generation: number, signal: AbortSignal) {
    const current = () => !closed && !signal.aborted && ports.current() && generation === ports.holdGeneration();
    try {
      const readAuth = ports.auth[id];
      if (!readAuth || !current() || !enabled(id)) return;
      const state = await readAuth();
      if (!current() || !state.authenticated || state.authSource !== 'oauth' || state.recoveryRequiredReason) return;
      const binding = authorization(id);
      if (!binding || !enabled(id)) return;
      const assertCurrent = () => {
        if (!current()) throw new Error('Native model discovery superseded');
      };
      let models: CatalogModel[] = [];
      const ok = await ports.maker.refreshAgentLocalModels(engines[id], {
        credentialMode: 'oauth-bearer', signal, assertCurrent, assertDeliveryCurrent: assertCurrent,
        ...(id === 'openai' ? {
          onModelsListed: async rows => { models = mapCodexAppServerModelsToCatalog(rows); },
        } : {
          onSupportedModels: rows => { models = mapAnthropicSdkModels(rows).map(entry => entry.model); },
        }),
      });
      if (!ok || !models.length || !current() || !enabled(id) || binding !== authorization(id)) return;
      if (id === 'openai') setDiscoveredCodexModels(models, { source: 'list' });
      else setAnthropicDiscoveredModels(models);
      ports.changed();
    } catch {
      if (current()) log.warn('Native model discovery failed', { providerId: id });
    }
  }

  function refresh(id: Provider): Promise<void> {
    if (closed || !ports.current()) return Promise.resolve();
    const generation = ports.holdGeneration();
    const previous = pending.get(id);
    if (previous?.generation === generation) return previous.done;
    previous?.controller.abort();
    const controller = new AbortController();
    const done = probe(id, generation, controller.signal).finally(() => {
      if (pending.get(id)?.controller === controller) pending.delete(id);
    });
    pending.set(id, { controller, generation, done });
    return done;
  }

  return {
    refresh,
    resume() {
      if (closed || !ports.current() || resumedGeneration === ports.holdGeneration()) return;
      resumedGeneration = ports.holdGeneration();
      void refresh('openai');
      void refresh('anthropic');
    },
    authChanged(id: Provider, authenticated: boolean, liveModelsApplied = false) {
      if (closed) return;
      if (authenticated && liveModelsApplied) return cancel(id);
      clear(id);
      if (authenticated) void refresh(id);
    },
    close() {
      if (closed) return;
      closed = true;
      clear('openai');
      clear('anthropic');
    },
  };
}
