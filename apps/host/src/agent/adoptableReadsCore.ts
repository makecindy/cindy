import { constants, lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  parseBlueBubblesConfig,
  TELEGRAM_DEFAULT_BEHAVIOR,
  type BlueBubblesConfig,
  type TelegramBehaviorConfig,
} from '@cindy/im';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  GROUP_BOT_IDLE_LIMIT_MAX,
  GROUP_BOT_IDLE_LIMIT_MIN,
  GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS,
  normalizeGroupBotRuntimeState,
  normalizeGroupBotSettings,
  type GroupBotSettingsEntry,
} from '../../../desktop/src/shared/groupBotSettings.js';
import {
  HOOK_WORKSPACE_ALIAS_RE,
  type HookWorkspaceProviderSourceEntry,
  type TelegramHookBehaviorState,
} from '../../../desktop/src/shared/hookControlIpc.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { throwHookPrefsError } from '../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { isBotImConnectionId, secretKeyPrefixFor } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import {
  inspectTelegramBehavior,
  inspectTelegramPersona,
  type TelegramPersonaConfig,
} from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { hookGroupMessages } from '../../../desktop/src/main/localDb/schema.js';
import { isSettingsRecord } from '../../../desktop/src/main/maker-host/inspect-settings-json.js';
import { locateDirectory, matchesPhysicalDirectory } from '../../../desktop/src/main/ownerDirectoryReadCore.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { pinDirectory } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { workspaceEntryIdentity } from '../../../desktop/src/main/workspace-migration/tree.js';
import { attestOpenFileWithinDirectory } from '../../../../packages/lizi-im/src/feishu/outbound.js';

const MAX_SETTINGS_BYTES = 1024 * 1024;
const MAX_BOT_IM_CONNECTIONS_BYTES = 256 * 1024;
const TELEGRAM_TOKEN_SECRET_KEY = 'telegram-bot-token';
const TELEGRAM_PERSONAL_WINDOW_PROVIDER = 'telegram-personal';
const WORKSPACE_PROVIDER_SOURCE_FILE = 'hook-workspace-provider-source.json';
const TELEGRAM_BEHAVIOR_FILE = 'telegram-bot-behavior.json';
const TELEGRAM_PERSONA_FILE = 'telegram-bot-persona.json';
const BOT_IM_CONNECTIONS_FILE = 'bot-im-connections.json';
const GROUP_BOT_SETTINGS_DIR = 'chat-group-bot-settings';
const SAFE_STORAGE_DIR = 'safe-storage';

const groupUuidSchema = z.string().uuid();

const groupBotModelRouteSchema = z.object({
  agentKind: z.enum(['claude-code', 'codex', 'pi', 'acp']),
  model: z.string().min(1),
  providerId: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  fastMode: z.boolean().optional(),
  modelGroup: z.string().nullable().optional(),
  agentDeviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).nullable().optional(),
}).nullable();

const groupBotSettingsSchema = z.object({
  projectMode: z.enum(['follow', 'project', 'none']).optional(),
  projectDir: z.string().nullable().optional(),
  modelRoute: groupBotModelRouteSchema.optional(),
  systemPrompt: z.string().max(GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS).optional(),
  allowGuestMemory: z.boolean().optional(),
  whoCanAsk: z.enum(['all', 'trusted']).optional(),
  trustedMemberIds: z.array(z.string()).optional(),
  guestPermission: z.enum(['chat', 'read-only-project', 'auto', 'same-as-owner']).optional(),
  idleGuestLimitEnabled: z.boolean().optional(),
  idleGuestLimitMax: z.number().int().min(GROUP_BOT_IDLE_LIMIT_MIN).max(GROUP_BOT_IDLE_LIMIT_MAX).optional(),
});

const groupBotRuntimeSchema = z.object({
  consecutiveGuestReplies: z.number().int().min(0).optional(),
  guestPaused: z.boolean().optional(),
  lastOwnerSeq: z.string().regex(/^\d+$/).nullable().optional(),
});

const groupBotFileSchema = z.object({
  version: z.literal(1).optional(),
  bots: z.record(z.string(), z.object({
    settings: groupBotSettingsSchema.optional(),
    runtime: groupBotRuntimeSchema.optional(),
  })),
});

export interface AdoptableOfficialTelegramManager {
  getTelegramBehavior(bindingId: string): Promise<TelegramHookBehaviorState>;
  snapshot(): {
    telegram?: {
      binding?: { state?: string; bindingId?: string | null } | null;
    } | null;
  };
}

export interface AdoptableOfficialConnection {
  officialSettings(): {
    manager: AdoptableOfficialTelegramManager;
    assertCurrent(): void;
  };
}

export interface AdoptableReadScope {
  readonly profileDir: string;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertDelivery(): void;
  captureCredentialCodec(): { decrypt(encoded: string): string } | null;
  captureOfficial(): AdoptableOfficialConnection | null;
  readDbSnapshot(): CurrentDbClientSnapshot | null;
}

export interface TelegramKnownGroupView {
  chatId: string;
  chatName: string | null;
  activation: 'mention' | 'always';
}

interface ProfileRoot {
  readonly physical: string;
  readonly identity: string;
  isCurrent(): boolean;
}

type PinnedFileRead =
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'ready'; readonly bytes: Buffer; readonly revision: string };

type ScopedSecretRead =
  | { readonly status: 'missing'; readonly revision: string }
  | { readonly status: 'value'; readonly value: string; readonly revision: string };

function captureProfileRoot(configured: string): ProfileRoot {
  try {
    const physical = realpathSync.native(configured);
    const stat = lstatSync(physical, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) throwIpcError('PERMISSION_DENIED', 'Profile directory is unavailable');
    const identity = workspaceEntryIdentity(stat);
    return {
      physical,
      identity,
      isCurrent() {
        try {
          return realpathSync.native(configured) === physical
            && workspaceEntryIdentity(lstatSync(physical, { bigint: true })) === identity;
        } catch {
          return false;
        }
      },
    };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'PERMISSION_DENIED') throw error;
    throwIpcError('PERMISSION_DENIED', 'Profile directory is unavailable');
  }
}

function directoryIdentitySync(dir: string): string | null {
  const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !stat.ino) throwIpcError('PERMISSION_DENIED', 'Directory identity changed');
  return `${stat.dev}:${stat.ino}`;
}

function requireOwnerId(owner: HostIpcOwnerStamp): string {
  if (!owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Account is unavailable');
  return owner.dataOwnerId;
}

async function resolveOwnerDirectory(
  profile: ProfileRoot,
  ownerId: string,
  check: () => void,
): Promise<{ root: string; exists: boolean }> {
  const root = ownerScopedPath(profile.physical, ownerId);
  let directory: { physical: string; exists: boolean };
  try {
    directory = await locateDirectory(root);
  } catch {
    throwIpcError('PERMISSION_DENIED', 'Account directory is unavailable');
  }
  check();
  const matches = await matchesPhysicalDirectory(directory.physical, root);
  check();
  if (!matches) throwIpcError('PERMISSION_DENIED', 'Account directory is unavailable');
  return { root, exists: directory.exists };
}

async function readPinnedFile(
  profile: ProfileRoot,
  containerDir: string,
  filePath: string,
  maxBytes: number,
  check: () => void,
): Promise<PinnedFileRead> {
  check();
  if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
  const parts = path.relative(profile.physical, filePath).split(path.sep);
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throwIpcError('PERMISSION_DENIED', 'Target path escaped profile directory');
  }
  const flags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const rootHandle = await fs.open(profile.physical, flags);
  try {
    const rootStat = await rootHandle.stat({ bigint: true });
    if (!rootStat.isDirectory() || workspaceEntryIdentity(rootStat) !== profile.identity) {
      throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    }
    const preStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!preStat) return { status: 'missing' };
    if (!preStat.isFile() || preStat.nlink !== 1n) return { status: 'unreadable' };
    let bytes: Buffer | null;
    try {
      bytes = await readBoundedFileNoFollow(filePath, maxBytes, {
        containWithin: containerDir,
        rejectHardLinks: true,
        nonBlocking: true,
        verifyContentStability: true,
        attestOpenFile: fd => attestOpenFileWithinDirectory(fd, rootHandle.fd, parts),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
      return { status: 'unreadable' };
    }
    check();
    if (!bytes) return { status: 'unreadable' };
    const postStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!postStat || !postStat.isFile() || postStat.nlink !== 1n
      || postStat.dev !== preStat.dev || postStat.ino !== preStat.ino
      || postStat.mtimeNs !== preStat.mtimeNs || postStat.size !== preStat.size) {
      return { status: 'unreadable' };
    }
    if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    return {
      status: 'ready',
      bytes,
      revision: `${postStat.dev}:${postStat.ino}:${postStat.mtimeNs}:${postStat.size}`,
    };
  } finally {
    await rootHandle.close();
  }
}

function isWorkspaceProviderSourceEntry(raw: unknown): raw is HookWorkspaceProviderSourceEntry {
  if (!isSettingsRecord(raw)) return false;
  return (
    (raw.channel === 'slack'
      || raw.channel === 'telegram'
      || raw.channel === 'x'
      || raw.channel === 'feishu'
      || raw.channel === 'shared')
    && (raw.teamId === null || (typeof raw.teamId === 'string' && raw.teamId.length > 0 && raw.teamId.length <= 64))
    && typeof raw.workspace === 'string'
    && HOOK_WORKSPACE_ALIAS_RE.test(raw.workspace)
    && typeof raw.providerId === 'string'
    && raw.providerId.length > 0
    && raw.providerId.length <= 128
    && (raw.agentDeviceId == null || (typeof raw.agentDeviceId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(raw.agentDeviceId)))
    && (raw.modelGroup == null || (typeof raw.modelGroup === 'string' && raw.modelGroup.length > 0 && raw.modelGroup.length <= 128))
  );
}

function cloneWorkspaceProviderSourceEntry(raw: HookWorkspaceProviderSourceEntry): HookWorkspaceProviderSourceEntry {
  const entry: HookWorkspaceProviderSourceEntry = {
    channel: raw.channel,
    teamId: raw.teamId,
    workspace: raw.workspace,
    providerId: raw.providerId,
  };
  if (Object.hasOwn(raw, 'agentDeviceId')) entry.agentDeviceId = raw.agentDeviceId;
  if (Object.hasOwn(raw, 'modelGroup')) entry.modelGroup = raw.modelGroup;
  return entry;
}

function botIdFromToken(token: string): number {
  const separator = token.indexOf(':');
  if (separator <= 0) return 0;
  const n = Number(token.slice(0, separator));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function refuseReadOnlyWrite(): never {
  throwIpcError('PRECONDITION_FAILED', 'Read-only credential access cannot write');
}

function readOwnerSecretReadOnly(
  profile: ProfileRoot,
  ownerId: string,
  secretName: string,
  scope: AdoptableReadScope,
): { read: ScopedSecretRead; verifyRevision(): void } {
  const codec = scope.captureCredentialCodec();
  if (!codec) throwIpcError('PRECONDITION_FAILED', 'Credentials unavailable');
  const ownerKey = dataOwnerStorageKey(ownerId);
  const storageDir = path.join(profile.physical, SAFE_STORAGE_DIR);
  const initialStorageId = directoryIdentitySync(storageDir);
  const pin = pinDirectory(profile.physical, profile.physical, { allowChildChanges: true });
  try {
    if (workspaceEntryIdentity(pin.stat) !== profile.identity) {
      throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    }
    const assertSecretEnv = () => {
      scope.assertCurrent();
      if (!profile.isCurrent() || directoryIdentitySync(storageDir) !== initialStorageId) {
        throwIpcError('PRECONDITION_FAILED', 'Credential storage changed');
      }
    };
    const store = createOwnerScopedImSecretStore({
      userDataDir: () => pin.path,
      ownerStorageKey: () => ownerKey,
      readOnlyRecovery: true,
      isAvailable() {
        assertSecretEnv();
        return true;
      },
      encrypt: refuseReadOnlyWrite,
      decrypt(encoded) {
        if (!encoded || Buffer.from(encoded, 'base64').toString('base64') !== encoded) {
          throwIpcError('PRECONDITION_FAILED', 'Stored credential is malformed');
        }
        assertSecretEnv();
        const plain = codec.decrypt(encoded);
        if (typeof plain !== 'string' || !plain) {
          throwIpcError('PRECONDITION_FAILED', 'Stored credential could not be decrypted');
        }
        assertSecretEnv();
        return plain;
      },
    });
    const inspectRevision = (source: typeof store) => {
      const inspectFile = (name: string) => {
        const file = source.scopedSecretPath(name);
        if (!file) throwIpcError('PRECONDITION_FAILED', 'Invalid credential path');
        const legacy = path.join(path.dirname(file), `${name}.enc`);
        for (const sibling of [`${file}.bak`, legacy, `${legacy}.bak`]) {
          if (lstatSync(sibling, { bigint: true, throwIfNoEntry: false })) {
            throwIpcError('PRECONDITION_FAILED', 'Unsettled credential backup detected');
          }
        }
        const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1n)) {
          throwIpcError('PRECONDITION_FAILED', 'Unsupported credential file');
        }
        return stat;
      };
      const binding = secretName === TELEGRAM_TOKEN_SECRET_KEY ? inspectFile('telegram-bot-binding') : undefined;
      const standalone = inspectFile(secretName);
      const active = binding ?? standalone;
      let token: string;
      try {
        token = source.revision(secretName);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'Stored credential is unavailable');
      }
      const missing = token === 'missing';
      if (!binding && missing !== !standalone) {
        throwIpcError('PRECONDITION_FAILED', 'Credential state changed');
      }
      const revision = active
        ? `${binding ? 'binding' : 'standalone'}:${active.dev}:${active.ino}:${active.ctimeNs}:${token}`
        : token;
      return { missing, revision };
    };
    const before = inspectRevision(store);
    const result = store.secrets.readResult?.(secretName);
    if (!result || result.kind === 'error' || (result.kind === 'missing') !== before.missing) {
      throwIpcError('PRECONDITION_FAILED', 'Stored credential is unavailable');
    }
    const after = inspectRevision(store);
    if (after.revision !== before.revision) throwIpcError('PRECONDITION_FAILED', 'Credential changed during read');
    assertSecretEnv();
    const verifyRevision = () => {
      const checkPin = pinDirectory(profile.physical, profile.physical, { allowChildChanges: true });
      try {
        if (workspaceEntryIdentity(checkPin.stat) !== profile.identity) {
          throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
        }
        if (directoryIdentitySync(storageDir) !== initialStorageId) {
          throwIpcError('PRECONDITION_FAILED', 'Credential storage changed');
        }
        const checkStore = createOwnerScopedImSecretStore({
          userDataDir: () => checkPin.path,
          ownerStorageKey: () => ownerKey,
          readOnlyRecovery: true,
          isAvailable: () => true,
          encrypt: refuseReadOnlyWrite,
          decrypt: refuseReadOnlyWrite,
        });
        if (inspectRevision(checkStore).revision !== before.revision) {
          throwIpcError('PRECONDITION_FAILED', 'Credential changed during read');
        }
      } finally {
        checkPin.close();
      }
    };
    return {
      read: result.kind === 'missing'
        ? { status: 'missing', revision: before.revision }
        : { status: 'value', value: result.value, revision: before.revision },
      verifyRevision,
    };
  } finally {
    pin.close();
  }
}

async function readNormalizedTelegramBehavior(
  profile: ProfileRoot,
  ownerDir: { root: string; exists: boolean },
  check: () => void,
): Promise<TelegramBehaviorConfig> {
  if (!ownerDir.exists) return { ...TELEGRAM_DEFAULT_BEHAVIOR };
  const filePath = path.join(ownerDir.root, TELEGRAM_BEHAVIOR_FILE);
  const pinned = await readPinnedFile(profile, ownerDir.root, filePath, MAX_SETTINGS_BYTES, check);
  if (pinned.status !== 'ready') return { ...TELEGRAM_DEFAULT_BEHAVIOR };
  const dirPin = pinDirectory(profile.physical, ownerDir.root, { allowChildChanges: true });
  try {
    const stat = lstatSync(path.join(dirPin.path, TELEGRAM_BEHAVIOR_FILE), { bigint: true, throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.nlink !== 1n
      || `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}` !== pinned.revision) {
      return { ...TELEGRAM_DEFAULT_BEHAVIOR };
    }
    const inspected = inspectTelegramBehavior(dirPin.path);
    return inspected.status === 'ready' ? inspected.value : { ...TELEGRAM_DEFAULT_BEHAVIOR };
  } finally {
    dirPin.close();
  }
}

export function createAdoptableReadsCore() {
  async function readWorkspaceProviderSources(
    scope: AdoptableReadScope,
  ): Promise<{ entries: HookWorkspaceProviderSourceEntry[] }> {
    scope.assertCurrent();
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const ownerDir = await resolveOwnerDirectory(profile, ownerId, scope.assertCurrent);
    if (!ownerDir.exists) {
      scope.assertDelivery();
      return { entries: [] };
    }
    const filePath = path.join(ownerDir.root, WORKSPACE_PROVIDER_SOURCE_FILE);
    const pinned = await readPinnedFile(profile, ownerDir.root, filePath, MAX_SETTINGS_BYTES, scope.assertCurrent);
    if (pinned.status !== 'ready') {
      scope.assertDelivery();
      return { entries: [] };
    }
    let entries: HookWorkspaceProviderSourceEntry[] = [];
    try {
      const parsed: unknown = JSON.parse(pinned.bytes.toString('utf8'));
      if (isSettingsRecord(parsed) && Array.isArray(parsed.entries)) {
        entries = parsed.entries
          .filter(isWorkspaceProviderSourceEntry)
          .map(cloneWorkspaceProviderSourceEntry);
      }
    } catch {
      entries = [];
    }
    if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    scope.assertDelivery();
    return { entries };
  }

  async function readTelegramBehavior(scope: AdoptableReadScope): Promise<TelegramBehaviorConfig> {
    scope.assertCurrent();
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const ownerDir = await resolveOwnerDirectory(profile, ownerId, scope.assertCurrent);
    const value = await readNormalizedTelegramBehavior(profile, ownerDir, scope.assertCurrent);
    if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    scope.assertDelivery();
    return value;
  }

  async function readTelegramPersona(scope: AdoptableReadScope): Promise<TelegramPersonaConfig> {
    scope.assertCurrent();
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const ownerDir = await resolveOwnerDirectory(profile, ownerId, scope.assertCurrent);
    if (!ownerDir.exists) {
      scope.assertDelivery();
      return { botName: '', soul: '' };
    }
    const filePath = path.join(ownerDir.root, TELEGRAM_PERSONA_FILE);
    const pinned = await readPinnedFile(profile, ownerDir.root, filePath, MAX_SETTINGS_BYTES, scope.assertCurrent);
    let value: TelegramPersonaConfig = { botName: '', soul: '' };
    if (pinned.status === 'ready') {
      const dirPin = pinDirectory(profile.physical, ownerDir.root, { allowChildChanges: true });
      try {
        const stat = lstatSync(path.join(dirPin.path, TELEGRAM_PERSONA_FILE), { bigint: true, throwIfNoEntry: false });
        if (stat && stat.isFile() && stat.nlink === 1n
          && `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}` === pinned.revision) {
          const inspected = inspectTelegramPersona(dirPin.path);
          if (inspected.status === 'ready') value = { botName: inspected.value.botName, soul: inspected.value.soul };
        }
      } finally {
        dirPin.close();
      }
    }
    if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    scope.assertDelivery();
    return value;
  }

  async function listTelegramGroups(scope: AdoptableReadScope): Promise<{ groups: TelegramKnownGroupView[] }> {
    scope.assertCurrent();
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const dbSnapshot = scope.readDbSnapshot();
    if (!dbSnapshot || dbSnapshot.userId !== ownerId) {
      throwIpcError('PRECONDITION_FAILED', 'Account database unavailable');
    }
    const ownerDir = await resolveOwnerDirectory(profile, ownerId, scope.assertCurrent);
    const secret = readOwnerSecretReadOnly(profile, ownerId, TELEGRAM_TOKEN_SECRET_KEY, scope);
    if (secret.read.status === 'missing') {
      secret.verifyRevision();
      if (scope.readDbSnapshot() !== dbSnapshot) throwIpcError('PRECONDITION_FAILED', 'Account database changed');
      if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
      scope.assertDelivery();
      return { groups: [] };
    }
    const botId = botIdFromToken(secret.read.value.trim());
    if (!botId) {
      secret.verifyRevision();
      if (scope.readDbSnapshot() !== dbSnapshot) throwIpcError('PRECONDITION_FAILED', 'Account database changed');
      if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
      scope.assertDelivery();
      return { groups: [] };
    }
    const provider = `${TELEGRAM_PERSONAL_WINDOW_PROVIDER}:${botId}`;
    const rows = await dbSnapshot.client.drizzle
      .select({
        chatId: hookGroupMessages.chatId,
        chatName: sql<string | null>`max(${hookGroupMessages.chatName})`,
      })
      .from(hookGroupMessages)
      .where(eq(hookGroupMessages.provider, provider))
      .groupBy(hookGroupMessages.chatId)
      .orderBy(sql`max(${hookGroupMessages.sentAt}) desc`)
      .limit(50);
    scope.assertCurrent();
    if (scope.readDbSnapshot() !== dbSnapshot) throwIpcError('PRECONDITION_FAILED', 'Account database changed');
    const behavior = await readNormalizedTelegramBehavior(profile, ownerDir, scope.assertCurrent);
    secret.verifyRevision();
    if (scope.readDbSnapshot() !== dbSnapshot) throwIpcError('PRECONDITION_FAILED', 'Account database changed');
    if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    const activation = behavior.groupActivation ?? {};
    const groups: TelegramKnownGroupView[] = rows.map(row => ({
      chatId: row.chatId,
      chatName: row.chatName,
      activation: activation[row.chatId] === 'always' ? 'always' : 'mention',
    }));
    scope.assertDelivery();
    return { groups };
  }

  async function readOfficialTelegramBehavior(
    scope: AdoptableReadScope,
    payload: unknown,
  ): Promise<{ behavior: TelegramHookBehaviorState }> {
    scope.assertCurrent();
    const bindingId = requireString(requireObject(payload).bindingId, 'bindingId');
    if (bindingId.length > 256) throwIpcError('INVALID_PARAMS', 'bindingId is invalid');
    const official = scope.captureOfficial();
    if (!official) throwIpcError('HOOK_NOT_CONNECTED', 'Official Telegram is not connected');
    const settings = official.officialSettings();
    const manager = settings.manager;
    const assertOfficialSame = () => {
      scope.assertCurrent();
      if (scope.captureOfficial() !== official) {
        throwIpcError('PRECONDITION_FAILED', 'Official IM connection changed');
      }
      settings.assertCurrent();
      if (official.officialSettings().manager !== manager) {
        throwIpcError('PRECONDITION_FAILED', 'Official IM connection changed');
      }
    };
    let behavior: TelegramHookBehaviorState;
    try {
      behavior = await manager.getTelegramBehavior(bindingId);
    } catch (err) {
      throwHookPrefsError(err);
    }
    assertOfficialSame();
    const activeBinding = manager.snapshot().telegram?.binding;
    if (
      activeBinding?.state !== 'confirmed'
      || activeBinding.bindingId !== bindingId
      || behavior.bindingId !== bindingId
    ) {
      throwIpcError('HOOK_NOT_CONNECTED', 'Official Telegram binding changed');
    }
    scope.assertDelivery();
    return {
      behavior: {
        bound: behavior.bound,
        bindingId: behavior.bindingId,
        emojiReactions: behavior.emojiReactions,
        replyQuoteDm: behavior.replyQuoteDm,
        replyQuoteGroup: behavior.replyQuoteGroup,
        groupActivation: { ...behavior.groupActivation },
      },
    };
  }

  async function readIMessageConfig(scope: AdoptableReadScope, payload: unknown): Promise<BlueBubblesConfig> {
    scope.assertCurrent();
    const id = requireObject(payload).id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const ownerDir = await resolveOwnerDirectory(profile, ownerId, scope.assertCurrent);
    if (!ownerDir.exists) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    const connectionsPath = path.join(ownerDir.root, BOT_IM_CONNECTIONS_FILE);
    if (lstatSync(`${connectionsPath}.bak`, { bigint: true, throwIfNoEntry: false })) {
      throwIpcError('PRECONDITION_FAILED', 'Unsettled connection store backup detected');
    }
    const pinned = await readPinnedFile(profile, ownerDir.root, connectionsPath, MAX_BOT_IM_CONNECTIONS_BYTES, scope.assertCurrent);
    if (pinned.status === 'missing') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    if (pinned.status === 'unreadable') throwIpcError('PRECONDITION_FAILED', 'Connection store is unreadable');
    let parsedDoc: unknown;
    try {
      parsedDoc = JSON.parse(pinned.bytes.toString('utf8'));
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'Connection store is unreadable');
    }
    if (!isSettingsRecord(parsedDoc) || !isSettingsRecord(parsedDoc.connections)) {
      throwIpcError('PRECONDITION_FAILED', 'Connection store is unreadable');
    }
    const rawRecord = parsedDoc.connections[id];
    if (!isSettingsRecord(rawRecord) || rawRecord.channel !== 'imessage') {
      throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    }
    const secretName = `${secretKeyPrefixFor(id)}bluebubbles-config`;
    let secret: ReturnType<typeof readOwnerSecretReadOnly>;
    try {
      secret = readOwnerSecretReadOnly(profile, ownerId, secretName, scope);
    } catch (error) {
      scope.assertCurrent();
      if (error && typeof error === 'object' && 'code' in error && error.code === 'PERMISSION_DENIED') throw error;
      throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING');
    }
    if (secret.read.status === 'missing') {
      throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING');
    }
    let config: BlueBubblesConfig;
    try {
      config = parseBlueBubblesConfig(JSON.parse(secret.read.value));
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING');
    }
    const recheck = lstatSync(connectionsPath, { bigint: true, throwIfNoEntry: false });
    if (!recheck || !recheck.isFile() || recheck.nlink !== 1n
      || `${recheck.dev}:${recheck.ino}:${recheck.mtimeNs}:${recheck.size}` !== pinned.revision) {
      throwIpcError('PRECONDITION_FAILED', 'Connection store changed during read');
    }
    secret.verifyRevision();
    if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    scope.assertDelivery();
    return config;
  }

  async function listGroupBotSettings(
    scope: AdoptableReadScope,
    rawGroupId: unknown,
  ): Promise<Record<string, GroupBotSettingsEntry>> {
    scope.assertCurrent();
    const parsedGroupId = groupUuidSchema.safeParse(rawGroupId);
    if (!parsedGroupId.success) throwIpcError('INVALID_PARAMS', 'groupId must be a valid UUID');
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const ownerDir = await resolveOwnerDirectory(profile, ownerId, scope.assertCurrent);
    if (!ownerDir.exists) {
      scope.assertDelivery();
      return {};
    }
    const settingsDir = path.join(ownerDir.root, GROUP_BOT_SETTINGS_DIR);
    let located: { physical: string; exists: boolean };
    try {
      located = await locateDirectory(settingsDir);
    } catch {
      throwIpcError('PERMISSION_DENIED', 'Group bot settings directory is unavailable');
    }
    scope.assertCurrent();
    const matches = await matchesPhysicalDirectory(located.physical, settingsDir);
    scope.assertCurrent();
    if (!matches) throwIpcError('PERMISSION_DENIED', 'Group bot settings directory is unavailable');
    if (!located.exists) {
      scope.assertDelivery();
      return {};
    }
    const filePath = path.join(settingsDir, `${parsedGroupId.data}.json`);
    const pinned = await readPinnedFile(profile, settingsDir, filePath, MAX_SETTINGS_BYTES, scope.assertCurrent);
    if (pinned.status !== 'ready') {
      scope.assertDelivery();
      return {};
    }
    const result: Record<string, GroupBotSettingsEntry> = {};
    try {
      const parsed = groupBotFileSchema.safeParse(JSON.parse(pinned.bytes.toString('utf8')));
      if (parsed.success) {
        for (const [botId, entry] of Object.entries(parsed.data.bots)) {
          result[botId] = {
            settings: normalizeGroupBotSettings(entry.settings),
            runtime: normalizeGroupBotRuntimeState(entry.runtime),
          };
        }
      }
    } catch {
      for (const key of Object.keys(result)) delete result[key];
    }
    if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    scope.assertDelivery();
    return result;
  }

  return {
    readWorkspaceProviderSources,
    readTelegramBehavior,
    readTelegramPersona,
    listTelegramGroups,
    readOfficialTelegramBehavior,
    readIMessageConfig,
    listGroupBotSettings,
  };
}
