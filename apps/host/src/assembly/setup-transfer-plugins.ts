import { join } from 'node:path';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { readOnlyMarketSources } from '../../../desktop/src/main/plugin-market/sources/index.js';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.js';
import { marketPackageReads } from '../../../desktop/src/main/plugin-market/stage5MarketShareCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { customMarketReleaseId, parseCustomMarketPluginId } from '../../../desktop/src/shared/pluginMarket.js';
import { createHostMarketAccess, type SetupMarketLifecycle } from '../agent/wave4/marketInstallRuntimeCore.js';
import { hostSetupPluginPorts, type HostSetupPluginPorts, type SetupTransferCustomPlugin } from '../agent/wave4/setupTransferPluginsCore.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { createModelMarketEndpointReader } from '../auth/endpoints.mjs';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { resolveHostRegion } from '../profile-path.mjs';
import type { PluginsServices } from './wiring/plugins.js';
import type { SharedWiringServices } from './wiring/services.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;

export interface SetupTransferPluginServices {
  readonly plugins?: Runtime | null;
  readonly layout?: PluginsServices['layout'];
  readonly account?: SharedWiringServices['account'];
  readonly accountUser?: SharedWiringServices['accountUser'];
  readonly currentSessionToken?: string | null;
  readonly serverApi?: SharedWiringServices['serverApi'];
  readonly admission?: SharedWiringServices['admission'];
  readonly hostLog?: SharedWiringServices['hostLog'];
  readonly hostWriteRefusal?: SharedWiringServices['hostWriteRefusal'];
  readonly taskWriteAdmission?: HostTaskWriteAdmissionDeps;
  readonly setupPluginLifecycle?: (runtime: unknown) => SetupMarketLifecycle | null;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Host plugin service changed during setup migration');
}

export function hostSetupTransferPlugins(s: SetupTransferPluginServices, assertCurrent: () => void): HostSetupPluginPorts | null {
  const { plugins: runtime, admission: lease, layout, account, serverApi, hostLog, taskWriteAdmission } = s;
  if (!runtime?.current() || !lease || !layout || !account || !serverApi || !hostLog || !taskWriteAdmission) return null;
  const lifecycle = s.setupPluginLifecycle?.(runtime);
  if (!lifecycle) return null;
  const owned = captureHostTaskWriteAdmission(taskWriteAdmission);
  const live = () => {
    assertCurrent();
    if (s.plugins !== runtime || s.admission !== lease || !runtime.current()) unavailable();
  };
  const write = () => {
    live();
    owned();
    if (s.hostWriteRefusal?.()) unavailable();
    lease.assertCurrent();
  };
  const signal = new AbortController().signal;
  const readEndpoint = createModelMarketEndpointReader(() => s.account?.realm ?? resolveHostRegion(), layout.configDir);
  let access: ReturnType<typeof createHostMarketAccess> | undefined;
  const market = () => access ??= createHostMarketAccess({
    layout, serverApi, get account() { return s.account ?? account; }, get currentSessionToken() { return s.currentSessionToken ?? null; },
  }, readEndpoint(), () => signal, live, write);
  const custom = async (pluginIds: readonly string[]): Promise<SetupTransferCustomPlugin[]> => {
    const requests = pluginIds.flatMap(pluginId => {
      const ref = parseCustomMarketPluginId(pluginId);
      return ref ? [{ pluginId, ...ref }] : [];
    });
    if (!requests.length) return [];
    live();
    const sources = readOnlyMarketSources(runtime.root('plugin-market'), live, root => marketPackageReads(root, live));
    const found: SetupTransferCustomPlugin[] = [];
    for (const [marketName, entries] of Map.groupBy(requests, entry => entry.marketName)) {
      live();
      try {
        if (!sources.getConfig(marketName)) continue;
        const matched = await sources.withDiscoveredSource(marketName, async ({ result }) => {
          live();
          if (!result.ok) return { ok: false as const, code: result.code };
          const plugins: SetupTransferCustomPlugin[] = [];
          for (const entry of entries) {
            const plugin = result.marketplace.plugins.find(candidate => candidate.ghostId === entry.ghostId);
            if (!plugin) continue;
            plugins.push({ pluginId: entry.pluginId, releaseId: customMarketReleaseId(marketName, plugin.ghostId, plugin.version),
              version: plugin.version, manifest: plugin.manifest });
          }
          return { ok: true as const, plugins };
        });
        if (!matched.ok) {
          hostLog.warn('setup plugin custom source unavailable', { market: marketName, code: matched.code });
          continue;
        }
        found.push(...matched.plugins);
      } catch (error) {
        live();
        hostLog.warn('setup plugin custom source unavailable', { market: marketName, code: isIpcError(error) ? error.code : 'INTERNAL' });
      }
    }
    live();
    return found;
  };
  return hostSetupPluginPorts({
    owner() {
      const { mode } = getActiveAppSession();
      if (mode !== 'cloud' && mode !== 'local') unavailable();
      return { mode, orgSlug: s.accountUser?.orgSlug ?? null };
    },
    resolve: targets => market().api.resolve(targets),
    detail: pluginId => market().api.detail(pluginId, { usage: 'none' }),
    custom,
    roster() {
      live();
      return runtime.manager.listReadOnly();
    },
    sourceNames() {
      live();
      return new MarketSourceStore(join(runtime.root('plugin-market'), 'sources.v1.json')).list({ repair: false }).map(item => item.name);
    },
    addSource: (input, check) => lifecycle.addSource(input, () => { check(); write(); }),
    installMarket: (pluginId, selection, prompt, check) => lifecycle.installMarket(pluginId, selection, prompt, {
      ...market(), signal, assertWritable() { check(); write(); }, assertDelivery() { check(); live(); },
    }),
    setEnabled: (instanceKey, enabled, approval, check) =>
      runtime.setEnabled(instanceKey, enabled, approval, () => { check(); write(); }),
    assess(instanceKey) {
      live();
      return runtime.authorization.assess(instanceKey);
    },
    warn: (message, data) => hostLog.warn(message, data),
  }, live);
}
