import { parseGhostHarnessUsage, type GhostHarnessUsage } from './pluginHarnesses.js';

export const PLUGIN_USAGE_READ_INTERVAL_MS = 60_000;
export const PLUGIN_USAGE_ERROR_RETRY_MS = 5_000;
const MAX_PLUGIN_USAGE_SCOPE_ENTRIES = 128;

export interface PluginHarnessUsageRead {
  result: Promise<GhostHarnessUsage | null>;
  freshUntil: number;
  value: GhostHarnessUsage | null;
  lastReadFailed?: boolean;
}

export function createPluginHarnessUsageReader() {
  const owners = new WeakMap<object, Map<string | null, Map<string, PluginHarnessUsageRead>>>();

  function rawReadFailed(raw: unknown): boolean {
    return !!raw && typeof raw === 'object' && !Array.isArray(raw)
      && (raw as { readFailed?: unknown }).readFailed === true;
  }

  function touchScope(scope: Map<string, PluginHarnessUsageRead>, key: string, entry: PluginHarnessUsageRead): void {
    scope.delete(key);
    scope.set(key, entry);
    while (scope.size > MAX_PLUGIN_USAGE_SCOPE_ENTRIES) {
      const oldest = scope.keys().next().value;
      if (oldest === undefined) break;
      scope.delete(oldest);
    }
  }

  return {
    peek(owner: object, device: string | null, engine: string): GhostHarnessUsage | null {
      return owners.get(owner)?.get(device)?.get(engine)?.value ?? null;
    },
    read(
      owner: object,
      device: string | null,
      engine: string,
      request: () => Promise<unknown> | undefined,
      options?: { force?: boolean },
    ): PluginHarnessUsageRead {
      const targets = owners.get(owner) ?? new Map<string | null, Map<string, PluginHarnessUsageRead>>();
      const scope = targets.get(device) ?? new Map<string, PluginHarnessUsageRead>();
      const existing = scope.get(engine);
      if (!options?.force && existing && Date.now() < existing.freshUntil) return existing;

      owners.set(owner, targets);
      targets.set(device, scope);
      const previousValue = existing?.value ?? null;
      const read: PluginHarnessUsageRead = {
        freshUntil: Infinity,
        value: previousValue,
        lastReadFailed: false,
        result: Promise.resolve()
          .then(async () => {
            if (scope.get(engine) !== read) return null;
            const raw = await request();
            if (scope.get(engine) !== read) return null;
            const failed = rawReadFailed(raw);
            const parsed = parseGhostHarnessUsage(raw) ?? null;
            if (!parsed) {
              read.lastReadFailed = true;
              read.freshUntil = Date.now() + PLUGIN_USAGE_ERROR_RETRY_MS;
              return read.value;
            }
            read.value = parsed;
            read.lastReadFailed = failed;
            read.freshUntil = Date.now() + (failed ? PLUGIN_USAGE_ERROR_RETRY_MS : PLUGIN_USAGE_READ_INTERVAL_MS);
            return parsed;
          })
          .catch(() => {
            if (scope.get(engine) === read) {
              read.lastReadFailed = true;
              read.freshUntil = Date.now() + PLUGIN_USAGE_ERROR_RETRY_MS;
            }
            return scope.get(engine) === read ? read.value : null;
          }),
      };
      touchScope(scope, engine, read);
      return read;
    },
    invalidate(owner: object, device?: string | null, engine?: string): void {
      const targets = owners.get(owner);
      if (!targets) return;
      if (device === undefined) {
        targets.clear();
        return;
      }
      const scope = targets.get(device);
      if (!scope) return;
      if (engine === undefined) {
        targets.delete(device);
        return;
      }
      for (const key of [...scope.keys()]) {
        const separator = key.indexOf('|');
        const base = separator < 0 ? key : key.slice(0, separator);
        if (key === engine || base === engine) scope.delete(key);
      }
      if (!scope.size) targets.delete(device);
    },
    retainReportingEngines(owner: object, device: string | null, engines: readonly { key: string; reportsUsage?: boolean }[]): void {
      const targets = owners.get(owner);
      const scope = targets?.get(device);
      if (!targets || !scope) return;
      const reporting = new Set(engines.filter(engine => engine.reportsUsage === true).map(engine => engine.key));
      for (const key of scope.keys()) {
        const separator = key.indexOf('|');
        if (!reporting.has(separator < 0 ? key : key.slice(0, separator))) scope.delete(key);
      }
      if (!scope.size) targets.delete(device);
    },
  };
}
