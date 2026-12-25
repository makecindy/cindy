import { sameLibraryFilesystemEntry } from '../cindy-brain/libraryFilesystemIdentity.js';
import { isFeishuAppId } from '../../shared/feishuAppId.js';
import type { FeishuGroupContext } from '@cindy/slack-hook-protocol';
import { feishuGroupListKey, isFeishuGroupChatId, parseFeishuGroupSettings, type FeishuGroupSettings, type FeishuMentionedGroup } from '../../shared/feishuGroupSettings.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { inspectSettingsJson, isSettingsRecord, type SettingsJsonInspection } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';

import { HOOK_CHAT_WORKSPACE_ALIAS, HOOK_WORKSPACE_ALIAS_RE } from '../../shared/hookControlIpc.js';

export interface HookBindingCacheEntry {
  teamId: string;
  teamName: string | null;
  slackUserId: string;
  slackUserName: string | null;
}

export interface ProviderBindingCacheEntry {
  tenantKey?: string | null;
  bindingId: string;
  principalId: string;
  principalName: string | null;
  scopeId: string;
  scopeName: string | null;
}

export interface SlackHookConfigState {
  feishuMentionedGroups?: Record<string, FeishuMentionedGroup[]>;
  feishuGroupSettings?: Record<string, FeishuGroupSettings>;
  feishuCardGeneration?: number;
  enabled: boolean;
  telegramEnabled: boolean;
  xEnabled: boolean;
  feishuEnabled: boolean;
  discordEnabled: boolean;
  wecomEnabled: boolean;
  dingtalkEnabled: boolean;
  xCompanionBotId?: string | null;
  companionBotIds?: Partial<Record<OfficialCompanionProvider, string | null>>;
  urlOverride: string | null;
  workspaces: Record<string, string>;
  retiredWorkspaces?: Record<string, string>;
  projectCatalogMigrated?: boolean;
  bindingsCache: HookBindingCacheEntry[];
  lifecycleAnnouncementOverride: boolean | null;
  telegramBindingCache: ProviderBindingCacheEntry | null;
  xBindingCache: ProviderBindingCacheEntry | null;
  feishuBindingCache: ProviderBindingCacheEntry | null;
  feishuBindingsCache?: ProviderBindingCacheEntry[];
  discordBindingCache: ProviderBindingCacheEntry | null;
  wecomBindingCache: ProviderBindingCacheEntry | null;
  dingtalkBindingCache: ProviderBindingCacheEntry | null;
  xDefaultWorkspace: string | null;
  telegramDefaultWorkspace: string | null;
  feishuDefaultWorkspace: string | null;
  discordDefaultWorkspace: string | null;
  wecomDefaultWorkspace: string | null;
  dingtalkDefaultWorkspace: string | null;
}

export const DEFAULT_SLACK_LIFECYCLE_ANNOUNCEMENT = false;

export interface SlackHookStoreDeps {
  filePath: string;
  assertWritable?: () => void;
  legacyFilePath?: string;
  cleanupLegacySecrets?: (legacyIds: string[]) => void;
  defaultUrl: () => string;
  getAccountFingerprint?: () => string | null;
  log: { info(msg: string): void; warn(msg: string): void };
}

export class HookConnectionValidationError extends Error {}

export interface HookConnectionConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  companionBotId?: string | null;
  workspaces: Record<string, string>;
  retiredWorkspaceNames?: readonly string[];
  createdAt: number;
}

const MAX_WORKSPACES = 4096;
const MAX_RETIRED_WORKSPACES = 4096;
const OBJECT_META_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const ACCOUNT_FINGERPRINT_RE = /^[A-Za-z0-9_-]{8,64}$/;

function isSafeWorkspaceAlias(alias: string): boolean {
  return (
    HOOK_WORKSPACE_ALIAS_RE.test(alias) &&
    alias !== HOOK_CHAT_WORKSPACE_ALIAS &&
    !OBJECT_META_KEYS.has(alias)
  );
}

function parseAccountFingerprint(raw: unknown): string | null {
  return typeof raw === 'string' && ACCOUNT_FINGERPRINT_RE.test(raw) && !OBJECT_META_KEYS.has(raw)
    ? raw
    : null;
}

export function validateWorkspaces(input: Record<string, string>): Record<string, string> {
  const entries = Object.entries(input ?? {});
  if (entries.length > MAX_WORKSPACES) {
    throw new HookConnectionValidationError(`at most ${MAX_WORKSPACES} workspaces`);
  }
  const workspaces: Record<string, string> = {};
  for (const [alias, dir] of entries) {
    if (!HOOK_WORKSPACE_ALIAS_RE.test(alias)) {
      throw new HookConnectionValidationError(
        `workspace alias "${alias}" must match ${HOOK_WORKSPACE_ALIAS_RE.source}`,
      );
    }
    if (OBJECT_META_KEYS.has(alias)) {
      throw new HookConnectionValidationError(`workspace alias "${alias}" is reserved`);
    }
    if (alias === HOOK_CHAT_WORKSPACE_ALIAS) {
      throw new HookConnectionValidationError(
        `workspace alias "${alias}" is reserved for the built-in chat workspace`,
      );
    }
    const trimmed = typeof dir === 'string' ? dir.trim() : '';
    if (!trimmed || !path.isAbsolute(trimmed)) {
      throw new HookConnectionValidationError(`workspace "${alias}" path must be an absolute path`);
    }
    workspaces[alias] = trimmed;
  }
  return workspaces;
}

export type OfficialHookInspection = SettingsJsonInspection<Pick<SlackHookConfigState,
  'enabled' | 'telegramEnabled' | 'xEnabled' | 'lifecycleAnnouncementOverride' |
  'telegramDefaultWorkspace' | 'xDefaultWorkspace' | 'urlOverride'>> |
  { status: 'unavailable' | 'migrationPending' };

export function inspectOfficialHookSettings(filePath: string, fingerprint: string | null, legacyFilePath?: string): OfficialHookInspection {
  return createSlackHookStore({ filePath, legacyFilePath, defaultUrl: () => '', log: { info() {}, warn() {} } }).inspect(fingerprint);
}

type ProjectPublication = (settle: (committed: boolean) => void) => void;

export interface SlackHookStore {
  withWriteAdmission?<T>(admit: () => void, action: () => T, onProjectPublication?: ProjectPublication): T;
  commitPreferences?(patch: Partial<Pick<SlackHookConfigState, 'lifecycleAnnouncementOverride' | 'telegramDefaultWorkspace' | 'xDefaultWorkspace'>>): SlackHookConfigState;
  get(): SlackHookConfigState;
  getStrict?(): SlackHookConfigState;
  effectiveUrl(): string;
  observeFeishuGroup?(appId: string, openId: string, context: FeishuGroupContext, name?: string | null): void;
  removeFeishuMentionedGroups?(
    appId: string, openId: string, chatIds: readonly string[], activePrincipalIds?: readonly string[],
  ): boolean;
  setFeishuGroupSettings?(appId: string, settings: FeishuGroupSettings): SlackHookConfigState;
  setEnabled(enabled: boolean): SlackHookConfigState;
  setProviderEnabled(
    provider: 'slack' | 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk',
    enabled: boolean,
  ): SlackHookConfigState;
  anyProviderEnabled(): boolean;
  setWorkspaces(workspaces: Record<string, string>): SlackHookConfigState;
  applyProjectWorkspaces(plan: {
    workspaces: Record<string, string>;
    retired: Record<string, string>;
    renames: ReadonlyArray<{ from: string; to: string }>;
  }): SlackHookConfigState;
  markProjectCatalogMigrated(): SlackHookConfigState;
  setBindingsCache(entries: HookBindingCacheEntry[]): SlackHookConfigState;
  setLifecycleAnnouncementOverride(enabled: boolean | null): SlackHookConfigState;
  setFeishuBindingsCache(entries: ProviderBindingCacheEntry[]): SlackHookConfigState;
  setProviderBindingCache(
    provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk',
    entry: ProviderBindingCacheEntry | null,
  ): SlackHookConfigState;
  setProviderDefaultWorkspace(
    provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk',
    alias: string | null,
  ): SlackHookConfigState;
  setXCompanionBotId(botId: string | null): SlackHookConfigState;
  setCompanionBotId(provider: OfficialCompanionProvider, botId: string | null): SlackHookConfigState;
}

export const OFFICIAL_COMPANION_PROVIDERS = ['slack', 'telegram', 'feishu', 'discord', 'x', 'wecom', 'dingtalk'] as const;
export type OfficialCompanionProvider = (typeof OFFICIAL_COMPANION_PROVIDERS)[number];

export function createSlackHookStore(deps: SlackHookStoreDeps): SlackHookStore & {
  inspect(fingerprint: string | null): OfficialHookInspection;
  readInbox(fingerprint: string): SlackHookConfigState | null;
} {
  const { filePath, legacyFilePath, cleanupLegacySecrets, log } = deps;

  interface AccountState {
    slack: {
      enabled: boolean;
      bindingsCache: HookBindingCacheEntry[];
      lifecycleAnnouncementOverride: boolean | null;
      companionBotId?: string | null;
    };
    telegram: {
      enabled: boolean;
      companionBotId?: string | null;
      bindingCache: ProviderBindingCacheEntry | null;
      defaultWorkspace: string | null;
    };
    x: {
      enabled: boolean;
      companionBotId?: string | null;
      bindingCache: ProviderBindingCacheEntry | null;
      defaultWorkspace: string | null;
    };
    feishu: {
      cardGeneration?: number;
      mentionedGroups?: Record<string, FeishuMentionedGroup[]>;
      groupSettings?: Record<string, FeishuGroupSettings>;
      enabled: boolean;
      companionBotId?: string | null;
      bindingCache: ProviderBindingCacheEntry | null;
      bindingsCache?: ProviderBindingCacheEntry[];
      defaultWorkspace: string | null;
    };
    discord: {
      enabled: boolean;
      companionBotId?: string | null;
      bindingCache: ProviderBindingCacheEntry | null;
      defaultWorkspace: string | null;
    };
    wecom: {
      enabled: boolean;
      companionBotId?: string | null;
      bindingCache: ProviderBindingCacheEntry | null;
      defaultWorkspace: string | null;
    };
    dingtalk: {
      enabled: boolean;
      companionBotId?: string | null;
      bindingCache: ProviderBindingCacheEntry | null;
      defaultWorkspace: string | null;
    };
  }

  interface StoredDocument {
    version: 2;
    urlOverride: string | null;
    workspaces: Record<string, string>;
    retiredAliases?: Record<string, string>;
    projectCatalogMigrated?: boolean;
    accounts: Record<string, AccountState>;
    legacyAccount?: AccountState;
  }

  const EMPTY_ACCOUNTS = (): Record<string, AccountState> =>
    Object.create(null) as Record<string, AccountState>;

  let requestAdmission: (() => void) | undefined;
  let onProjectPublication: ProjectPublication | undefined;
  function writeDocument(state: StoredDocument): void {
    if (onProjectPublication) state.projectCatalogMigrated = true;
    requestAdmission?.();
    deps.assertWritable?.();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    const fd = fs.openSync(tmp, 'wx', requestAdmission ? 0o600 : 0o666);
    let backup: string | undefined;
    try {
      try { fs.writeFileSync(fd, JSON.stringify(state, null, 2), 'utf8'); } finally { fs.closeSync(fd); }
      const publication = onProjectPublication;
      const staged = publication ? fs.lstatSync(tmp, { bigint: true }) : undefined;
      if (publication) {
        deps.assertWritable?.();
        requestAdmission?.();
        try {
          fs.linkSync(filePath, tmp + '.previous');
          backup = tmp + '.previous';
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      deps.assertWritable?.();
      requestAdmission?.();
      fs.renameSync(tmp, filePath);
      if (publication && staged) publication(committed => {
        if (!committed) {
          const current = fs.lstatSync(filePath, { bigint: true });
          if (!sameLibraryFilesystemEntry(current, staged) || current.size !== staged.size || current.mtimeNs !== staged.mtimeNs) throw new Error('Official settings changed during settlement');
          if (backup) fs.renameSync(backup, filePath);
          else fs.unlinkSync(filePath);
        } else if (backup) {
          try { fs.unlinkSync(backup); } catch { deps.log.warn('Could not remove previous Hook settings after commit'); }
        }
      });
    } catch (error) {
      if (backup) fs.rmSync(backup, { force: true });
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  function migrateLegacy(
    forWrite = false,
  ): { state: SlackHookConfigState; legacyIds: string[]; rowCount: number } | null {
    if (!legacyFilePath) return null;
    let rawText: string | null;
    try {
      rawText = readAtomicFileSync(legacyFilePath, { repair: false });
    } catch (err) {
      log.warn(
        `legacy hook-connections migration failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (forWrite) throw err;
      return null;
    }
    if (rawText === null) return null;
    try {
      const raw = JSON.parse(rawText) as unknown;
      if (!Array.isArray(raw)) return null;
      const rows = raw
        .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
        .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      const source = rows.find((r) => r.enabled === true) ?? rows[0] ?? null;
      const workspaces = parseWorkspaces(source?.workspaces);
      const migrated: SlackHookConfigState = {
        enabled: source?.enabled === true,
        telegramEnabled: false,
        xEnabled: false,
        feishuEnabled: false,
        discordEnabled: false,
        wecomEnabled: false,
        dingtalkEnabled: false,
        urlOverride: null,
        workspaces,
        bindingsCache: [],
        lifecycleAnnouncementOverride: null,
        telegramBindingCache: null,
        xBindingCache: null,
        feishuBindingCache: null,
        discordBindingCache: null,
        wecomBindingCache: null,
        dingtalkBindingCache: null,
        xDefaultWorkspace: null,
        telegramDefaultWorkspace: null,
        feishuDefaultWorkspace: null,
        discordDefaultWorkspace: null,
        wecomDefaultWorkspace: null,
        dingtalkDefaultWorkspace: null,
      };
      const legacyIds = rows.map((r) => (typeof r.id === 'string' ? r.id : '')).filter(Boolean);
      return { state: migrated, legacyIds, rowCount: rows.length };
    } catch (err) {
      log.warn(
        `legacy hook-connections migration failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  const EMPTY_ACCOUNT = (): AccountState => ({
    slack: {
      enabled: false,
      bindingsCache: [],
      lifecycleAnnouncementOverride: null,
    },
    telegram: { enabled: false, bindingCache: null, defaultWorkspace: null },
    x: { enabled: false, bindingCache: null, defaultWorkspace: null },
    feishu: { enabled: false, bindingCache: null, defaultWorkspace: null },
    discord: { enabled: false, bindingCache: null, defaultWorkspace: null },
    wecom: { enabled: false, bindingCache: null, defaultWorkspace: null },
    dingtalk: { enabled: false, bindingCache: null, defaultWorkspace: null },
  });

  function parseBindingsCache(raw: unknown): HookBindingCacheEntry[] {
    if (!Array.isArray(raw)) return [];
    const entries: HookBindingCacheEntry[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (typeof row.teamId !== 'string' || row.teamId.length === 0) continue;
      if (typeof row.slackUserId !== 'string' || row.slackUserId.length === 0) continue;
      entries.push({
        teamId: row.teamId,
        teamName: typeof row.teamName === 'string' ? row.teamName : null,
        slackUserId: row.slackUserId,
        slackUserName: typeof row.slackUserName === 'string' ? row.slackUserName : null,
      });
    }
    return entries;
  }

  function parseProviderBindingCache(raw: unknown): ProviderBindingCacheEntry | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    if (
      typeof row.bindingId !== 'string' ||
      !row.bindingId ||
      typeof row.principalId !== 'string' ||
      !row.principalId ||
      typeof row.scopeId !== 'string' ||
      !row.scopeId ||
      (row.scopeName !== null && (typeof row.scopeName !== 'string' || !row.scopeName))
    ) {
      return null;
    }
    return {
      ...(typeof row.tenantKey === 'string' ? { tenantKey: row.tenantKey } : {}),
      bindingId: row.bindingId,
      principalId: row.principalId,
      principalName: typeof row.principalName === 'string' ? row.principalName : null,
      scopeId: row.scopeId,
      scopeName: row.scopeName,
    };
  }

  function parseAccount(raw: unknown): AccountState {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return EMPTY_ACCOUNT();
    const row = raw as Record<string, unknown>;
    const slack =
      row.slack && typeof row.slack === 'object' && !Array.isArray(row.slack)
        ? (row.slack as Record<string, unknown>)
        : {};
    const telegram =
      row.telegram && typeof row.telegram === 'object' && !Array.isArray(row.telegram)
        ? (row.telegram as Record<string, unknown>)
        : {};
    const x =
      row.x && typeof row.x === 'object' && !Array.isArray(row.x)
        ? (row.x as Record<string, unknown>)
        : {};
    const feishu =
      row.feishu && typeof row.feishu === 'object' && !Array.isArray(row.feishu)
        ? (row.feishu as Record<string, unknown>)
        : {};
    const discord =
      row.discord && typeof row.discord === 'object' && !Array.isArray(row.discord)
        ? (row.discord as Record<string, unknown>)
        : {};
    const wecom =
      row.wecom && typeof row.wecom === 'object' && !Array.isArray(row.wecom)
        ? (row.wecom as Record<string, unknown>)
        : {};
    const dingtalk =
      row.dingtalk && typeof row.dingtalk === 'object' && !Array.isArray(row.dingtalk)
        ? (row.dingtalk as Record<string, unknown>)
        : {};
    return {
      slack: {
        enabled: slack.enabled === true,
        bindingsCache: parseBindingsCache(slack.bindingsCache),
        lifecycleAnnouncementOverride:
          typeof slack.lifecycleAnnouncementOverride === 'boolean'
            ? slack.lifecycleAnnouncementOverride
            : null,
        companionBotId: typeof slack.companionBotId === 'string' && slack.companionBotId.length <= 200 ? slack.companionBotId : null,
      },
      telegram: {
        enabled: telegram.enabled === true,
        companionBotId: typeof telegram.companionBotId === 'string' && telegram.companionBotId.length <= 200 ? telegram.companionBotId : null,
        bindingCache: parseProviderBindingCache(telegram.bindingCache),
        defaultWorkspace:
          typeof telegram.defaultWorkspace === 'string' ? telegram.defaultWorkspace : null,
      },
      x: {
        enabled: x.enabled === true,
        companionBotId: typeof x.companionBotId === 'string' && x.companionBotId.length <= 200
          ? x.companionBotId : null,
        bindingCache: parseProviderBindingCache(x.bindingCache),
        defaultWorkspace: typeof x.defaultWorkspace === 'string' ? x.defaultWorkspace : null,
      },
      feishu: {
        enabled: feishu.enabled === true,
        ...(isSettingsRecord(feishu.mentionedGroups) ? { mentionedGroups: Object.fromEntries(
          Object.entries(feishu.mentionedGroups).flatMap(([key, raw]) => {
            if (!Array.isArray(raw)) return [];
            const groups = raw.filter((group): group is FeishuMentionedGroup =>
              isSettingsRecord(group) && isFeishuGroupChatId(group.chatId) && typeof group.name === 'string' && !!group.name.trim());
            return [[key, groups]];
          }),
        ) } : {}),
        ...(isSettingsRecord(feishu.groupSettings) ? { groupSettings: Object.fromEntries(
          Object.entries(feishu.groupSettings).flatMap(([appId, raw]) => {
            const settings = parseFeishuGroupSettings(raw);
            return isFeishuAppId(appId) && settings ? [[appId, settings]] : [];
          }),
        ) } : {}),
        ...(typeof feishu.cardGeneration === 'number' && Number.isSafeInteger(feishu.cardGeneration) ? { cardGeneration: feishu.cardGeneration } : {}),
        companionBotId: typeof feishu.companionBotId === 'string' && feishu.companionBotId.length <= 200 ? feishu.companionBotId : null,
        bindingCache: parseProviderBindingCache(feishu.bindingCache),
        ...(Array.isArray(feishu.bindingsCache) ? { bindingsCache: feishu.bindingsCache.map(parseProviderBindingCache)
          .filter((row): row is ProviderBindingCacheEntry => row !== null) } : {}),
        defaultWorkspace:
          typeof feishu.defaultWorkspace === 'string' ? feishu.defaultWorkspace : null,
      },
      discord: {
        enabled: discord.enabled === true,
        companionBotId: typeof discord.companionBotId === 'string' && discord.companionBotId.length <= 200 ? discord.companionBotId : null,
        bindingCache: parseProviderBindingCache(discord.bindingCache),
        defaultWorkspace:
          typeof discord.defaultWorkspace === 'string' ? discord.defaultWorkspace : null,
      },
      wecom: {
        enabled: wecom.enabled === true,
        companionBotId: typeof wecom.companionBotId === 'string' && wecom.companionBotId.length <= 200 ? wecom.companionBotId : null,
        bindingCache: parseProviderBindingCache(wecom.bindingCache),
        defaultWorkspace:
          typeof wecom.defaultWorkspace === 'string' ? wecom.defaultWorkspace : null,
      },
      dingtalk: {
        enabled: dingtalk.enabled === true,
        companionBotId: typeof dingtalk.companionBotId === 'string' && dingtalk.companionBotId.length <= 200 ? dingtalk.companionBotId : null,
        bindingCache: parseProviderBindingCache(dingtalk.bindingCache),
        defaultWorkspace:
          typeof dingtalk.defaultWorkspace === 'string' ? dingtalk.defaultWorkspace : null,
      },
    };
  }

  function parseWorkspaces(raw: unknown, max: number = MAX_WORKSPACES): Record<string, string> {
    const workspaces: Record<string, string> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (Object.keys(workspaces).length === max) break;
        if (!isSafeWorkspaceAlias(k) || typeof v !== 'string') continue;
        const trimmed = v.trim();
        if (trimmed && path.isAbsolute(trimmed)) workspaces[k] = trimmed;
      }
    }
    return workspaces;
  }

  function fromLegacyState(state: SlackHookConfigState): StoredDocument {
    return {
      version: 2,
      urlOverride: state.urlOverride,
      workspaces: { ...state.workspaces },
      accounts: EMPTY_ACCOUNTS(),
      legacyAccount: {
        slack: {
          enabled: state.enabled,
          bindingsCache: state.bindingsCache.map((e) => ({ ...e })),
          lifecycleAnnouncementOverride: state.lifecycleAnnouncementOverride,
        },
        telegram: { enabled: false, bindingCache: null, defaultWorkspace: null },
        x: { enabled: false, bindingCache: null, defaultWorkspace: null },
        feishu: { enabled: false, bindingCache: null, defaultWorkspace: null },
        discord: { enabled: false, bindingCache: null, defaultWorkspace: null },
        wecom: { enabled: false, bindingCache: null, defaultWorkspace: null },
        dingtalk: { enabled: false, bindingCache: null, defaultWorkspace: null },
      },
    };
  }

  function readDocument(forWrite = false): StoredDocument {
    const empty = (): StoredDocument => ({
      version: 2,
      urlOverride: null,
      workspaces: {},
      accounts: EMPTY_ACCOUNTS(),
    });
    let text: string | null;
    try {
      if (requestAdmission) {
        const missing = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false }) === undefined;
        if (missing) {
          if (legacyFilePath && fs.lstatSync(legacyFilePath, { bigint: true, throwIfNoEntry: false })) {
            throw new Error('Official settings migration required');
          }
          return empty();
        }
        text = fs.readFileSync(filePath, 'utf-8');
      } else {
        text = readAtomicFileSync(filePath, { repair: false });
        if (text === null) {
          const migrated = migrateLegacy(forWrite);
          if (migrated) {
            const document = fromLegacyState(migrated.state);
            writeDocument(document);
            if (legacyFilePath) {
              try {
                fs.unlinkSync(legacyFilePath);
              } catch {
              }
            }
            try {
              cleanupLegacySecrets?.(migrated.legacyIds);
            } catch {
            }
            log.info(`migrated legacy hook-connections (${migrated.rowCount} rows) to slack-hook.json`);
            return document;
          }
          return empty();
        }
      }
    } catch (err) {
      if (requestAdmission) throw new Error('Unable to read official settings', { cause: err });
      log.warn(
        `read slack-hook config failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (forWrite) throw err;
      return empty();
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (err) {
      if (requestAdmission) throw new Error('Unable to read official settings', { cause: err });
      log.warn(
        `read slack-hook config failed (corrupt JSON): ${err instanceof Error ? err.message : String(err)}`,
      );
      if (forWrite) {
        throw new Error('slack-hook config file is corrupt; refusing to overwrite it', {
          cause: err,
        });
      }
      return empty();
    }

    if (requestAdmission && (!isSettingsRecord(raw) || raw.version !== 2 || !isSettingsRecord(raw.accounts)
      || raw.legacyAccount !== undefined)) {
      throw new Error('Unable to read official settings', {
        cause: new Error('Invalid or unmigrated official settings'),
      });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      log.warn('read slack-hook config failed (corrupt JSON): root must be an object');
      if (forWrite) {
        throw new Error('slack-hook config file is corrupt; refusing to overwrite it');
      }
      return empty();
    }
    const row = raw as Record<string, unknown>;
    const urlOverride =
      typeof row.urlOverride === 'string' && /^wss?:\/\/.+/.test(row.urlOverride)
        ? row.urlOverride
        : null;
    const workspaces = parseWorkspaces(row.workspaces);
    if (row.version === 2) {
      const accounts = EMPTY_ACCOUNTS();
      if (row.accounts && typeof row.accounts === 'object' && !Array.isArray(row.accounts)) {
        for (const [fingerprint, account] of Object.entries(
          row.accounts as Record<string, unknown>,
        )) {
          if (parseAccountFingerprint(fingerprint) !== null)
            accounts[fingerprint] = parseAccount(account);
        }
      }
      const retiredAliases = parseWorkspaces(row.retiredAliases, MAX_RETIRED_WORKSPACES);
      return {
        version: 2,
        urlOverride,
        workspaces,
        ...(Object.keys(retiredAliases).length > 0 ? { retiredAliases } : {}),
        ...(row.projectCatalogMigrated === true ? { projectCatalogMigrated: true } : {}),
        accounts,
        ...(row.legacyAccount !== undefined
          ? { legacyAccount: parseAccount(row.legacyAccount) }
          : {}),
      };
    }
    return fromLegacyState({
      enabled: row.enabled === true,
      telegramEnabled: false,
      xEnabled: false,
      feishuEnabled: false,
      discordEnabled: false,
      wecomEnabled: false,
      dingtalkEnabled: false,
      urlOverride,
      workspaces,
      bindingsCache: parseBindingsCache(row.bindingsCache),
      lifecycleAnnouncementOverride: null,
      telegramBindingCache: null,
      xBindingCache: null,
      feishuBindingCache: null,
      discordBindingCache: null,
      wecomBindingCache: null,
      dingtalkBindingCache: null,
      xDefaultWorkspace: null,
      telegramDefaultWorkspace: null,
      feishuDefaultWorkspace: null,
      discordDefaultWorkspace: null,
      wecomDefaultWorkspace: null,
      dingtalkDefaultWorkspace: null,
    });
  }

  function currentDocument(forWrite = false): {
    document: StoredDocument;
    fingerprint: string | null;
    changed: boolean;
  } {
    const document = readDocument(forWrite);
    const fingerprint = parseAccountFingerprint(deps.getAccountFingerprint?.() ?? null);
    let changed = false;
    if (fingerprint && document.legacyAccount) {
      document.accounts[fingerprint] ??= document.legacyAccount;
      delete document.legacyAccount;
      changed = true;
    }
    return { document, fingerprint, changed };
  }

  function isSelectableWorkspace(document: StoredDocument, alias: string): boolean {
    return (
      alias === HOOK_CHAT_WORKSPACE_ALIAS ||
      Object.prototype.hasOwnProperty.call(document.workspaces, alias)
    );
  }

  function pruneStaleDefaultWorkspaces(document: StoredDocument): boolean {
    let changed = false;
    const accounts = [...Object.values(document.accounts), document.legacyAccount];
    for (const account of accounts) {
      if (account === undefined) continue;
      for (const provider of ['telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk'] as const) {
        const alias = account[provider].defaultWorkspace;
        if (alias === null || alias === undefined) continue;
        if (isSelectableWorkspace(document, alias)) continue;
        account[provider].defaultWorkspace = null;
        changed = true;
      }
    }
    return changed;
  }

  function selectableDefaultWorkspace(
    document: StoredDocument,
    alias: string | null,
  ): string | null {
    return alias !== null && isSelectableWorkspace(document, alias) ? alias : null;
  }

  function viewOf(document: StoredDocument, fingerprint: string | null): SlackHookConfigState {
    const account = fingerprint
      ? (document.accounts[fingerprint] ?? EMPTY_ACCOUNT())
      : EMPTY_ACCOUNT();
    const defaultWorkspace =
      selectableDefaultWorkspace(document, account.feishu.defaultWorkspace) ??
      selectableDefaultWorkspace(document, account.telegram.defaultWorkspace) ??
      selectableDefaultWorkspace(document, account.x.defaultWorkspace) ??
      selectableDefaultWorkspace(document, account.discord.defaultWorkspace) ??
      selectableDefaultWorkspace(document, account.wecom.defaultWorkspace) ??
      selectableDefaultWorkspace(document, account.dingtalk.defaultWorkspace);
    return {
      enabled: account.slack.enabled,
      telegramEnabled: account.telegram.enabled,
      xEnabled: account.x.enabled,
      feishuEnabled: account.feishu.enabled,
      ...(account.feishu.mentionedGroups ? { feishuMentionedGroups: account.feishu.mentionedGroups } : {}),
      ...(account.feishu.groupSettings ? { feishuGroupSettings: account.feishu.groupSettings } : {}),
      ...(account.feishu.cardGeneration ? { feishuCardGeneration: account.feishu.cardGeneration } : {}),
      discordEnabled: account.discord.enabled,
      wecomEnabled: account.wecom.enabled,
      dingtalkEnabled: account.dingtalk.enabled,
      xCompanionBotId: account.x.companionBotId ?? null,
      companionBotIds: {
        slack: account.slack.companionBotId ?? null,
        telegram: account.telegram.companionBotId ?? null,
        feishu: account.feishu.companionBotId ?? null,
        discord: account.discord.companionBotId ?? null,
        x: account.x.companionBotId ?? null,
        wecom: account.wecom.companionBotId ?? null,
        dingtalk: account.dingtalk.companionBotId ?? null,
      },
      urlOverride: document.urlOverride,
      workspaces: { ...document.workspaces },
      retiredWorkspaces: { ...(document.retiredAliases ?? {}) },
      projectCatalogMigrated: document.projectCatalogMigrated === true,
      bindingsCache: account.slack.bindingsCache.map((entry) => ({ ...entry })),
      lifecycleAnnouncementOverride: account.slack.lifecycleAnnouncementOverride,
      telegramBindingCache: account.telegram.bindingCache
        ? { ...account.telegram.bindingCache }
        : null,
      xBindingCache: account.x.bindingCache ? { ...account.x.bindingCache } : null,
      feishuBindingCache: account.feishu.bindingCache
        ? { ...account.feishu.bindingCache }
        : null,
      ...(account.feishu.bindingsCache === undefined ? {} : { feishuBindingsCache: account.feishu.bindingsCache.map((row) => ({ ...row })) }),
      discordBindingCache: account.discord.bindingCache ? { ...account.discord.bindingCache } : null,
      wecomBindingCache: account.wecom.bindingCache ? { ...account.wecom.bindingCache } : null,
      dingtalkBindingCache: account.dingtalk.bindingCache ? { ...account.dingtalk.bindingCache } : null,
      xDefaultWorkspace: defaultWorkspace,
      telegramDefaultWorkspace: defaultWorkspace,
      feishuDefaultWorkspace: defaultWorkspace,
      discordDefaultWorkspace: defaultWorkspace,
      wecomDefaultWorkspace: defaultWorkspace,
      dingtalkDefaultWorkspace: defaultWorkspace,
    };
  }

  function read(): SlackHookConfigState {
    const current = currentDocument();
    if (current.changed) writeDocument(current.document);
    return viewOf(current.document, current.fingerprint);
  }

  function mutateAccount(mutator: (account: AccountState) => void): SlackHookConfigState {
    const fingerprint = parseAccountFingerprint(deps.getAccountFingerprint?.() ?? null);
    if (!fingerprint) return viewOf(readDocument(false), null);
    const current = currentDocument(true);
    const account = (current.document.accounts[fingerprint] ??= EMPTY_ACCOUNT());
    mutator(account);
    writeDocument(current.document);
    return viewOf(current.document, fingerprint);
  }
  function setCompanionBotId(provider: OfficialCompanionProvider, botId: string | null): SlackHookConfigState {
    if (!(OFFICIAL_COMPANION_PROVIDERS as readonly string[]).includes(provider)) {
      throw new HookConnectionValidationError('invalid companion provider');
    }
    if (botId !== null && (typeof botId !== 'string' || !botId.trim() || botId.length > 200)) {
      throw new HookConnectionValidationError('invalid companion id');
    }
    return mutateAccount((account) => {
      if (provider === 'feishu' && (account.feishu.companionBotId ?? null) !== botId)
        account.feishu.cardGeneration = (account.feishu.cardGeneration ?? 0) + 1;
      account[provider].companionBotId = botId;
    });
  }


  return {
    withWriteAdmission(admit, action, publication) {
      const priorPublication = onProjectPublication;
      onProjectPublication = publication;
      const previous = requestAdmission;
      requestAdmission = admit;
      try { return action(); } finally { requestAdmission = previous; onProjectPublication = priorPublication; }
    },
    commitPreferences(patch) {
      const current = read();
      const fingerprint = parseAccountFingerprint(deps.getAccountFingerprint?.());
      if (!fingerprint) throw new HookConnectionValidationError('account is not available');
      for (const key of ['telegramDefaultWorkspace', 'xDefaultWorkspace'] as const) {
        const alias = patch[key];
        if (alias !== undefined && alias !== null && !Object.hasOwn(current.workspaces, alias)) throw new HookConnectionValidationError('workspace is not configured');
      }
      const inspected = inspectSettingsJson(filePath, raw => raw);
      if (inspected.status !== 'ready' || !inspected.missing && inspected.raw.version !== 2) throw new HookConnectionValidationError('configuration is not readable');
      const document = structuredClone(inspected.missing ? { version: 2, workspaces: {}, accounts: {} } : inspected.raw);
      const accounts = (document.accounts ??= {}) as Record<string, Record<string, unknown>>;
      const account = accounts[fingerprint] ??= {};
      if (patch.lifecycleAnnouncementOverride !== undefined) ((account.slack ??= {}) as Record<string, unknown>).lifecycleAnnouncementOverride = patch.lifecycleAnnouncementOverride;
      if (patch.telegramDefaultWorkspace !== undefined) ((account.telegram ??= {}) as Record<string, unknown>).defaultWorkspace = patch.telegramDefaultWorkspace;
      if (patch.xDefaultWorkspace !== undefined) ((account.x ??= {}) as Record<string, unknown>).defaultWorkspace = patch.xDefaultWorkspace;
      writeDocument(document as unknown as StoredDocument);
      return { ...current, ...patch };
    },
    readInbox(fingerprint) {
      if (!parseAccountFingerprint(fingerprint)) return null;
      const inspection = inspectSettingsJson(filePath, raw => raw);
      if (inspection.status !== 'ready' || inspection.missing) return null;
      const raw = inspection.raw;
      if (raw.version !== 2 || !isSettingsRecord(raw.accounts) || !isSettingsRecord(raw.accounts[fingerprint])) return null;
      return viewOf({
        version: 2, urlOverride: null, workspaces: parseWorkspaces(raw.workspaces),
        accounts: { [fingerprint]: parseAccount(raw.accounts[fingerprint]) },
      }, fingerprint);
    },
    inspect(fingerprint) {
      if (!parseAccountFingerprint(fingerprint)) return { status: 'unavailable' };
      const inspection = inspectSettingsJson(filePath, (raw) => raw);
      if (inspection.status !== 'ready') return inspection;
      if (inspection.missing && legacyFilePath) {
        try { fs.lstatSync(legacyFilePath); return { status: 'migrationPending' }; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unreadable' }; }
      }
      const raw = inspection.raw;
      if (raw.version !== undefined && raw.version !== 1 && raw.version !== 2) return { status: 'unreadable' };
      if (!inspection.missing && (raw.version !== 2 || raw.legacyAccount !== undefined)) return { status: 'migrationPending' };
      if (raw.accounts !== undefined && !isSettingsRecord(raw.accounts)) return { status: 'unreadable' };
      const accountRaw = isSettingsRecord(raw.accounts) ? raw.accounts[fingerprint!] : undefined;
      if (accountRaw !== undefined && !isSettingsRecord(accountRaw)) return { status: 'unreadable' };
      try {
        validateOptionalSettingsFields(raw, { workspaces: isSettingsRecord, urlOverride: value => value === null || (typeof value === 'string' && /^wss?:\/\/.+/.test(value)) });
        if (isSettingsRecord(accountRaw)) for (const provider of ['slack', 'telegram', 'x']) {
          const value = accountRaw[provider];
          if (value === undefined) continue;
          if (!isSettingsRecord(value)) return { status: 'unreadable' };
          validateOptionalSettingsFields(value, { enabled: value => typeof value === 'boolean', lifecycleAnnouncementOverride: value => value === null || typeof value === 'boolean', defaultWorkspace: value => value === null || typeof value === 'string' });
        }
      } catch { return { status: 'unreadable' }; }
      const document: StoredDocument = {
        version: 2, urlOverride: typeof raw.urlOverride === 'string' && /^wss?:\/\/.+/.test(raw.urlOverride) ? raw.urlOverride : null,
        workspaces: parseWorkspaces(raw.workspaces), accounts: { [fingerprint!]: parseAccount(accountRaw) },
      };
      const view = viewOf(document, fingerprint);
      return { ...inspection, raw: { account: accountRaw ?? {}, ...(raw.urlOverride !== undefined ? { urlOverride: raw.urlOverride } : {}) }, value: {
        enabled: view.enabled, telegramEnabled: view.telegramEnabled, xEnabled: view.xEnabled,
        lifecycleAnnouncementOverride: view.lifecycleAnnouncementOverride,
        telegramDefaultWorkspace: view.telegramDefaultWorkspace, xDefaultWorkspace: view.xDefaultWorkspace, urlOverride: view.urlOverride,
      } };
    },
    get: () => read(),
    getStrict() {
      const current = currentDocument(true);
      if (current.changed) writeDocument(current.document);
      return viewOf(current.document, current.fingerprint);
    },
    effectiveUrl() {
      return read().urlOverride ?? deps.defaultUrl();
    },
    setEnabled(enabled) {
      return mutateAccount((account) => {
        account.slack.enabled = enabled;
      });
    },
    setProviderEnabled(provider, enabled) {
      return mutateAccount((account) => {
        account[provider].enabled = enabled;
      });
    },
    anyProviderEnabled() {
      const state = read();
      return (
        state.enabled || state.telegramEnabled || state.xEnabled || state.feishuEnabled || state.discordEnabled ||
        state.wecomEnabled || state.dingtalkEnabled
      );
    },
    setWorkspaces(workspaces) {
      const current = currentDocument(true);
      current.document.workspaces = validateWorkspaces(workspaces);
      pruneStaleDefaultWorkspaces(current.document);
      writeDocument(current.document);
      return viewOf(current.document, current.fingerprint);
    },
    applyProjectWorkspaces(plan) {
      const current = currentDocument(true);
      const workspaces = validateWorkspaces(plan.workspaces);
      const renamed = new Map(plan.renames.map((rename) => [rename.from, rename.to] as const));
      for (const account of [...Object.values(current.document.accounts), current.document.legacyAccount]) {
        if (account === undefined) continue;
        for (const provider of ['telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk'] as const) {
          const alias = account[provider].defaultWorkspace;
          const next = alias === null || alias === undefined ? undefined : renamed.get(alias);
          if (next !== undefined && Object.hasOwn(workspaces, next)) {
            account[provider].defaultWorkspace = next;
          }
        }
      }
      current.document.workspaces = workspaces;
      const retired = parseWorkspaces(plan.retired, MAX_RETIRED_WORKSPACES);
      if (Object.keys(retired).length > 0) current.document.retiredAliases = retired;
      else delete current.document.retiredAliases;
      pruneStaleDefaultWorkspaces(current.document);
      writeDocument(current.document);
      return viewOf(current.document, current.fingerprint);
    },
    markProjectCatalogMigrated() {
      const current = currentDocument(true);
      if (current.document.projectCatalogMigrated !== true) {
        current.document.projectCatalogMigrated = true;
        writeDocument(current.document);
      }
      return viewOf(current.document, current.fingerprint);
    },
    setBindingsCache(entries) {
      return mutateAccount((account) => {
        account.slack.bindingsCache = entries.map((e) => ({ ...e }));
      });
    },
    setLifecycleAnnouncementOverride(enabled) {
      return mutateAccount((account) => {
        account.slack.lifecycleAnnouncementOverride = enabled;
      });
    },
    observeFeishuGroup(appId, openId, context, channelName) {
      const { chatId, chatMode, mentioned } = context;
      if (!isFeishuGroupChatId(chatId) || chatMode === null) return;
      const fingerprint = parseAccountFingerprint(deps.getAccountFingerprint?.() ?? null);
      if (!fingerprint) return;
      const key = feishuGroupListKey(appId, openId);
      const current = currentDocument(true);
      const account = (current.document.accounts[fingerprint] ??= EMPTY_ACCOUNT());
      const groups = account.feishu.mentionedGroups?.[key] ?? [];
      const previous = groups.find(group => group.chatId === chatId);
      const name = channelName?.trim() || previous?.name || chatId;
      if (chatMode === 'group' ? (!mentioned && !previous) || previous?.name === name : !previous) return;
      const others = groups.filter(group => group.chatId !== chatId);
      const next = chatMode === 'group' ? [{ chatId, name }, ...others].slice(0, 500) : others;
      account.feishu.mentionedGroups = { ...account.feishu.mentionedGroups, [key]: next };
      writeDocument(current.document);
    },
    removeFeishuMentionedGroups(appId, openId, chatIds, activePrincipalIds) {
      const fingerprint = parseAccountFingerprint(deps.getAccountFingerprint?.() ?? null);
      if (!fingerprint) return false;
      const key = feishuGroupListKey(appId, openId);
      const current = currentDocument(true);
      const account = current.document.accounts[fingerprint];
      if (!account) return false;
      const groups = account.feishu.mentionedGroups?.[key] ?? [];
      const removed = new Set(groups.filter(group => chatIds.includes(group.chatId)).map(group => group.chatId));
      if (removed.size === 0) return false;
      const stillObserved = new Set<string>();
      for (const principalId of activePrincipalIds ?? []) {
        if (principalId === openId) continue;
        for (const group of account.feishu.mentionedGroups?.[feishuGroupListKey(appId, principalId)] ?? []) {
          stillObserved.add(group.chatId);
        }
      }
      const settings = account.feishu.groupSettings?.[appId];
      const overrides = Object.entries(settings?.overrides ?? {});
      const kept = overrides.filter(([id]) => !removed.has(id) || stillObserved.has(id));
      const changed = overrides.length !== kept.length;
      account.feishu.mentionedGroups = {
        ...account.feishu.mentionedGroups, [key]: groups.filter(group => !removed.has(group.chatId)),
      };
      if (settings && changed) account.feishu.groupSettings = {
        ...account.feishu.groupSettings, [appId]: { ...settings, overrides: Object.fromEntries(kept) },
      };
      writeDocument(current.document);
      return changed;
    },
    setFeishuGroupSettings(appId, settings) {
      return mutateAccount(account => {
        account.feishu.groupSettings = { ...account.feishu.groupSettings, [appId]: settings };
      });
    },
    setFeishuBindingsCache(entries) {
      return mutateAccount((account) => {
        account.feishu.bindingsCache = entries.map((row) => ({ ...row }));
        account.feishu.bindingCache = entries[0] ? { ...entries[0] } : null;
      });
    },
    setProviderBindingCache(provider, entry) {
      return mutateAccount((account) => {
        account[provider].bindingCache = entry ? { ...entry } : null;
        if (provider === 'feishu') delete account.feishu.bindingsCache;
      });
    },
    setProviderDefaultWorkspace(provider, alias) {
      const normalized = alias === null || alias === HOOK_CHAT_WORKSPACE_ALIAS ? null : alias;
      const current = currentDocument(true);
      if (normalized !== null && !Object.prototype.hasOwnProperty.call(current.document.workspaces, normalized)) {
        throw new HookConnectionValidationError(
          `workspace alias "${normalized}" is not configured`,
        );
      }
      void provider;
      if (!current.fingerprint) return viewOf(current.document, null);
      const account = (current.document.accounts[current.fingerprint] ??= EMPTY_ACCOUNT());
      account.feishu.defaultWorkspace = normalized;
      account.telegram.defaultWorkspace = normalized;
      account.x.defaultWorkspace = normalized;
      account.discord.defaultWorkspace = normalized;
      account.wecom.defaultWorkspace = normalized;
      account.dingtalk.defaultWorkspace = normalized;
      writeDocument(current.document);
      return viewOf(current.document, current.fingerprint);
    },
    setXCompanionBotId(botId) {
      return setCompanionBotId('x', botId);
    },
    setCompanionBotId,
  };
}
