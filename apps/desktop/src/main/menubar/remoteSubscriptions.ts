import { isProviderSharePeer, isSharedTaskPeer } from '@cindy/device-link';
import { remoteProviderDisableKey, isProviderDisabled } from '@cindy/model-providers';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { PROVIDER_ACCOUNT_USAGE_AGENTS, parseKimiAccountUsageResult, parseZhipuAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { kimiSource, zhipuSource } from './collect.js';
/**
 * Subscription accounts on the user's other computers, for the menu bar.
 *
 * The same reach as the model picker's remote providers: computers on this account that are
 * online, accept remote control and are not phones, and on them only the connections opened
 * with "allow remote invocation". Each account is read through the same device-link usage
 * channels the remote session chip uses, over a background link that does not put the other
 * computer under control. Responses are data from another machine: anything malformed drops
 * that one account. Deciding which of these duplicate an account already listed is left to
 * `distinctRemoteSubscriptions`.
 *
 * A computer that goes offline (or one account that fails to read) keeps its last reading for a
 * while, marked with when it was seen, instead of disappearing: `retainRemoteSubscriptions`.
 */

import { parseGhostHarnessUsage } from '@cindy/plugin-protocol';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import type { ClaudeSubscriptionUsageSnapshot, XaiSubscriptionUsageSnapshot } from '@cindy/maker-shared/subscription-usage';
import { sanitizeSubscriptionCapacityEstimates } from '@cindy/maker-shared/subscription-capacity';
import { parseOpenCodeGoAccountUsageResult } from '../../shared/providerAccountUsage.js';

import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import {
  PLUGIN_ENGINES_INVOKE,
  parseOfferedPluginEngines,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { providerUsageReaderSource, providerWeeklyQuotaSource, routingPlanReaders } from '../../shared/providerQuotaSource.js';
import { DEFAULT_ACCOUNT_USAGE_SCOPE, SUBSCRIPTION_ACCOUNTS_CHANNEL, isSubscriptionProvider, type SubscriptionPoolView } from '../../shared/subscriptionAccounts.js';
import { readDeviceProviderViews } from '../remote-agent/controller/deviceCatalog.js';
import { mayServeBackgroundRead } from '../usage/peerUsageSync.js';
import type { CodexAccountUsagePayload } from '../usageBroadcaster.js';
import {
  claudeSource,
  codexSource,
  opencodeGoSource,
  pluginEnginePoolRoutingAccounts,
  pluginEnginePoolSources,
  pluginEngineSource,
  subscriptionPoolRoutingAccounts,
  subscriptionPoolSources,
  xaiSource,
} from './collect.js';
import type { MenubarRemoteDevice, MenubarSubscriptionInput, QuotaRoutingPoolSummary } from './snapshot.js';

const MOBILE_PLATFORMS = new Set(['ios', 'android']);
const DEVICE_FANOUT = 3;
/** How long an unreachable computer's accounts stay listed with their last reading. */
export const REMOTE_RETAIN_MS = 3 * 24 * 60 * 60_000;

type InvokeResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export interface RemoteSubscriptionDeps {
  nowMs: number;
  listDevices(): Promise<{ devices: DeviceLinkDeviceView[] }>;
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<InvokeResult>;
  onError?(scope: string, error: unknown): void;
}

/** A computer whose accounts the user lets this one read, whether or not it is online now. */
function isQuotaPeer(device: DeviceLinkDeviceView): boolean {
  return !device.isSelf && !isProviderSharePeer(device.deviceId) && !isSharedTaskPeer(device.deviceId)
    && device.remoteControlEnabled && device.controlEnabled && !MOBILE_PLATFORMS.has(device.platform ?? '');
}

/** Same admission as the picker's other-computer providers and the cross-device usage sync. */
export function isRemoteQuotaDevice(device: DeviceLinkDeviceView): boolean {
  return isQuotaPeer(device) && device.online && mayServeBackgroundRead(device.appVersion);
}

export interface RemoteSubscriptionRead {
  sources: MenubarSubscriptionInput[];
  /** Per-account pool health/quota summaries on reachable peers (for Smart Routing, never rendered directly). */
  pools?: QuotaRoutingPoolSummary[];
  /** Computers that could not be read now (offline, or their account list failed). */
  unreachable: Set<string>;
  /** Accounts listed by a reachable computer whose own reading failed. */
  failed: Set<string>;
  /** An online computer or account failed to read; worth trying again soon. */
  incomplete: boolean;
}

/** A remote account as last read, kept for `retainRemoteSubscriptions`. */
export interface RemoteSeen {
  source: MenubarSubscriptionInput;
  seenAtMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Builtin accounts keep the legacy call shape; a named account passes its provider id and must
 * be echoed back, so an older computer that ignores the argument cannot lend the builtin
 * account's numbers to it.
 */
async function readUsage(
  deps: RemoteSubscriptionDeps,
  deviceId: string,
  channel: string,
  baseArgs: unknown[],
  providerId: string,
  defaultProviderId: string,
): Promise<Record<string, unknown> | null> {
  const scoped = providerId !== defaultProviderId;
  const response = await deps.invoke(deviceId, channel, scoped ? [...baseArgs, providerId] : baseArgs);
  if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
  const value = response.result;
  if (!isRecord(value)) return null;
  if (scoped && value.providerId !== providerId) return null;
  return value;
}

const MAX_REMOTE_COOLING_HORIZON_MS = 365 * 86_400_000;

function isAllowedCoolingScope(scope: string): boolean {
  return scope === '' || scope.startsWith('claude:') || scope.startsWith('model:');
}

function sanitizeCoolingScopes(raw: unknown, nowMs: number): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const maxUntil = nowMs + MAX_REMOTE_COOLING_HORIZON_MS;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [scope, until] of Object.entries(raw)) {
    if (count >= 64) break;
    if (
      scope.length <= 256
      && isAllowedCoolingScope(scope)
      && typeof until === 'number'
      && Number.isFinite(until)
      && until > 0
      && until <= maxUntil
    ) {
      out[scope] = until;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function parsePool(pool: unknown, providerId: string, nowMs: number): SubscriptionPoolView {
  if (!isRecord(pool) || pool.providerId !== providerId || typeof pool.configured !== 'boolean' ||
      !Array.isArray(pool.accounts) || !pool.accounts.every(account =>
        isRecord(account) && typeof account.id === 'string' && account.id.length > 0 &&
        typeof account.paused === 'boolean' && typeof account.running === 'number' &&
        ['ready', 'limited', 'signed-out', 'unavailable'].includes(String(account.status)))) {
    throw new Error('Invalid subscription pool response');
  }
  const typed = pool as unknown as SubscriptionPoolView;
  return {
    ...typed,
    accounts: typed.accounts.map((account) => {
      const rawAccount = account as unknown as Record<string, unknown>;
      const coolingScopes = sanitizeCoolingScopes(rawAccount.coolingScopes, nowMs);
      const capacity = sanitizeSubscriptionCapacityEstimates(rawAccount.capacity);
      const next: typeof account = { ...account };
      if (coolingScopes) {
        next.coolingScopes = coolingScopes;
      } else if ('coolingScopes' in next) {
        delete next.coolingScopes;
      }
      if (capacity) {
        next.capacity = capacity;
      } else if ('capacity' in next) {
        delete next.capacity;
      }
      return next;
    }),
  };
}

async function readAccount(
  deps: RemoteSubscriptionDeps,
  device: MenubarRemoteDevice,
  provider: ProviderView,
  pools: QuotaRoutingPoolSummary[],
  failed: string[],
): Promise<MenubarSubscriptionInput[] | null> {
  if (isSubscriptionProvider(provider.id) || provider.subscriptionPool || provider.subscriptionAccountPool) {
    const response = await deps.invoke(device.id, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{ action: 'read', providerId: provider.id }]);
    if (response.ok) {
      const pool = parsePool(response.result, provider.id, deps.nowMs);
      if (pool.configured) {
        pools.push({
          deviceId: device.id,
          providerId: provider.id,
          accounts: subscriptionPoolRoutingAccounts(provider, pool, deps.nowMs),
        });
        return subscriptionPoolSources(provider, pool, deps.nowMs)
          .map(source => ({ ...source, id: `remote:${device.id}:${source.id}`, device, consuming: false }));
      }
    } else if (response.error.code !== 'CHANNEL_NOT_ALLOWED') {
      throw Object.assign(new Error(response.error.message), { code: response.error.code });
    }
  }
  const kind = providerUsageReaderSource(provider);
  type PeerPlanQuery = { plan: 'kimi' | 'opencode-go'; agent?: AgentKind };
  const plans = PROVIDER_ACCOUNT_USAGE_AGENTS.flatMap<PeerPlanQuery>(agent => {
    if (routingPlanReaders.kimi(provider, agent)) return [{ plan: 'kimi', agent }];
    if (routingPlanReaders['opencode-go'](provider, agent)) return [{ plan: 'opencode-go', agent }];
    return [];
  });
  if (plans.length || kind === 'kimi' || kind === 'opencode-go') {
    // Legacy catalogs can identify a product without identifying an engine. Keep that
    // reading for display, but do not attach it to an engine's routing facts.
    const queries: PeerPlanQuery[] = plans.length
      ? plans : kind === 'kimi' || kind === 'opencode-go' ? [{ plan: kind }] : [];
    const readings = await Promise.all(queries.map(async ({ plan, agent }) => {
      const key = agent ? ['remote-plan', device.id, agent, provider.id].join(':') : ['remote', device.id, provider.id].join(':');
      const channel = plan === 'kimi' ? 'maker:usage:kimi-coding' : 'maker:usage:opencode-go';
      try {
        const response = await deps.invoke(device.id, channel, [{ providerId: provider.id, ...(agent ? { agent } : {}) }]);
        if (!response.ok) {
          if (response.error.code === 'CHANNEL_NOT_ALLOWED' || response.error.code === 'PERMISSION_DENIED') return null;
          throw new Error(response.error.message);
        }
        const result = plan === 'kimi' ? parseKimiAccountUsageResult(response.result) : parseOpenCodeGoAccountUsageResult(response.result);
        if (result.status !== 'ready' || result.stale) return null;
        const source = plan === 'kimi' ? kimiSource(provider, result, deps.nowMs) : opencodeGoSource(provider, result, deps.nowMs);
        return { ...source, device, id: key, ...(agent ? { routingAgent: agent } : {}) };
      } catch (error) {
        deps.onError?.(key, error);
        failed.push(key);
        return null;
      }
    }));
    return readings.filter(source => source !== null);
  }
  let source: MenubarSubscriptionInput | null = null;
  let routingAgent: AgentKind | undefined;
  if (kind === 'codex') {
    const payload = await readUsage(deps, device.id, 'maker:usage:account', provider.id === 'openai'
      ? ['codex', 'openai', DEFAULT_ACCOUNT_USAGE_SCOPE] : ['codex'], provider.id, 'openai');
    source = payload ? codexSource(provider, payload as unknown as CodexAccountUsagePayload, deps.nowMs) : null;
  } else if (kind === 'claude') {
    const payload = await readUsage(deps, device.id, 'maker:usage:claude-subscription', provider.id === 'anthropic'
      ? ['anthropic', false, DEFAULT_ACCOUNT_USAGE_SCOPE] : [], provider.id, 'anthropic');
    source = payload ? claudeSource(provider, payload as unknown as ClaudeSubscriptionUsageSnapshot, deps.nowMs) : null;
  } else if (kind === 'xai') {
    const payload = await readUsage(deps, device.id, 'maker:usage:xai-subscription', [], provider.id, 'xai');
    source = payload ? xaiSource(provider, payload as unknown as XaiSubscriptionUsageSnapshot, deps.nowMs) : null;
  } else if (offersZhipuQuota(provider)) {
    // This legacy RPC does not accept an engine. Only an unambiguous catalog entry
    // can use the response for routing.
    const agents = PROVIDER_ACCOUNT_USAGE_AGENTS.filter(agent => routingPlanReaders.zhipu(provider, agent));
    routingAgent = agents.length === 1 ? agents[0] : undefined;
    const response = await deps.invoke(device.id, 'maker:usage:zhipu-coding-plan', [{ providerId: provider.id }]);
    if (!response.ok) return response.error.code === 'CHANNEL_NOT_ALLOWED' ? [] : null;
    const result = parseZhipuAccountUsageResult(response.result);
    if (result.status === 'unsupported') return [];
    if (result.status !== 'ready' || result.stale) return null;
    source = zhipuSource(provider, result);

  }
  if (!source) return null;
  return [{ ...source, id: `remote:${device.id}:${provider.id}`, device, ...(routingAgent ? { routingAgent } : {}) }];
}

async function readRemotePluginEngineList(
  deps: RemoteSubscriptionDeps,
  deviceId: string,
): Promise<{ ok: true; engines: PluginEngineView[] } | { ok: false }> {
  try {
    const response = await deps.invoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, []);
    if (!response.ok) {
      if (response.error.code === 'CHANNEL_NOT_ALLOWED') return { ok: true, engines: [] };
      deps.onError?.(`remote:${deviceId}:plugin-engines`, new Error(response.error.message));
      return { ok: false };
    }
    return {
      ok: true,
      engines: parseOfferedPluginEngines(response.result).filter((engine) => engine.reportsUsage === true && !engine.accountProviderOf && !engine.key.includes('~')),
    };
  } catch (error) {
    deps.onError?.(`remote:${deviceId}:plugin-engines`, error);
    return { ok: false };
  }
}

function offersZhipuQuota(provider: ProviderView): boolean {
  return 'zhipuCodingPlanUsage' in provider && provider.zhipuCodingPlanUsage === true;
}

/** Null when the computer's account list could not be read. */
async function readDevice(
  deps: RemoteSubscriptionDeps,
  view: DeviceLinkDeviceView,
): Promise<{ sources: MenubarSubscriptionInput[]; pools: QuotaRoutingPoolSummary[]; failed: string[] } | null> {
  const device: MenubarRemoteDevice = { id: view.deviceId, name: view.name };
  let providers: ProviderView[];
  try {
    providers = await readDeviceProviderViews(deps.invoke, device.id);
  } catch (error) {
    deps.onError?.(`remote:${device.id}:providers`, error);
    return null;
  }
  const pluginList = await readRemotePluginEngineList(deps, device.id);
  const pluginEngines = pluginList.ok ? pluginList.engines : [];
  const accounts = providers.filter((provider) => provider.connected && !provider.suspended && !provider.removed && !provider.subscriptionPoolAlias &&
    (isSubscriptionProvider(provider.id) || !!provider.subscriptionPool || !!provider.subscriptionAccountPool || providerWeeklyQuotaSource(provider) || offersZhipuQuota(provider)));
  const failed: string[] = [];
  const pools: QuotaRoutingPoolSummary[] = [];
  if (!pluginList.ok) failed.push(`remote:${device.id}:plugin-engines`);
  const [read, pluginRead] = await Promise.all([
    Promise.all(
      accounts.map(async (provider) => {
        const key = `remote:${device.id}:${provider.id}`;
        try {
          const source = await readAccount(deps, device, provider, pools, failed);
          // Still listed but no usable reading (empty or failed response): keep its last reading too.
          if (!source) failed.push(key);
          return source;
        } catch (error) {
          deps.onError?.(key, error);
          failed.push(key);
          return null;
        }
      }),
    ),
    Promise.all(
      pluginEngines.map(async (engine): Promise<MenubarSubscriptionInput[]> => {
        const key = `remote:${device.id}:${engine.providerId}`;
        try {
          if (engine.accounts?.methods.length) {
            const response = await deps.invoke(device.id, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{ action: 'read', providerId: engine.providerId }]);
            if (!response.ok) {
              if (response.error.code === 'CHANNEL_NOT_ALLOWED' || response.error.code === 'PERMISSION_DENIED') return [];
              throw new Error(response.error.message);
            }
            const pool = parsePool(response.result, engine.providerId, deps.nowMs);
            pools.push({
              deviceId: device.id,
              providerId: engine.providerId,
              accounts: pluginEnginePoolRoutingAccounts(engine, pool, deps.nowMs, device.id),
            });
            return pluginEnginePoolSources(engine, pool, deps.nowMs, device.id)
              .map(source => ({ ...source, id: `remote:${device.id}:${source.id}`, device, consuming: false }));
          }
          const response = await deps.invoke(device.id, PLUGIN_ENGINES_INVOKE.USAGE, [engine.key]);
          if (!response.ok) {
            if (response.error.code === 'CHANNEL_NOT_ALLOWED') return [];
            throw Object.assign(new Error(response.error.message), { code: response.error.code });
          }
          const usage = parseGhostHarnessUsage(response.result);
          if (!usage) return [];
          return [{
            ...pluginEngineSource(engine, usage, deps.nowMs, device.id),
            id: key,
            device,
          }];
        } catch (error) {
          deps.onError?.(key, error);
          failed.push(key);
          return [];
        }
      }),
    ),
  ]);
  return {
    sources: [...read.flatMap((source) => source ?? []), ...pluginRead.flat()],
    pools,
    failed,
  };
}

export async function readRemoteSubscriptions(deps: RemoteSubscriptionDeps): Promise<RemoteSubscriptionRead> {
  const { devices } = await deps.listDevices();
  const result: RemoteSubscriptionRead = { sources: [], pools: [], unreachable: new Set(), failed: new Set(), incomplete: false };
  for (const device of devices) {
    if (isQuotaPeer(device) && !device.online) result.unreachable.add(device.deviceId);
  }
  const targets = devices.filter(isRemoteQuotaDevice);
  for (let offset = 0; offset < targets.length; offset += DEVICE_FANOUT) {
    const slice = targets.slice(offset, offset + DEVICE_FANOUT);
    const batch = await Promise.all(slice.map((device) => readDevice(deps, device)));
    batch.forEach((read, index) => {
      if (!read) {
        result.unreachable.add(slice[index]!.deviceId);
        result.incomplete = true;
        return;
      }
      result.sources.push(...read.sources);
      result.pools!.push(...read.pools);
      for (const id of read.failed) result.failed.add(id);
      if (read.failed.length > 0) result.incomplete = true;
    });
  }
  return result;
}

/**
 * Fresh readings replace what was seen before; an unreachable computer's accounts (and a single
 * account that failed) keep their last reading for `REMOTE_RETAIN_MS`, marked with when it was
 * seen. A window whose reset has passed since then is shown as refilled. Accounts a reachable
 * computer no longer lists, and computers that left the list or stopped allowing access, drop.
 */
export function retainRemoteSubscriptions(
  previous: ReadonlyMap<string, RemoteSeen>,
  read: RemoteSubscriptionRead,
  nowMs: number,
): { sources: MenubarSubscriptionInput[]; seen: Map<string, RemoteSeen>; pools: QuotaRoutingPoolSummary[] } {
  const seen = new Map<string, RemoteSeen>();
  const sources: MenubarSubscriptionInput[] = [];
  const access = readModelDisableOverrides();
  const stopped = (source: MenubarSubscriptionInput) => !!source.device && !!source.providerId
    && isProviderDisabled(access, remoteProviderDisableKey(source.device.id, source.providerId));
  const pools = (read.pools ?? []).filter((pool) =>
    !pool.deviceId || !isProviderDisabled(access, remoteProviderDisableKey(pool.deviceId, pool.providerId)));
  for (const source of read.sources) {
    if (stopped(source)) continue;
    seen.set(source.id, { source, seenAtMs: nowMs });
    sources.push(source);
  }
  for (const [id, entry] of previous) {
    if (stopped(entry.source) || seen.has(id) || nowMs - entry.seenAtMs >= REMOTE_RETAIN_MS) continue;
    const deviceId = entry.source.device?.id;
    const poolFailed = entry.source.pooled && deviceId && read.failed.has(`remote:${deviceId}:${entry.source.providerId}`);
    const pluginListFailed = entry.source.family === 'plugin' && !!deviceId && read.failed.has(`remote:${deviceId}:plugin-engines`);
    if (!(deviceId && read.unreachable.has(deviceId)) && !read.failed.has(id) && !poolFailed && !pluginListFailed) continue;
    seen.set(id, entry);
    sources.push({
      ...entry.source,
      windows: entry.source.family === 'zhipu' ? entry.source.windows : entry.source.windows.map((window) =>
        window.resetsAtMs !== null && window.resetsAtMs <= nowMs ? { ...window, usedPercent: 0, resetsAtMs: null } : window,
      ),
      lastSeenAtMs: entry.seenAtMs,
    });
  }
  return { sources, seen, pools };
}
