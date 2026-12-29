import { randomUUID } from 'node:crypto';
import { parseRuntimePluginSettings, withRuntimePluginDefaults, type CompanionPayloadScope, type RuntimePluginDefaultTarget, type RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { activeDataOwnerId, ownerScopedPath } from '../ownerContext.js';
import { invalidateSyncBatchKey, readInSyncBatch } from '../readBatchScope.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

const RUNTIME_PLUGIN_TASKS_BATCH_KEY = Symbol('runtimePluginTasks');
import { desktopMakerLogger } from './logger-adapter.js';

type CompanionPayloadGrants = Record<string, Record<string, string>>;
type ArchivedCompanionGrants = { pluginId: string; botIds: string[]; delegationBotIds?: string[] };

interface RuntimePluginPreferences {
  tasks: Record<string, RuntimePluginSettings>;
  companionPayloadPlugins: CompanionPayloadGrants;
  companionDelegationPayloadPlugins: CompanionPayloadGrants;
  archivedCompanionPayloadPlugins: Record<string, ArchivedCompanionGrants>;
}

function normalizeCompanionGrants(source: unknown): CompanionPayloadGrants {
  const normalized: CompanionPayloadGrants = Object.create(null);
  if (!source || typeof source !== 'object' || Array.isArray(source)) return normalized;
  for (const [botId, grants] of Object.entries(source)) {
    if (!botId || !grants || typeof grants !== 'object' || Array.isArray(grants)) continue;
    const valid = Object.entries(grants).filter((entry): entry is [string, string] => {
      const [pluginId, grant] = entry;
      return pluginId.length > 0 && pluginId.length <= 256
        && typeof grant === 'string' && /^[a-f0-9-]{36}$/.test(grant);
    });
    if (valid.length) normalized[botId] = Object.fromEntries(valid);
  }
  return normalized;
}

function normalizeBotIds(ids: unknown): string[] {
  return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 256))] : [];
}

function grantKey(scope: CompanionPayloadScope) {
  return scope === 'delegations' ? 'companionDelegationPayloadPlugins' : 'companionPayloadPlugins';
}

const store = createOverrideSettingsFile<RuntimePluginPreferences>({
  filePath: () => ownerScopedPath('runtime-plugin-prefs.json'),
  defaults: { tasks: {}, companionPayloadPlugins: {}, companionDelegationPayloadPlugins: {}, archivedCompanionPayloadPlugins: {} },
  normalize: raw => {
    const tasks: Record<string, RuntimePluginSettings> = {};
    const source = raw && typeof raw === 'object' ? (raw as { tasks?: unknown }).tasks : undefined;
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [id, value] of Object.entries(source)) {
        const settings = parseRuntimePluginSettings(value);
        if (id && settings && Object.keys(settings).length) tasks[id] = settings;
      }
    }
    const settings = raw && typeof raw === 'object' ? raw as Partial<RuntimePluginPreferences> : undefined;
    const companionPayloadPlugins = normalizeCompanionGrants(settings?.companionPayloadPlugins);
    const companionDelegationPayloadPlugins = normalizeCompanionGrants(settings?.companionDelegationPayloadPlugins);
    const archives: RuntimePluginPreferences['archivedCompanionPayloadPlugins'] = Object.create(null);
    const archiveSource = raw && typeof raw === 'object'
      ? (raw as { archivedCompanionPayloadPlugins?: unknown }).archivedCompanionPayloadPlugins : undefined;
    if (archiveSource && typeof archiveSource === 'object' && !Array.isArray(archiveSource)) {
      for (const [archiveId, entry] of Object.entries(archiveSource)) {
        if (!entry || typeof entry !== 'object') continue;
        const { pluginId, botIds, delegationBotIds } = entry as Partial<ArchivedCompanionGrants>;
        if (typeof pluginId !== 'string' || !pluginId || pluginId.length > 256) continue;
        const main = normalizeBotIds(botIds);
        const delegations = normalizeBotIds(delegationBotIds);
        if (main.length || delegations.length) archives[archiveId] = { pluginId, botIds: main, delegationBotIds: delegations };
      }
    }
    return { tasks, companionPayloadPlugins, companionDelegationPayloadPlugins, archivedCompanionPayloadPlugins: archives };
  },
  log: desktopMakerLogger.child('runtime-plugins'),
  label: 'runtime-plugins',
  logLoadedValue: false,
  preserveUnreadableFile: true,
  maxBytes: 1_048_576,
});

let runtimePluginDefaults: readonly RuntimePluginDefaultTarget[] = [];

export function setRuntimePluginDefaults(entries: readonly RuntimePluginDefaultTarget[]): void {
  runtimePluginDefaults = entries;
}

function readTaskSettingsMap(): Record<string, RuntimePluginSettings> {
  return readInSyncBatch(RUNTIME_PLUGIN_TASKS_BATCH_KEY, () => store.read().tasks);
}

export function readRuntimePluginSettings(sessionId: string): RuntimePluginSettings | undefined {
  return withRuntimePluginDefaults(readTaskSettingsMap()[sessionId], runtimePluginDefaults);
}

export function readTaskRuntimePluginSettings(sessionId: string): RuntimePluginSettings | undefined {
  return readTaskSettingsMap()[sessionId];
}

export function warmRuntimePluginSettings(): void {
  if (activeDataOwnerId()) store.read();
}

export async function writeRuntimePluginSettings(
  sessionId: string,
  value: RuntimePluginSettings,
  assertCanWrite?: () => void,
): Promise<void> {
  if (!sessionId) throw new Error('Session id required');
  const settings = parseRuntimePluginSettings(value);
  if (!settings) throw new Error('Invalid runtime plugin settings');
  await store.updateAtomic(current => {
    assertCanWrite?.();
    const tasks = { ...current.value.tasks };
    if (Object.keys(settings).length) tasks[sessionId] = settings;
    else delete tasks[sessionId];
    return { tasks };
  });
  invalidateSyncBatchKey(RUNTIME_PLUGIN_TASKS_BATCH_KEY);
}

export function hasCompanionPayloadPlugins(): boolean {
  return hasCompanionPayloadPluginsFor('main') || hasCompanionPayloadPluginsFor('delegations');
}

export function hasCompanionPayloadPluginsFor(scope: CompanionPayloadScope): boolean {
  return Object.keys(store.read()[grantKey(scope)]).length > 0;
}

export function readCompanionPayloadGrants(botId: string, scope: CompanionPayloadScope = 'main'): Readonly<Record<string, string>> {
  const plugins = store.read()[grantKey(scope)];
  return Object.hasOwn(plugins, botId) ? plugins[botId]! : {};
}

export async function setCompanionPayloadPlugin(
  botId: string,
  pluginId: string,
  enabled: boolean,
  assertCanWrite: () => void,
  scope: CompanionPayloadScope = 'main',
): Promise<void> {
  await store.updateAtomic(current => {
    assertCanWrite();
    const key = grantKey(scope);
    const existing = current.value[key];
    const grants = Object.hasOwn(existing, botId) ? existing[botId]! : {};
    if (Object.hasOwn(grants, pluginId) === enabled) return null;
    const next = enabled ? { ...grants, [pluginId]: randomUUID() } : { ...grants };
    if (!enabled) delete next[pluginId];
    const scoped = { ...existing, [botId]: next };
    if (!Object.keys(next).length) delete scoped[botId];
    return { [key]: scoped };
  });
}

export async function relocateCompanionPayloadPlugins(
  pluginId: string,
  archiveId: string,
  restore: boolean,
  assertCurrent: () => void,
): Promise<void> {
  await store.updateAtomic(({ value }) => {
    assertCurrent();
    const archives = value.archivedCompanionPayloadPlugins;
    const archive = Object.hasOwn(archives, archiveId) ? archives[archiveId] : undefined;
    if (restore && !archive) return null;
    if (restore && archive?.pluginId !== pluginId) throw new Error('Companion plugin archive source mismatch');
    const archivedCompanionPayloadPlugins = { ...archives };
    const nextArchive = { pluginId, botIds: [] as string[], delegationBotIds: [] as string[] };
    const updated = { companionPayloadPlugins: value.companionPayloadPlugins,
      companionDelegationPayloadPlugins: value.companionDelegationPayloadPlugins };
    for (const scope of ['main', 'delegations'] as const) {
      const key = grantKey(scope);
      const archiveKey = scope === 'main' ? 'botIds' : 'delegationBotIds';
      const scoped: CompanionPayloadGrants = Object.assign(Object.create(null), value[key]);
      const botIds = restore ? archive?.[archiveKey] ?? [] : Object.keys(scoped)
        .filter(botId => Object.hasOwn(scoped[botId]!, pluginId));
      for (const botId of botIds) {
        const grants = { ...scoped[botId] };
        if (restore) {
          if (Object.hasOwn(grants, pluginId)) throw new Error('Companion plugin grant already exists at restore destination');
          grants[pluginId] = randomUUID();
        } else {
          delete grants[pluginId];
        }
        if (Object.keys(grants).length) scoped[botId] = grants;
        else delete scoped[botId];
      }
      updated[key] = scoped;
      nextArchive[archiveKey] = botIds;
    }
    if (restore) delete archivedCompanionPayloadPlugins[archiveId];
    else {
      if (!nextArchive.botIds.length && !nextArchive.delegationBotIds.length) return null;
      if (archive) throw new Error('Companion plugin archive already exists');
      archivedCompanionPayloadPlugins[archiveId] = nextArchive;
    }
    return { ...updated, archivedCompanionPayloadPlugins };
  });
}
