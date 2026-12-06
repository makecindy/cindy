import { randomUUID } from 'node:crypto';
import { parseRuntimePluginSettings, withRuntimePluginDefaults, type RuntimePluginDefaultTarget, type RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { activeDataOwnerId, ownerScopedPath } from '../ownerContext.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { desktopMakerLogger } from './logger-adapter.js';

type ArchivedCompanionGrants = { pluginId: string; botIds: string[] };

interface RuntimePluginPreferences {
  tasks: Record<string, RuntimePluginSettings>;
  companionPayloadPlugins: Record<string, Record<string, string>>;
  archivedCompanionPayloadPlugins: Record<string, ArchivedCompanionGrants>;
}

const store = createOverrideSettingsFile<RuntimePluginPreferences>({
  filePath: () => ownerScopedPath('runtime-plugin-prefs.json'),
  defaults: { tasks: {}, companionPayloadPlugins: {}, archivedCompanionPayloadPlugins: {} },
  normalize: raw => {
    const tasks: Record<string, RuntimePluginSettings> = {};
    const source = raw && typeof raw === 'object' ? (raw as { tasks?: unknown }).tasks : undefined;
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [id, value] of Object.entries(source)) {
        const settings = parseRuntimePluginSettings(value);
        if (id && settings && Object.keys(settings).length) tasks[id] = settings;
      }
    }
    const companionPayloadPlugins: RuntimePluginPreferences['companionPayloadPlugins'] = Object.create(null);
    const companionSource = raw && typeof raw === 'object'
      ? (raw as { companionPayloadPlugins?: unknown }).companionPayloadPlugins : undefined;
    if (companionSource && typeof companionSource === 'object' && !Array.isArray(companionSource)) {
      for (const [botId, grants] of Object.entries(companionSource)) {
        if (!botId || !grants || typeof grants !== 'object' || Array.isArray(grants)) continue;
        const valid = Object.entries(grants).filter((entry): entry is [string, string] => {
          const [pluginId, grant] = entry;
          return pluginId.length > 0 && pluginId.length <= 256
            && typeof grant === 'string' && /^[a-f0-9-]{36}$/.test(grant);
        });
        if (valid.length) companionPayloadPlugins[botId] = Object.fromEntries(valid);
      }
    }
    const archives: RuntimePluginPreferences['archivedCompanionPayloadPlugins'] = Object.create(null);
    const archiveSource = raw && typeof raw === 'object'
      ? (raw as { archivedCompanionPayloadPlugins?: unknown }).archivedCompanionPayloadPlugins : undefined;
    if (archiveSource && typeof archiveSource === 'object' && !Array.isArray(archiveSource)) {
      for (const [archiveId, entry] of Object.entries(archiveSource)) {
        if (!entry || typeof entry !== 'object') continue;
        const { pluginId, botIds } = entry as Partial<ArchivedCompanionGrants>;
        if (typeof pluginId !== 'string' || !pluginId || pluginId.length > 256 || !Array.isArray(botIds)) continue;
        const validBotIds = botIds.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 256);
        if (validBotIds.length) archives[archiveId] = { pluginId, botIds: [...new Set(validBotIds)] };
      }
    }
    return { tasks, companionPayloadPlugins, archivedCompanionPayloadPlugins: archives };
  },
  log: desktopMakerLogger.child('runtime-plugins'),
  label: 'runtime-plugins',
  logLoadedValue: false,
  preserveUnreadableFile: true,
  maxBytes: 1_048_576,
});

/**
 * 默认生效的纯优化插件清单,由宿主接线时注入(派发层已有已装插件的同步快照)。
 * 本模块不直接枚举已装插件,避免与 cindy-brain 循环依赖。
 */
let runtimePluginDefaults: readonly RuntimePluginDefaultTarget[] = [];

/**
 * 派发只读这份快照:清单在装卸/启停/换版的通知点刷新,请求路径上不做全量安装扫描。
 * 快照为空时默认生效不成立(优化静默关闭),不会让请求失败。
 */
export function setRuntimePluginDefaults(entries: readonly RuntimePluginDefaultTarget[]): void {
  runtimePluginDefaults = entries;
}

/** 派发读:任务选择 + 默认生效的纯优化插件(任务已选同一插件时不重复)。 */
export function readRuntimePluginSettings(sessionId: string): RuntimePluginSettings | undefined {
  return withRuntimePluginDefaults(store.read().tasks[sessionId], runtimePluginDefaults);
}

/** 界面与任务设置读写只用任务自己的选择:默认生效的插件不写进任务设置。 */
export function readTaskRuntimePluginSettings(sessionId: string): RuntimePluginSettings | undefined {
  return store.read().tasks[sessionId];
}

/** Load the bounded file during existing owner initialization, before sends. */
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
}

export function hasCompanionPayloadPlugins(): boolean {
  return Object.keys(store.read().companionPayloadPlugins).length > 0;
}

export function readCompanionPayloadGrants(botId: string): Readonly<Record<string, string>> {
  const plugins = store.read().companionPayloadPlugins;
  return Object.hasOwn(plugins, botId) ? plugins[botId]! : {};
}

export async function setCompanionPayloadPlugin(
  botId: string,
  pluginId: string,
  enabled: boolean,
  assertCanWrite: () => void,
): Promise<void> {
  await store.updateAtomic(current => {
    assertCanWrite();
    const existing = current.value.companionPayloadPlugins;
    const grants = Object.hasOwn(existing, botId) ? existing[botId]! : {};
    if (Object.hasOwn(grants, pluginId) === enabled) return null;
    const next = enabled ? { ...grants, [pluginId]: randomUUID() } : { ...grants };
    if (!enabled) delete next[pluginId];
    const companionPayloadPlugins = { ...existing, [botId]: next };
    if (!Object.keys(next).length) delete companionPayloadPlugins[botId];
    return { companionPayloadPlugins };
  });
}

/** Join the install journal's forward archive and inverse rollback. */
export async function relocateCompanionPayloadPlugins(
  pluginId: string,
  archiveId: string,
  restore: boolean,
  assertCurrent: () => void,
): Promise<void> {
  await store.updateAtomic(({ value }) => {
    assertCurrent();
    const companionPayloadPlugins: RuntimePluginPreferences['companionPayloadPlugins'] =
      Object.assign(Object.create(null), value.companionPayloadPlugins);
    const archives = value.archivedCompanionPayloadPlugins;
    const archive = Object.hasOwn(archives, archiveId) ? archives[archiveId] : undefined;
    const archivedCompanionPayloadPlugins = { ...archives };
    if (restore) {
      if (!archive) return null;
      if (archive.pluginId !== pluginId) throw new Error('Companion plugin archive source mismatch');
      for (const botId of archive.botIds) {
        const grants = Object.hasOwn(companionPayloadPlugins, botId) ? companionPayloadPlugins[botId]! : {};
        if (Object.hasOwn(grants, pluginId)) throw new Error('Companion plugin grant already exists at restore destination');
        // Restoring a grant issues a new generation, so in-flight work and old handles stay invalid.
        companionPayloadPlugins[botId] = { ...grants, [pluginId]: randomUUID() };
      }
      delete archivedCompanionPayloadPlugins[archiveId];
    } else {
      const botIds = Object.keys(companionPayloadPlugins)
        .filter(botId => Object.hasOwn(companionPayloadPlugins[botId]!, pluginId));
      if (!botIds.length) return null;
      if (archive) throw new Error('Companion plugin archive already exists');
      for (const botId of botIds) {
        const grants = { ...companionPayloadPlugins[botId] };
        delete grants[pluginId];
        if (Object.keys(grants).length) companionPayloadPlugins[botId] = grants;
        else delete companionPayloadPlugins[botId];
      }
      archivedCompanionPayloadPlugins[archiveId] = { pluginId, botIds };
    }
    return { companionPayloadPlugins, archivedCompanionPayloadPlugins };
  });
}
