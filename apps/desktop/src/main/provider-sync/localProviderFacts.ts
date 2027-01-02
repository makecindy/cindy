import { createHash } from 'node:crypto';
import {
  isByokProviderId,
  isLoopbackProviderUrl,
  providerCatalogId,
  type CustomProviderConfig,
  type ProviderView,
} from '@cindy/model-providers';
import {
  isProviderDeviceId,
  isProviderEntryKey,
  type ProviderDeviceStatusCode,
  type ProviderEntryKind,
  type ProviderUseChoice,
} from '@cindy/model-providers/provider-use';
import { isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { isPureHostRoutedPluginEngine, type PluginEngineView } from '../../shared/pluginEngines.js';
import { projectProvider, type SourceProviderFact } from '../setup-migration/snapshot.js';

const BUILTIN_LOGIN_PROVIDER_IDS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'xai']);
const MAX_NAME_LENGTH = 128;
const ENTRY_KEY_DIGEST_LENGTH = 32;
const PLACE_FIELDS = ['baseUrl', 'wireProtocol', 'requestPath', 'modelsUrl'] as const;

export interface LocalProviderFact {
  localId: string;
  kind: ProviderEntryKind;
  name: string;
  family?: string;
  presence: 'here' | 'known';
  use: ProviderUseChoice;
  status: ProviderDeviceStatusCode;
  fingerprint?: string;
  plugin?: { ghostId: string; harnessId: string };
}

export interface LocalProviderInventory {
  providers: readonly ProviderView[];
  customConfigs: readonly CustomProviderConfig[];
  pluginEngines: readonly PluginEngineView[];
  runLocation(providerId: string): string | undefined;
  remoteAllowed(providerId: string): boolean;
}

export function providerNameWithoutEmail(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[^\s<>()[\]{}·|,;:"']+@[^\s<>()[\]{}·|,;:"']+/g, ' ')
    .replace(/[([{<]\s*[)\]}>]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s·|,;:\-–—/]+|[\s·|,;:\-–—/]+$/g, '');
  const kept = cleaned || fallback.trim() || 'Provider';
  return kept.slice(0, MAX_NAME_LENGTH);
}

function useOf(suspended: boolean, runLocation: string | undefined): ProviderUseChoice {
  if (suspended) return { mode: 'off' };
  if (runLocation && runLocation !== 'local' && isProviderDeviceId(runLocation)) return { mode: 'via', via: [runLocation] };
  return { mode: 'direct' };
}

function isLocalModel(provider: ProviderView, config: CustomProviderConfig | undefined): boolean {
  if (isManagedSidecarProviderId(provider.id) || provider.auth.method === 'none') return true;
  const addresses = config
    ? Object.values(config.runtimes).map((runtime) => runtime?.baseUrl)
    : Object.values(provider.routing).map((route) => route?.upstream);
  return addresses.some((address) => isLoopbackProviderUrl(address));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function webAddress(value: string): string | null {
  try {
    const parsed = new URL(value);
    const web = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    return web ? `${parsed.protocol}//${parsed.host}${parsed.pathname}` : null;
  } catch {
    return null;
  }
}

function placeAddress(value: string): string {
  return (webAddress(value) ?? value).replace(/\/+$/, '');
}

function placeField(runtime: Record<string, unknown>, field: (typeof PLACE_FIELDS)[number]): string {
  const raw = runtime[field];
  const value = typeof raw === 'string' ? raw : '';
  return field === 'baseUrl' || field === 'modelsUrl' ? placeAddress(value) : value;
}

export function providerPlaceFingerprint(config: CustomProviderConfig): string | undefined {
  const projected = projectProvider(config as unknown as SourceProviderFact);
  if (projected.auth !== 'apiKey' && projected.auth !== 'oauth') return undefined;
  const runtimes = isRecord(projected.config.runtimes) ? projected.config.runtimes : {};
  const place: string[][] = [];
  for (const agent of Object.keys(runtimes).sort()) {
    const runtime = runtimes[agent];
    if (isRecord(runtime)) place.push([agent, ...PLACE_FIELDS.map((field) => placeField(runtime, field))]);
  }
  if (place.length === 0) return undefined;
  return createHash('sha256').update(`cindy:provider-place:v1\n${JSON.stringify([projected.auth, place])}`).digest('hex');
}

function providerFact(
  provider: ProviderView,
  config: CustomProviderConfig | undefined,
  input: LocalProviderInventory,
): LocalProviderFact | null {
  if (provider.removed || provider.subscriptionPoolAlias) return null;
  if (provider.source === 'organization' || isByokProviderId(provider.id)) return null;

  const pinned = input.runLocation(provider.id);
  const use = useOf(provider.suspended === true, pinned);
  const ready: ProviderDeviceStatusCode = input.remoteAllowed(provider.id) ? 'ready' : 'serving-closed';

  if (provider.source === 'builtin') {
    if (!BUILTIN_LOGIN_PROVIDER_IDS.has(provider.id) || provider.auth.method !== 'oauth') return null;
    return {
      localId: provider.id,
      kind: 'builtin',
      name: providerNameWithoutEmail(provider.name, provider.id),
      family: provider.id,
      presence: provider.connected || use.mode !== 'direct' ? 'here' : 'known',
      use,
      status: provider.connected ? ready : 'needs-login',
    };
  }

  if (provider.auth.method === 'oauth' && (provider.auth.native || provider.subscriptionPool)) {
    const catalogId = providerCatalogId(provider);
    const family = BUILTIN_LOGIN_PROVIDER_IDS.has(catalogId) ? catalogId : undefined;
    return {
      localId: provider.id,
      kind: 'subscription',
      name: providerNameWithoutEmail(provider.name, family ?? 'Subscription'),
      ...(family ? { family } : {}),
      presence: 'here',
      use,
      status: provider.connected ? ready : 'needs-login',
    };
  }

  if (isLocalModel(provider, config)) {
    return {
      localId: provider.id,
      kind: 'local-model',
      name: providerNameWithoutEmail(provider.name, 'Local model'),
      presence: 'here',
      use,
      status: provider.connected ? ready : 'unreachable',
    };
  }

  const fingerprint = config ? providerPlaceFingerprint(config) : undefined;
  return {
    localId: provider.id,
    kind: 'api',
    name: providerNameWithoutEmail(provider.name, 'Provider'),
    presence: 'here',
    use,
    status: provider.connected ? ready : provider.auth.method === 'oauth' ? 'needs-login' : 'needs-key',
    ...(fingerprint ? { fingerprint } : {}),
  };
}

function pluginEngineFact(engine: PluginEngineView, input: LocalProviderInventory): LocalProviderFact | null {
  if (engine.accountProviderOf || isPureHostRoutedPluginEngine(engine)) return null;
  if (!engine.ghostId || !engine.harnessId) return null;
  const suspended = engine.suspended === true;
  const installed = suspended || engine.availability.state !== 'unavailable';
  return {
    localId: engine.providerId,
    kind: 'plugin-engine',
    name: providerNameWithoutEmail(engine.name, 'Plugin engine'),
    presence: 'here',
    use: useOf(suspended, input.runLocation(engine.providerId)),
    status: !installed ? 'not-installed' : engine.remoteUse?.enabled ? 'ready' : 'serving-closed',
    plugin: { ghostId: engine.ghostId, harnessId: engine.harnessId },
  };
}

export function pluginEngineCanServeRemotely(engines: readonly PluginEngineView[], localId: string): boolean {
  return engines.find((engine) => engine.providerId === localId)?.remoteUse?.supported === true;
}

export function buildLocalProviderFacts(input: LocalProviderInventory): LocalProviderFact[] {
  const configs = new Map(input.customConfigs.map((config) => [config.id, config]));
  const facts: LocalProviderFact[] = [];
  const seen = new Set<string>();
  const add = (fact: LocalProviderFact | null) => {
    if (!fact || seen.has(fact.localId)) return;
    seen.add(fact.localId);
    facts.push(fact);
  };
  for (const provider of input.providers) add(providerFact(provider, configs.get(provider.id), input));
  for (const engine of input.pluginEngines) add(pluginEngineFact(engine, input));
  return facts;
}

export interface LocalProviderSources {
  ready(): boolean | Promise<boolean>;
  providers(): Promise<readonly ProviderView[]>;
  customConfigs(): readonly CustomProviderConfig[] | null;
  pluginEngines(): readonly PluginEngineView[];
  runLocation(providerId: string): string | undefined;
  remoteAllowed(providerId: string): boolean;
}

async function readInventory(sources: LocalProviderSources): Promise<LocalProviderInventory | null> {
  if (!(await sources.ready())) return null;
  const providers = await sources.providers();
  const customConfigs = sources.customConfigs();
  if (!customConfigs) return null;
  return {
    providers,
    customConfigs,
    pluginEngines: sources.pluginEngines(),
    runLocation: (providerId) => sources.runLocation(providerId),
    remoteAllowed: (providerId) => sources.remoteAllowed(providerId),
  };
}

function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
}

export function createLocalProviderReader(
  sources: LocalProviderSources,
  log: { warn(message: string, meta?: Record<string, unknown>): void },
): () => Promise<LocalProviderFact[] | null> {
  let lastFailure: string | null = null;
  return async () => {
    try {
      const inventory = await readInventory(sources);
      if (!inventory) return null;
      const facts = buildLocalProviderFacts(inventory);
      lastFailure = null;
      return facts;
    } catch (error) {
      const code = failureCode(error);
      if (lastFailure !== code) log.warn('local providers could not be read', { code });
      lastFailure = code;
      return null;
    }
  };
}

export type ProviderIdScope = 'provider' | 'plugin' | 'engine';

export function providerIdDigest(scope: ProviderIdScope, id: string): string {
  return createHash('sha256')
    .update(`cindy:provider-entry-key:v1:${scope}\n${id}`)
    .digest('hex')
    .slice(0, ENTRY_KEY_DIGEST_LENGTH);
}

export function localProviderEntryKeys(
  fact: Pick<LocalProviderFact, 'localId' | 'kind' | 'plugin'>,
  deviceId: string,
): { natural: string; conflict?: string } | null {
  const valid = (key: string) => (isProviderEntryKey(key) ? key : null);
  const id = providerIdDigest('provider', fact.localId);
  switch (fact.kind) {
    case 'builtin':
      return { natural: id };
    case 'api': {
      const conflict = valid(`${id}~${deviceId}`);
      return conflict ? { natural: id, conflict } : { natural: id };
    }
    case 'subscription': {
      const natural = valid(`sub:${deviceId}:${id}`);
      return natural ? { natural } : null;
    }
    case 'local-model': {
      const natural = valid(`${id}@${deviceId}`);
      return natural ? { natural } : null;
    }
    case 'plugin-engine': {
      if (!fact.plugin) return null;
      const plugin = providerIdDigest('plugin', fact.plugin.ghostId);
      return { natural: `plugin:${plugin}:${providerIdDigest('engine', fact.plugin.harnessId)}` };
    }
  }
}

const PLUGIN_ACCOUNT_SUFFIX = /~[a-z0-9]{8}$/;

export function createBoundProviderReader(
  sources: LocalProviderSources,
  recorder: {
    ready(): boolean;
    local(): ReadonlyMap<string, { localId: string; kind: ProviderEntryKind }>;
  },
  log: { warn(message: string, meta?: Record<string, unknown>): void },
): () => Promise<((providerId: string) => boolean) | null> {
  let lastFailure: string | null = null;
  return async () => {
    try {
      const inventory = await readInventory(sources);
      if (!inventory || !recorder.ready()) return null;
      const bound = new Set<string>();
      for (const provider of inventory.providers) if (provider.subscriptionPoolAlias) bound.add(provider.id);
      for (const engine of inventory.pluginEngines) if (engine.accountProviderOf) bound.add(engine.providerId);
      for (const fact of buildLocalProviderFacts(inventory)) {
        if (fact.kind === 'subscription' || fact.kind === 'local-model') bound.add(fact.localId);
      }
      for (const [key, entry] of recorder.local()) if (entry.kind === 'api' && key.includes('~')) bound.add(entry.localId);
      lastFailure = null;
      return (providerId) => bound.has(providerId) || PLUGIN_ACCOUNT_SUFFIX.test(providerId);
    } catch (error) {
      const code = failureCode(error);
      if (lastFailure !== code) log.warn('providers of this computer could not be read', { code });
      lastFailure = code;
      return null;
    }
  };
}
