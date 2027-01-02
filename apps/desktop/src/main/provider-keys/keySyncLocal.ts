import { createHmac } from 'node:crypto';
import {
  isByokProviderId,
  isLoopbackProviderUrl,
  isOrganizationManagedProvider,
  runtimeCustomProviderId,
  type CustomProviderConfig,
  type Provider,
} from '@cindy/model-providers';
import { isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { providerIdDigest } from '../provider-sync/localProviderFacts.js';
import type { KeySyncItem, KeySyncPayload } from './keySyncDoc.js';

const KEY_AGENTS = ['claude-code', 'codex', 'pi'] as const;
const entryKeyOf = (providerId: string) => providerIdDigest('provider', runtimeCustomProviderId(providerId));
const CONNECTION_FIELDS = ['baseUrl', 'wireProtocol', 'requestPath', 'modelsUrl', 'headers'] as const;

export interface KeySyncLocalSources {
  configs(): Promise<readonly CustomProviderConfig[] | null>;
  eligible(config: CustomProviderConfig): boolean;
  hydrate(config: CustomProviderConfig): CustomProviderConfig;
  keys(providerId: string): Record<string, string>;
  create(config: CustomProviderConfig, keys: Record<string, string>): Promise<boolean>;
  update(config: CustomProviderConfig, keys: Record<string, string>): Promise<boolean>;
}

export interface KeySyncSnapshot extends Map<string, KeySyncPayload> {
  readonly unreadable: Set<string>;
}

export interface KeySyncLocal {
  read(): Promise<KeySyncSnapshot | null>;
  apply(item: KeySyncItem, assertCurrent: () => void): Promise<boolean>;
}

export function isSharedByKeySync(config: CustomProviderConfig, catalog: readonly Provider[]): boolean {
  return !isByokProviderId(config.id) && !isManagedSidecarProviderId(config.id)
    && !catalog.some((provider) => provider.id === config.id && isOrganizationManagedProvider(provider))
    && !Object.values(config.runtimes).some((runtime) => isLoopbackProviderUrl(runtime?.baseUrl));
}

export function readKeySyncKeys(read: (agent: string) => string | null): Record<string, string> {
  return Object.fromEntries(KEY_AGENTS.flatMap((agent) => {
    const key = read(agent);
    return key ? [[agent, key]] : [];
  }));
}

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  ));
}

function connectionOf(payload: KeySyncPayload): unknown {
  return {
    keys: payload.keys,
    runtimes: Object.fromEntries(Object.entries(payload.config.runtimes).flatMap(([agent, runtime]) => (runtime
      ? [[agent, CONNECTION_FIELDS.map((field) => {
          const value = runtime[field];
          return value === undefined || (field === 'headers' && Object.keys(value).length === 0) ? null : value;
        })]]
      : []))),
  };
}

export function keySyncDigest(payload: KeySyncPayload, secret: string): string {
  return createHmac('sha256', secret).update(sortedJson(connectionOf(payload))).digest('base64url');
}

function withConnection(mine: CustomProviderConfig, theirs: CustomProviderConfig): CustomProviderConfig {
  const runtimes: Record<string, unknown> = { ...mine.runtimes };
  for (const [agent, runtime] of Object.entries(theirs.runtimes)) {
    if (!runtime) continue;
    const local = mine.runtimes[agent as keyof typeof mine.runtimes];
    if (!local) {
      runtimes[agent] = runtime;
      continue;
    }
    const next: Record<string, unknown> = { ...local };
    for (const field of CONNECTION_FIELDS) {
      if (runtime[field] === undefined) delete next[field];
      else next[field] = runtime[field];
    }
    delete next.headersState;
    runtimes[agent] = next;
  }
  return { ...mine, runtimes: runtimes as CustomProviderConfig['runtimes'] };
}

export function createKeySyncLocal(sources: KeySyncLocalSources): KeySyncLocal {
  const usable = (config: CustomProviderConfig) => (config.auth?.method ?? 'apiKey') === 'apiKey' && sources.eligible(config);
  return {
    async read() {
      const configs = await sources.configs();
      if (!configs) return null;
      const items: KeySyncSnapshot = Object.assign(new Map<string, KeySyncPayload>(), { unreadable: new Set<string>() });
      for (const config of configs) {
        if (!usable(config)) continue;
        const full = structuredClone(sources.hydrate(config));
        if (Object.values(full.runtimes).some((runtime) => runtime?.headersState === 'unknown')) {
          items.unreadable.add(entryKeyOf(config.id));
          continue;
        }
        for (const runtime of Object.values(full.runtimes)) delete runtime?.headersState;
        const keys = Object.entries(sources.keys(config.id)).filter(([agent]) => full.runtimes[agent as keyof typeof full.runtimes]);
        items.set(entryKeyOf(config.id), { config: full, keys: Object.fromEntries(keys) });
      }
      return items;
    },
    async apply(item, assertCurrent) {
      if (entryKeyOf(item.config.id) !== item.entryKey || !usable(item.config)) return false;
      const configs = await sources.configs();
      if (!configs) return false;
      const mine = configs.find((config) => config.id === item.config.id);
      assertCurrent();
      if (!mine) return sources.create(item.config, item.keys);
      if (!usable(mine)) return false;
      const current = sources.hydrate(mine);
      if (Object.values(current.runtimes).some((runtime) => runtime?.headersState === 'unknown')) return false;
      return sources.update(withConnection(current, item.config), item.keys);
    },
  };
}
