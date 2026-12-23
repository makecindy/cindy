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
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  throwHookPrefsError,
  type OfficialBindingManager,
} from '../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { isBotImConnectionId, secretKeyPrefixFor } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import {
  OWNER_NAMESPACE_CLAIM_MARKER,
  parseOwnerNamespaceClaim,
  readLegacyImOwnerKey,
} from '../../../desktop/src/main/legacyOwnerMarkersCore.js';
import {
  inspectTelegramBehavior,
  inspectTelegramPersona,
  type TelegramPersonaConfig,
} from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { hookGroupMessages } from '../../../desktop/src/main/localDb/schema.js';
import {
  inspectSettingsJson,
  isSettingsRecord,
  type SettingsJsonInspection,
} from '../../../desktop/src/main/maker-host/inspect-settings-json.js';
import { locateDirectory, matchesPhysicalDirectory } from '../../../desktop/src/main/ownerDirectoryReadCore.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { pinDirectory } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { workspaceEntryIdentity } from '../../../desktop/src/main/workspace-migration/tree.js';
import { attestOpenFileWithinDirectory } from '../../../../packages/lizi-im/src/feishu/outbound.js';

const MAX_SETTINGS_BYTES = 1024 * 1024;
const MAX_BOT_IM_CONNECTIONS_BYTES = 256 * 1024;
const KNOWN_GROUPS_LIMIT = 50;
const TELEGRAM_TOKEN_SECRET = 'telegram-bot-token';
const TELEGRAM_BINDING_SECRET = 'telegram-bot-binding';
const TELEGRAM_PERSONAL_WINDOW_PROVIDER = 'telegram-personal';
const WORKSPACE_PROVIDER_SOURCE_FILE = 'hook-workspace-provider-source.json';
const TELEGRAM_BEHAVIOR_FILE = 'telegram-bot-behavior.json';
const TELEGRAM_PERSONA_FILE = 'telegram-bot-persona.json';
const BOT_IM_CONNECTIONS_FILE = 'bot-im-connections.json';
const GROUP_BOT_SETTINGS_DIR = 'chat-group-bot-settings';
const SAFE_STORAGE_DIR = 'safe-storage';
const ADOPTION_PROOF_RE = /^[a-f0-9]{64}$/;
const AGENT_DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const groupIdSchema = z.string().uuid();

const groupBotFileSchema = z.object({
  version: z.literal(1).optional(),
  bots: z.record(z.string(), z.object({
    settings: z.object({
      projectMode: z.enum(['follow', 'project', 'none']).optional(),
      projectDir: z.string().nullable().optional(),
      modelRoute: z.object({
        agentKind: z.enum(['claude-code', 'codex', 'pi', 'acp']),
        model: z.string().min(1),
        providerId: z.string().nullable().optional(),
        effort: z.string().nullable().optional(),
        fastMode: z.boolean().optional(),
        modelGroup: z.string().nullable().optional(),
        agentDeviceId: z.string().regex(AGENT_DEVICE_ID_RE).nullable().optional(),
      }).nullable().optional(),
      systemPrompt: z.string().max(GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS).optional(),
      allowGuestMemory: z.boolean().optional(),
      whoCanAsk: z.enum(['all', 'trusted']).optional(),
      trustedMemberIds: z.array(z.string()).optional(),
      guestPermission: z.enum(['chat', 'read-only-project', 'auto', 'same-as-owner']).optional(),
      idleGuestLimitEnabled: z.boolean().optional(),
      idleGuestLimitMax: z.number().int().min(GROUP_BOT_IDLE_LIMIT_MIN).max(GROUP_BOT_IDLE_LIMIT_MAX).optional(),
    }).optional(),
    runtime: z.object({
      consecutiveGuestReplies: z.number().int().min(0).optional(),
      guestPaused: z.boolean().optional(),
      lastOwnerSeq: z.string().regex(/^\d+$/).nullable().optional(),
    }).optional(),
  })),
});

export interface ImHookReadsOfficialConnection {
  manager(): Pick<OfficialBindingManager, 'getTelegramBehavior' | 'snapshot'>;
  officialSettings(): { assertCurrent(): void };
}

export interface ImHookReadScope {
  readonly profileDir: string;
  readonly owner: HostIpcOwnerStamp;
  assertCurrent(): void;
  captureCredentialCodec(): { decrypt(encoded: string): string } | null;
  captureOfficial(): ImHookReadsOfficialConnection | null;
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
  assertCurrent(): void;
}

type PinnedFileRead =
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'changed' }
  | { readonly status: 'ready'; readonly bytes: Buffer; readonly revision: string };

type SecretRead =
  | { readonly status: 'missing' }
  | { readonly status: 'value'; readonly value: string };

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function rejectConcurrentChange(): never {
  throwIpcError('PRECONDITION_FAILED', 'Settings changed during read');
}

function fileRevision(stat: { dev: bigint; ino: bigint; mtimeNs: bigint; size: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

function captureProfileRoot(configured: string): ProfileRoot {
  let physical: string;
  let identity: string;
  try {
    physical = realpathSync.native(configured);
    const stat = lstatSync(physical, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) throw new Error('not a directory');
    identity = workspaceEntryIdentity(stat);
  } catch {
    throwIpcError('PERMISSION_DENIED', 'Profile directory is unavailable');
  }
  return {
    physical,
    identity,
    assertCurrent() {
      let same = false;
      try {
        same = realpathSync.native(configured) === physical
          && workspaceEntryIdentity(lstatSync(physical, { bigint: true })) === identity;
      } catch {
        same = false;
      }
      if (!same) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    },
  };
}

function directoryIdentity(dir: string): string | null {
  const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !stat.ino) throwIpcError('PERMISSION_DENIED', 'Directory identity changed');
  return `${stat.dev}:${stat.ino}`;
}

function requireOwnerId(owner: HostIpcOwnerStamp): string {
  if (!owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Account is unavailable');
  return owner.dataOwnerId;
}

async function resolveDirectory(
  dir: string,
  check: () => void,
): Promise<boolean> {
  let located: { physical: string; exists: boolean };
  try {
    located = await locateDirectory(dir);
  } catch {
    throwIpcError('PERMISSION_DENIED', 'Account directory is unavailable');
  }
  check();
  const matches = await matchesPhysicalDirectory(located.physical, dir);
  check();
  if (!matches) throwIpcError('PERMISSION_DENIED', 'Account directory is unavailable');
  return located.exists;
}

async function resolveOwnerRoot(profile: ProfileRoot, ownerId: string, check: () => void) {
  const root = ownerScopedPath(profile.physical, ownerId);
  return { root, exists: await resolveDirectory(root, check) };
}

async function readPinnedFile(
  profile: ProfileRoot,
  containerDir: string,
  filePath: string,
  maxBytes: number,
  check: () => void,
): Promise<PinnedFileRead> {
  check();
  profile.assertCurrent();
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
    const before = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!before) return { status: 'missing' };
    if (!before.isFile() || before.nlink !== 1n) return { status: 'unreadable' };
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
      const code = errorCode(error);
      return code === 'ENOENT' || code === 'FILE_CONTENT_CHANGED' ? { status: 'changed' } : { status: 'unreadable' };
    }
    check();
    if (!bytes) return { status: 'unreadable' };
    const after = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!after || !after.isFile() || after.nlink !== 1n || fileRevision(after) !== fileRevision(before)) {
      return { status: 'changed' };
    }
    profile.assertCurrent();
    return { status: 'ready', bytes, revision: fileRevision(after) };
  } finally {
    await rootHandle.close();
  }
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

function isWorkspaceProviderSource(raw: unknown): raw is HookWorkspaceProviderSourceEntry & { adoptionProof?: string } {
  if (!isSettingsRecord(raw)) return false;
  return (raw.channel === 'slack' || raw.channel === 'telegram' || raw.channel === 'x'
      || raw.channel === 'feishu' || raw.channel === 'shared')
    && (raw.teamId === null || (typeof raw.teamId === 'string' && raw.teamId.length > 0 && raw.teamId.length <= 64))
    && typeof raw.workspace === 'string'
    && HOOK_WORKSPACE_ALIAS_RE.test(raw.workspace)
    && typeof raw.providerId === 'string'
    && raw.providerId.length > 0
    && raw.providerId.length <= 128
    && (raw.agentDeviceId == null || (typeof raw.agentDeviceId === 'string' && AGENT_DEVICE_ID_RE.test(raw.agentDeviceId)))
    && (raw.modelGroup == null || (typeof raw.modelGroup === 'string' && raw.modelGroup.length > 0 && raw.modelGroup.length <= 128))
    && (raw.adoptionProof === undefined || (typeof raw.adoptionProof === 'string' && ADOPTION_PROOF_RE.test(raw.adoptionProof)));
}

function publicWorkspaceProviderSource(raw: HookWorkspaceProviderSourceEntry): HookWorkspaceProviderSourceEntry {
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

function telegramBotId(token: string): string | null {
  const separator = token.indexOf(':');
  if (separator <= 0) return null;
  const id = Number(token.slice(0, separator));
  return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

function refuseWrite(): never {
  throwIpcError('PRECONDITION_FAILED', 'Read-only credential access cannot write');
}

function legacySecretsClaimableBy(profile: ProfileRoot, ownerKey: string): boolean {
  const imOwner = readLegacyImOwnerKey(profile.physical);
  if (imOwner !== undefined) return imOwner === ownerKey;
  const claim = inspectSettingsJson(
    path.join(profile.physical, OWNER_NAMESPACE_CLAIM_MARKER),
    raw => parseOwnerNamespaceClaim(raw),
    4096,
  );
  return claim.status === 'ready' && claim.value?.ownerKey === ownerKey && claim.value.complete;
}

function readOwnerSecret(
  profile: ProfileRoot,
  ownerId: string,
  secretName: string,
  scope: ImHookReadScope,
): { read: SecretRead; assertUnchanged(): void } {
  const codec = scope.captureCredentialCodec();
  const ownerKey = dataOwnerStorageKey(ownerId);
  const storageDir = path.join(profile.physical, SAFE_STORAGE_DIR);
  const storageIdentity = directoryIdentity(storageDir);
  const assertStorage = () => {
    scope.assertCurrent();
    profile.assertCurrent();
    if (directoryIdentity(storageDir) !== storageIdentity) {
      throwIpcError('PRECONDITION_FAILED', 'Credential storage changed');
    }
  };
  const openStore = (pinnedProfile: string, decrypt: (encoded: string) => string) => createOwnerScopedImSecretStore({
    userDataDir: () => pinnedProfile,
    ownerStorageKey: () => ownerKey,
    readOnlyRecovery: true,
    isAvailable() {
      assertStorage();
      return true;
    },
    encrypt: refuseWrite,
    decrypt,
  });
  const legacyClaimable = legacySecretsClaimableBy(profile, ownerKey);
  const inspect = (store: ReturnType<typeof openStore>) => {
    const inspectFile = (name: string) => {
      const file = store.scopedSecretPath(name);
      if (!file) throwIpcError('PRECONDITION_FAILED', 'Invalid credential path');
      const legacy = path.join(path.dirname(file), `${name}.enc`);
      const unsettled = legacyClaimable ? [`${file}.bak`, legacy, `${legacy}.bak`] : [`${file}.bak`];
      for (const sibling of unsettled) {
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
    const binding = secretName === TELEGRAM_TOKEN_SECRET ? inspectFile(TELEGRAM_BINDING_SECRET) : undefined;
    const standalone = inspectFile(secretName);
    const active = binding ?? standalone;
    let token: string;
    try {
      token = store.revision(secretName);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'Stored credential is unavailable');
    }
    const missing = token === 'missing';
    if (!binding && missing !== !standalone) throwIpcError('PRECONDITION_FAILED', 'Credential state changed');
    return {
      missing,
      revision: active ? `${binding ? 'binding' : 'standalone'}:${active.dev}:${active.ino}:${active.ctimeNs}:${token}` : token,
    };
  };
  const pinnedRevision = () => {
    const pin = pinDirectory(profile.physical, profile.physical, { allowChildChanges: true });
    try {
      if (workspaceEntryIdentity(pin.stat) !== profile.identity) {
        throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
      }
      assertStorage();
      return inspect(openStore(pin.path, refuseWrite)).revision;
    } finally {
      pin.close();
    }
  };
  const pin = pinDirectory(profile.physical, profile.physical, { allowChildChanges: true });
  try {
    if (workspaceEntryIdentity(pin.stat) !== profile.identity) {
      throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    }
    const store = openStore(pin.path, encoded => {
      if (!encoded || Buffer.from(encoded, 'base64').toString('base64') !== encoded) {
        throwIpcError('PRECONDITION_FAILED', 'Stored credential is malformed');
      }
      if (!codec) throwIpcError('PRECONDITION_FAILED', 'Credentials unavailable');
      assertStorage();
      const plain = codec.decrypt(encoded);
      if (typeof plain !== 'string' || !plain) {
        throwIpcError('PRECONDITION_FAILED', 'Stored credential could not be decrypted');
      }
      assertStorage();
      return plain;
    });
    const before = inspect(store);
    const result = store.secrets.readResult?.(secretName);
    if (!result || result.kind === 'error' || (result.kind === 'missing') !== before.missing) {
      throwIpcError('PRECONDITION_FAILED', 'Stored credential is unavailable');
    }
    if (inspect(store).revision !== before.revision) {
      throwIpcError('PRECONDITION_FAILED', 'Credential changed during read');
    }
    assertStorage();
    return {
      read: result.kind === 'missing' ? { status: 'missing' } : { status: 'value', value: result.value },
      assertUnchanged() {
        if (pinnedRevision() !== before.revision) throwIpcError('PRECONDITION_FAILED', 'Credential changed during read');
      },
    };
  } finally {
    pin.close();
  }
}

async function readSettingsOverride<T>(
  profile: ProfileRoot,
  ownerRoot: { root: string; exists: boolean },
  fileName: string,
  inspect: (dir: string) => SettingsJsonInspection<T>,
  defaults: () => T,
  check: () => void,
): Promise<T> {
  if (!ownerRoot.exists) return defaults();
  const pinned = await readPinnedFile(profile, ownerRoot.root, path.join(ownerRoot.root, fileName), MAX_SETTINGS_BYTES, check);
  check();
  if (pinned.status === 'changed') rejectConcurrentChange();
  if (pinned.status !== 'ready') return defaults();
  const dirPin = pinDirectory(profile.physical, ownerRoot.root, { allowChildChanges: true });
  try {
    const assertPinnedRevision = () => {
      const stat = lstatSync(path.join(dirPin.path, fileName), { bigint: true, throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.nlink !== 1n || fileRevision(stat) !== pinned.revision) rejectConcurrentChange();
    };
    assertPinnedRevision();
    const inspected = inspect(dirPin.path);
    assertPinnedRevision();
    return inspected.status === 'ready' ? inspected.value : defaults();
  } finally {
    dirPin.close();
  }
}

const defaultBehavior = (): TelegramBehaviorConfig => ({ ...TELEGRAM_DEFAULT_BEHAVIOR });
const defaultPersona = (): TelegramPersonaConfig => ({ botName: '', soul: '' });

export function createImHookReadsCore() {
  async function readWorkspaceProviderSources(
    scope: ImHookReadScope,
  ): Promise<{ entries: HookWorkspaceProviderSourceEntry[] }> {
    scope.assertCurrent();
    const profile = captureProfileRoot(scope.profileDir);
    const ownerRoot = await resolveOwnerRoot(profile, requireOwnerId(scope.owner), scope.assertCurrent);
    let entries: HookWorkspaceProviderSourceEntry[] = [];
    if (ownerRoot.exists) {
      const file = path.join(ownerRoot.root, WORKSPACE_PROVIDER_SOURCE_FILE);
      const pinned = await readPinnedFile(profile, ownerRoot.root, file, MAX_SETTINGS_BYTES, scope.assertCurrent);
      if (pinned.status === 'changed') rejectConcurrentChange();
      const doc = pinned.status === 'ready' ? parseJson(pinned.bytes) : undefined;
      if (isSettingsRecord(doc) && Array.isArray(doc.entries)) {
        entries = doc.entries.filter(isWorkspaceProviderSource).map(publicWorkspaceProviderSource);
      }
    }
    profile.assertCurrent();
    scope.assertCurrent();
    return { entries };
  }

  async function readTelegramBehavior(scope: ImHookReadScope): Promise<TelegramBehaviorConfig> {
    scope.assertCurrent();
    const profile = captureProfileRoot(scope.profileDir);
    const ownerRoot = await resolveOwnerRoot(profile, requireOwnerId(scope.owner), scope.assertCurrent);
    const value = await readSettingsOverride(profile, ownerRoot, TELEGRAM_BEHAVIOR_FILE, inspectTelegramBehavior,
      defaultBehavior, scope.assertCurrent);
    profile.assertCurrent();
    scope.assertCurrent();
    return value;
  }

  async function readTelegramPersona(scope: ImHookReadScope): Promise<TelegramPersonaConfig> {
    scope.assertCurrent();
    const profile = captureProfileRoot(scope.profileDir);
    const ownerRoot = await resolveOwnerRoot(profile, requireOwnerId(scope.owner), scope.assertCurrent);
    const value = await readSettingsOverride(profile, ownerRoot, TELEGRAM_PERSONA_FILE, inspectTelegramPersona,
      defaultPersona, scope.assertCurrent);
    profile.assertCurrent();
    scope.assertCurrent();
    return { botName: value.botName, soul: value.soul };
  }

  async function listTelegramGroups(scope: ImHookReadScope): Promise<{ groups: TelegramKnownGroupView[] }> {
    scope.assertCurrent();
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const db = scope.readDbSnapshot();
    if (!db || db.userId !== ownerId) throwIpcError('PRECONDITION_FAILED', 'Account database unavailable');
    const assertSources = (secret: ReturnType<typeof readOwnerSecret>) => {
      secret.assertUnchanged();
      if (scope.readDbSnapshot() !== db) throwIpcError('PRECONDITION_FAILED', 'Account database changed');
      profile.assertCurrent();
      scope.assertCurrent();
    };
    const ownerRoot = await resolveOwnerRoot(profile, ownerId, scope.assertCurrent);
    const secret = readOwnerSecret(profile, ownerId, TELEGRAM_TOKEN_SECRET, scope);
    const botId = secret.read.status === 'value' ? telegramBotId(secret.read.value.trim()) : null;
    if (!botId) {
      assertSources(secret);
      return { groups: [] };
    }
    const rows = await db.client.drizzle
      .select({
        chatId: hookGroupMessages.chatId,
        chatName: sql<string | null>`max(${hookGroupMessages.chatName})`,
      })
      .from(hookGroupMessages)
      .where(eq(hookGroupMessages.provider, `${TELEGRAM_PERSONAL_WINDOW_PROVIDER}:${botId}`))
      .groupBy(hookGroupMessages.chatId)
      .orderBy(sql`max(${hookGroupMessages.sentAt}) desc`)
      .limit(KNOWN_GROUPS_LIMIT);
    scope.assertCurrent();
    if (scope.readDbSnapshot() !== db) throwIpcError('PRECONDITION_FAILED', 'Account database changed');
    const behavior = await readSettingsOverride(profile, ownerRoot, TELEGRAM_BEHAVIOR_FILE, inspectTelegramBehavior,
      defaultBehavior, scope.assertCurrent);
    assertSources(secret);
    const activation = behavior.groupActivation ?? {};
    return {
      groups: rows.map(row => ({
        chatId: row.chatId,
        chatName: row.chatName,
        activation: activation[row.chatId] === 'always' ? 'always' : 'mention',
      })),
    };
  }

  async function readOfficialTelegramBehavior(
    scope: ImHookReadScope,
    payload: unknown,
  ): Promise<{ behavior: TelegramHookBehaviorState }> {
    scope.assertCurrent();
    const bindingId = requireString(requireObject(payload).bindingId, 'bindingId');
    if (bindingId.length > 256) throwIpcError('INVALID_PARAMS', 'bindingId is invalid');
    const official = scope.captureOfficial();
    if (!official) throwIpcError('HOOK_NOT_CONNECTED', 'Official Telegram is not connected');
    const manager = official.manager();
    const assertSameConnection = () => {
      scope.assertCurrent();
      if (scope.captureOfficial() !== official || official.manager() !== manager) {
        throwIpcError('PRECONDITION_FAILED', 'Official IM connection changed');
      }
      official.officialSettings().assertCurrent();
    };
    let behavior: TelegramHookBehaviorState;
    try {
      behavior = await manager.getTelegramBehavior(bindingId);
    } catch (error) {
      assertSameConnection();
      throwHookPrefsError(error);
    }
    assertSameConnection();
    const binding = manager.snapshot().telegram?.binding;
    if (binding?.state !== 'confirmed' || binding.bindingId !== bindingId || behavior.bindingId !== bindingId) {
      throwIpcError('HOOK_NOT_CONNECTED', 'Official Telegram binding changed');
    }
    scope.assertCurrent();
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

  async function readIMessageConfig(scope: ImHookReadScope, payload: unknown): Promise<BlueBubblesConfig> {
    scope.assertCurrent();
    const id = requireObject(payload).id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    const ownerId = requireOwnerId(scope.owner);
    const profile = captureProfileRoot(scope.profileDir);
    const ownerRoot = await resolveOwnerRoot(profile, ownerId, scope.assertCurrent);
    if (!ownerRoot.exists) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    const connectionsPath = path.join(ownerRoot.root, BOT_IM_CONNECTIONS_FILE);
    if (lstatSync(`${connectionsPath}.bak`, { bigint: true, throwIfNoEntry: false })) {
      throwIpcError('PRECONDITION_FAILED', 'Unsettled connection store backup detected');
    }
    const pinned = await readPinnedFile(profile, ownerRoot.root, connectionsPath, MAX_BOT_IM_CONNECTIONS_BYTES, scope.assertCurrent);
    if (pinned.status === 'missing') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    if (pinned.status === 'changed') rejectConcurrentChange();
    if (pinned.status === 'unreadable') throwIpcError('PRECONDITION_FAILED', 'Connection store is unreadable');
    const doc = parseJson(pinned.bytes);
    if (!isSettingsRecord(doc) || !isSettingsRecord(doc.connections)) {
      throwIpcError('PRECONDITION_FAILED', 'Connection store is unreadable');
    }
    const record = doc.connections[id];
    if (!isSettingsRecord(record) || record.channel !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    let secret: ReturnType<typeof readOwnerSecret>;
    try {
      secret = readOwnerSecret(profile, ownerId, `${secretKeyPrefixFor(id)}bluebubbles-config`, scope);
    } catch (error) {
      scope.assertCurrent();
      if (errorCode(error) === 'PERMISSION_DENIED') throw error;
      throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING');
    }
    if (secret.read.status === 'missing') throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING');
    let config: BlueBubblesConfig;
    try {
      config = parseBlueBubblesConfig(JSON.parse(secret.read.value));
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING');
    }
    const recheck = lstatSync(connectionsPath, { bigint: true, throwIfNoEntry: false });
    if (!recheck || !recheck.isFile() || recheck.nlink !== 1n || fileRevision(recheck) !== pinned.revision) {
      throwIpcError('PRECONDITION_FAILED', 'Connection store changed during read');
    }
    secret.assertUnchanged();
    profile.assertCurrent();
    scope.assertCurrent();
    return config;
  }

  async function listGroupBotSettings(
    scope: ImHookReadScope,
    rawGroupId: unknown,
  ): Promise<Record<string, GroupBotSettingsEntry>> {
    scope.assertCurrent();
    const groupId = groupIdSchema.safeParse(rawGroupId);
    if (!groupId.success) throwIpcError('INVALID_PARAMS', 'groupId must be a valid UUID');
    const profile = captureProfileRoot(scope.profileDir);
    const ownerRoot = await resolveOwnerRoot(profile, requireOwnerId(scope.owner), scope.assertCurrent);
    const settingsDir = path.join(ownerRoot.root, GROUP_BOT_SETTINGS_DIR);
    const result: Record<string, GroupBotSettingsEntry> = {};
    if (ownerRoot.exists && await resolveDirectory(settingsDir, scope.assertCurrent)) {
      const file = path.join(settingsDir, `${groupId.data}.json`);
      let pinned = await readPinnedFile(profile, settingsDir, file, MAX_SETTINGS_BYTES, scope.assertCurrent);
      if (pinned.status === 'missing') {
        pinned = await readPinnedFile(profile, settingsDir, `${file}.bak`, MAX_SETTINGS_BYTES, scope.assertCurrent);
      }
      if (pinned.status === 'changed') rejectConcurrentChange();
      const parsed = pinned.status === 'ready' ? groupBotFileSchema.safeParse(parseJson(pinned.bytes)) : null;
      if (parsed?.success) {
        for (const [botId, entry] of Object.entries(parsed.data.bots)) {
          result[botId] = {
            settings: normalizeGroupBotSettings(entry.settings),
            runtime: normalizeGroupBotRuntimeState(entry.runtime),
          };
        }
      }
    }
    profile.assertCurrent();
    scope.assertCurrent();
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
