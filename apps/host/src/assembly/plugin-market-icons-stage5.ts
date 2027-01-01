import { AsyncLocalStorage } from 'node:async_hooks';
import { createPluginMarketServerIconCache, PLUGIN_MARKET_ICON_MAX_BYTES } from '../../../desktop/src/main/plugin-market/serverIconCache.js';
import { LocalIconRequestGate } from '../../../desktop/src/main/plugin-market/localIconRequestGate.js';
import { sniffMediaMime } from '../../../desktop/src/main/cindy-media/sniffMediaMime.js';
import { fetchPublicImageBytes, type GuardedImageFetch } from '../../../desktop/src/main/im/publicImageFetch.js';
import type { createIconCacheTransactions } from '../../../desktop/src/main/plugin-market/iconCacheTransactions.js';
import { isPluginMarketCustomIconKey, type PluginMarketLocalIconRequest, type PluginMarketLocalIconResult } from '../../../desktop/src/shared/pluginMarket.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

type Storage = ReturnType<typeof createIconCacheTransactions>;
interface IconOwner {
  owner: string;
  ownerGeneration: number;
  holdGeneration: number;
}
interface Request {
  storage: Storage;
  key: string;
  check(): void;
}
function invalid(): never { throwIpcError('INVALID_PARAMS', 'Invalid Plugin market icon request'); }
function fields(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  return raw as Record<string, unknown>;
}
export function parseServerIconRequest(raw: unknown) {
  const { sha256, variant, url, fetch } = fields(raw);
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
      (variant !== 'thumb' && variant !== 'full') ||
      (url != null && (typeof url !== 'string' || !url.trim() || url.length > 2048)) ||
      (fetch !== undefined && typeof fetch !== 'boolean')) invalid();
  return { sha256, variant: variant as 'full' | 'thumb', url, fetch };
}
function localRequests(raw: unknown): PluginMarketLocalIconRequest[] {
  if (!Array.isArray(raw) || raw.length > 8) invalid();
  return Array.from(raw, entry => {
    const { pluginId, expectedIconKey } = fields(entry);
    if (typeof pluginId !== 'string' || !pluginId.trim() || pluginId.length > 1024 ||
        typeof expectedIconKey !== 'string' || !isPluginMarketCustomIconKey(expectedIconKey)) invalid();
    return { pluginId, expectedIconKey };
  });
}

export function assemblePluginMarketIcons(options: {
  profile: string;
  current(): IconOwner;
  storage?(owner: string): Storage;
  guardedFetch?: GuardedImageFetch;
  publicationComplete?(): boolean;
  canPublish?(storage: Storage): boolean;
}) {
  const gate = new LocalIconRequestGate();
  const requests = new AsyncLocalStorage<Request>();
  function active() {
    const request = requests.getStore();
    if (!request) throw new Error('Missing icon request');
    request.check();
    return request;
  }
  const cache = createPluginMarketServerIconCache({
    scope() {
      const { storage, key, check } = active();
      return { key, get: async id => storage.get(id, check), put: (id, bytes) => storage.put(id, bytes, check) };
    },
    fetchPublic(url) {
      const { check } = active();
      return fetchPublicImageBytes(url, PLUGIN_MARKET_ICON_MAX_BYTES, input => {
        check();
        if (!options.guardedFetch) throwIpcError('UNSUPPORTED_CAPABILITY', 'Icon download unavailable');
        return options.guardedFetch(input);
      }, { timeoutMs: 15_000 });
    },
    sniff: sniffMediaMime,
  });
  return function bind(document: { assertCurrent(): void; registerReplyCheck?(check: () => boolean): void },
    lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void },
    localIcons?: (icons: PluginMarketLocalIconRequest[]) => Promise<PluginMarketLocalIconResult[]>) {
    const admission = captureDomainAdmission(options.profile, lease);
    const original = { ...options.current() };
    function check(delivering = false) {
      if (delivering && typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else admission();
      document.assertCurrent();
      const now = options.current();
      if (!original.owner || now.owner !== original.owner || now.ownerGeneration !== original.ownerGeneration ||
          ((!delivering || !lease.assertDeliveryCurrent) && now.holdGeneration !== original.holdGeneration)) throwIpcError('PRECONDITION_FAILED', 'Icon request authorization expired');
    }
    check();
    const register = (verify: () => void) => document.registerReplyCheck?.(() => {
      try { verify(); return true; } catch { return false; }
    });
    return {
      async 'plugin-market:cached-server-icon'(raw: unknown) {
        check();
        const input = parseServerIconRequest(raw);
        const source = options.storage;
        if (!source || (input.fetch && !options.guardedFetch)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Server icons unavailable');
        const storage = source(original.owner);
        if (storage.owner !== original.owner || storage.profile !== options.profile) throwIpcError('PRECONDITION_FAILED', 'Icon cache partition changed');
        if (input.fetch && options.canPublish && !options.canPublish(storage))
          throwIpcError('UNSUPPORTED_CAPABILITY', 'Private icon writer unavailable');
        const key = JSON.stringify([original.owner, original.ownerGeneration, original.holdGeneration, storage.identity]);
        function checkStorage(delivering = false) {
          check(delivering || options.publicationComplete?.() === true);
          if (source?.(original.owner) !== storage) throwIpcError('PRECONDITION_FAILED', 'Icon cache retired');
          storage.assertCurrent();
        }
        const result = await requests.run({ storage, key, check: checkStorage }, () => cache.resolve(input));
        checkStorage(result !== null || !input.fetch);
        register(() => checkStorage(true));
        return result;
      },
      async 'plugin-market:local-icons'(raw: unknown) {
        check();
        const input = localRequests(raw);
        if (!localIcons) throwIpcError('UNSUPPORTED_CAPABILITY', 'Local icons unavailable');
        const pending = gate.tryRun(() => localIcons(input));
        if (!pending) throwIpcError('PRECONDITION_FAILED', 'Too many local Plugin icon requests');
        const results = await pending;
        check(true);
        register(() => check(true));
        return results;
      },
    };
  };
}
