
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { botInvitationProgress } from '../../../shared/botInvitation.js';
import { normalizeBotWelcomeContext } from '../../../shared/botWelcomeContext.js';
import type { SupportedLocale } from '../../../shared/locale.js';
import { readBotProfileSource } from '../../../shared/botProfileSources.js';
import { buildDefaultBotIdentity } from '../../../shared/botProfileDefaults.js';
import { inferBotTemplatePresetId, isBotTemplatePresetId } from '../../../shared/botTemplatePreset.js';
import { isManagedBotAvatarUrl, isSupportedBotAvatarValue, portableBotAvatarOrFallback } from '../../../shared/botAvatarValue.js';
import { readBotProjectMode } from '../../../shared/botProjectMode.js';
import { carryCompanionCloudSync } from '../../../shared/companionCloudSync.js';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget.js';

import { companionHomes, inactiveCompanionCopyIds } from '../../companion-cloud/homes.js';
import { botProfileDir, readBotProfileFolder, writeBotProfileFolder, migrateBotProfileFolder } from '../../maker-ipc/botProfileFolder.js';
import { botContextWindowBudgetChanged, botProfileContentChanged, botProfileModelSelectionChanged, mergeBotProfileCapabilities, normalizeBotProfileModelChain } from './botProfileVersioning.js';
import { botSessionPermissionMode } from './botSessionCore.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import type { BotCapabilityUpdate } from '../../maker-ipc/botCapabilityService.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import type { getDbClient } from '../client/current.js';
import { botProfileVersions, botProfiles, botSessionLinks, sessions } from '../schema.js';

type Client = ReturnType<typeof getDbClient>;
interface ProfileOwner { client: Client; userDataDir: string; assertCurrent(): void }

interface BotProfileWriterPorts<T> {
  captureOwner(intent?: 'create'): ProfileOwner;
  legacyUserDataDir(): string;
  readProfile(client: Client, id: string): Promise<T>;
  readBotCreationDraft?: typeof import('../../maker-ipc/botCreationDraft.js').readBotCreationDraft;
  readBotInvitationLocale?: (value: unknown) => SupportedLocale;
  queueBotInvitation?: (id: string, retry?: boolean) => void;
  assertCommittedInvitationWritable?: () => void;
  readDefaultTeammatePortrait?: typeof import('./botAvatarSelection.js').readDefaultTeammatePortrait;
  decodeBotAvatarImage?: typeof import('./botAvatarSelection.js').decodeBotAvatarImage;
  storeTeammateAvatarImage?: typeof import('./botAvatarSelection.js').storeTeammateAvatarImage;
  defaultNewBotCapabilities(): Promise<Record<string, unknown>>;
  validateTaskModel(route: BotModelRoute): Promise<boolean>;
  readEffectiveBotModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
  onNewTeammate(id: string, owner: ProfileOwner): Promise<void>;
  onProjectModeChanged(id: string, name: string, config: Record<string, unknown>, owner: ProfileOwner): Promise<void>;
  onProjectRenamed(id: string, name: string, previous: string, owner: ProfileOwner): Promise<void>;
  onPermissionChanged(id: string, canonical: { sessionId: string; mode: string } | undefined, assertCurrent: () => void): Promise<void>;
  withPermissionChange(id: string, sessionId: string | undefined, commit: () => Promise<void>): Promise<void>;
  coordinateBotModelSelection: typeof import('../../maker-ipc/botModelSelectionCoordinator.js').coordinateBotModelSelection;
  requestRuntimeRefresh(id: string, reason: 'model' | 'profile'): void;
  onContextWindowBudgetChanged?(id: string, change: { previous: number | null; next: number | null }): Promise<void>;
  onChanged(id: string, change: 'created' | 'updated'): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

const MAX_TEXT = 4000;
const MAX_AVATAR_TEXT = 128;

export function readBotAvatar(value: unknown, required = false): string {
  const avatar = readText(value, 'avatar', MAX_AVATAR_TEXT, required);
  if (!avatar && !required) return '';
  if (!isSupportedBotAvatarValue(avatar)) {
    throwIpcError('INVALID_PARAMS', 'avatar 只能是一个表情、内置角色或已上传图片');
  }
  return avatar;
}

export function readText(value: unknown, field: string, max = MAX_TEXT, required = false): string {
  if (typeof value !== 'string') {
    if (!required && (value === undefined || value === null)) return '';
    throwIpcError('INVALID_PARAMS', `${field} 必须是字符串`);
  }
  const text = value.trim();
  if (required && !text) throwIpcError('INVALID_PARAMS', `${field} 不能为空`);
  if (text.length > max) throwIpcError('INVALID_PARAMS', `${field} 超过长度上限 ${max}`);
  return text;
}

export function readBotGender(value: unknown): 'female' | 'male' | undefined {
  return value === 'female' || value === 'male' ? value : undefined;
}

export function parseJson(value: string, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : fallback;
  } catch {
    return fallback;
  }
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}

export function normalizeBotModelCapabilitiesOrThrow(
  config: Record<string, unknown>,
): Record<string, unknown> {
  try {
    return normalizeBotContextWindowBudgetCapability(normalizeBotProfileModelChain(config));
  } catch (error) {
    throwIpcError(
      'INVALID_PARAMS',
      error instanceof Error ? error.message : 'Bot model chain is invalid',
    );
  }
}

export function normalizeBotContextWindowBudgetCapability(
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(config, 'contextWindowBudget')) return config;
  const next = { ...config };
  const budget = normalizeContextWindowBudget(next.contextWindowBudget);
  if (budget === null) delete next.contextWindowBudget;
  else next.contextWindowBudget = budget;
  return next;
}

export function botUserContextSource(config: Record<string, unknown>): string {
  return typeof config.userContextSource === 'string' ? config.userContextSource : '';
}

async function folderSourcesUnchanged(
  userDataDir: string,
  botId: string,
  expected: { identitySource?: string; userContextSource?: string },
): Promise<boolean> {
  try {
    const folder = await readBotProfileFolder(userDataDir, botId, { strict: true });
    return (expected.identitySource === undefined || folder.identitySource === expected.identitySource)
      && (expected.userContextSource === undefined || folder.userContextSource === expected.userContextSource);
  } catch {
    return false;
  }
}

export interface RestoredBotOrigin {
  templateId?: unknown;
  avatarFallback?: boolean;
  replacesUnfinishedMeeting?: true;
  allowSameName?: true;
  cloudSync?: { enabled: boolean; at: number | undefined };
  assertCurrent?: () => void;
  onMissingDefaultModel?: () => void;
}


export async function findExistingCindyRow(client: Client) {
  const rows = await client.drizzle.select({ id: botProfiles.id, status: botProfiles.status, config: botProfileVersions.capabilitiesJson, identity: botProfileVersions.identitySource })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botProfiles.currentVersion)))
    .where(ne(botProfiles.status, 'archived')).orderBy(botProfiles.createdAt);
  const inactive = new Set(inactiveCompanionCopyIds(companionHomes.snapshot()));
  return rows.find(row => (row.status === 'deleting' || !inactive.has(row.id))
    && (parseJson(row.config).templateId === 'cindy' || inferBotTemplatePresetId(row.identity) === 'cindy'));
}

export function createBotProfileWriter<T>(ports: BotProfileWriterPorts<T>) {
  const ownerFor = (restored?: RestoredBotOrigin, intent?: 'create') => {
    const owner = ports.captureOwner(intent);
    return { ...owner, assertCurrent() { owner.assertCurrent(); restored?.assertCurrent?.(); } };
  };
  const ensureBotProfileFolderSeeded = async (botId: string, identitySource: string, config: Record<string, unknown>, owner: ProfileOwner) => {
    try {
      owner.assertCurrent();
      await migrateBotProfileFolder(owner.userDataDir, botId, { identitySource, userContextSource: botUserContextSource(config),
        config: Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'userContextSource')) }, ports.legacyUserDataDir());
      return true;
    } catch (error) {
      owner.assertCurrent();
      ports.warn('seed bot profile folder failed', { botId, error: String(error) });
      return false;
    }
  };
  const syncBotProfileFolder = async (botId: string, patch: { identitySource?: string; userContextSource?: string }, owner: ProfileOwner) => {
    owner.assertCurrent();
    try { await writeBotProfileFolder(owner.userDataDir, botId, patch); }
    catch (error) {
      owner.assertCurrent();
      ports.warn('write bot profile folder failed', { botId, error: String(error) });
    }
  };

  async function createBotProfile(raw: unknown, restored?: RestoredBotOrigin) {
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const draftEntry = body.creationDraftToken ? ports.readBotCreationDraft?.(body.creationDraftToken) : undefined;
    const name = readText(body.name ?? body.displayName, 'name', 200, true);
    const description = readText(body.description, 'description', draftEntry ? 2000 : 12000);
    const id =
      draftEntry?.botId || readText(body.id, 'id', 128) || `bot_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id)) {
      throwIpcError('INVALID_PARAMS', 'Bot id must be a lowercase portable directory identifier');
    }
    const requestedAvatar = readBotAvatar(body.avatar);
    let avatar = portableBotAvatarOrFallback(requestedAvatar);
    const avatarImage = ports.decodeBotAvatarImage?.(body.avatarImageBase64);
    const avatarColor = readText(body.avatarColor, 'avatarColor', 32) || 'violet';
    const identitySource =
      (draftEntry ? `${draftEntry.draft.background}\n\n${draftEntry.draft.conversationStyle}\n\nCurrent profile:\n${name}\n${description}` : readBotProfileSource(body.identitySource, 'identitySource')) || buildDefaultBotIdentity(name, description);
    const skills = draftEntry ? draftEntry.draft.skillRefs : Array.isArray(body.skills)
      ? body.skills.filter((item): item is string => typeof item === 'string').slice(0, 100)
      : [];
    const prepareInvitation = body.prepareInvitation === true || Boolean(readText(body.welcomeMessage, 'welcomeMessage'));
    const hasRequestedCapabilities =
      body.capabilities && typeof body.capabilities === 'object' && !Array.isArray(body.capabilities);
    const requestedCapabilities = hasRequestedCapabilities
      ? (body.capabilities as Record<string, unknown>)
      : {};
    const userContextSource = readBotProfileSource(body.userContextSource, 'userContextSource');
    const gender = readBotGender(body.gender);
    const retiredTemplate = body.templateId === 'dash' || body.templateId === 'lizi';
    const templateId = retiredTemplate ? undefined : body.templateId;
    if (draftEntry && templateId !== undefined) throwIpcError('INVALID_PARAMS', '请选择创建伙伴或预设伙伴');
    if (templateId !== undefined && !isBotTemplatePresetId(templateId)) {
      throwIpcError('INVALID_PARAMS', '未知的伙伴模板');
    }
    const owner = ownerFor(restored, 'create');
    owner.assertCurrent();
    const persistedCapabilities = normalizeBotModelCapabilitiesOrThrow({
      permissions: 'auto',
      toolsetMode: 'inherit',
      mcpMode: 'inherit',
      ...(hasRequestedCapabilities ? {} : await ports.defaultNewBotCapabilities()),
      ...requestedCapabilities,
      toolCapabilityVersion: 1,
      skills,
      ...(draftEntry ? { skillMode: 'allowlist', mcpMode: 'inherit', mcpServers: draftEntry.draft.mcpRefs, toolsetMode: 'inherit', toolsets: draftEntry.draft.toolsetRefs } : {}),
      userContextSource,
      ...(gender ? { gender } : {}),
    });
    delete persistedCapabilities.invitation;
    delete persistedCapabilities.templateId;
    delete persistedCapabilities.cloudAvatarFallback;
    carryCompanionCloudSync(persistedCapabilities, {});
    if (restored?.avatarFallback === true) persistedCapabilities.cloudAvatarFallback = true;
    if (templateId) persistedCapabilities.templateId = templateId;
    else if (isBotTemplatePresetId(restored?.templateId)) persistedCapabilities.templateId = restored.templateId;
    if (prepareInvitation && !ports.queueBotInvitation) throwIpcError('UNSUPPORTED_CAPABILITY', 'Invitation unavailable');
    if (prepareInvitation) persistedCapabilities.invitation = {
      id: randomUUID(), stage: 'skills', locale: ports.readBotInvitationLocale?.(body.locale),
      avatarRequested: body.generateAvatar === true && !avatarImage,
      welcomeContext: normalizeBotWelcomeContext(body.welcomeContext),
      ...(draftEntry ? { draft: { ...draftEntry.draft, background: `${draftEntry.draft.background}\n\nCurrent profile (use this name and introduction):\n${name}\n${description}` } } : {}),
    };
    const now = Date.now();
    const client = owner.client;
    const db = client.drizzle;
    let botAvatarRef: { id: string; hash: string; createdAt: number } | undefined;
    const existingIds = await db.select({ id: botProfiles.id }).from(botProfiles);
    owner.assertCurrent();
    if (draftEntry && existingIds.some(p => p.id === id)) return ports.readProfile(client, id);
    if (templateId === 'cindy') {
      const existingCindy = await findExistingCindyRow(client);
      owner.assertCurrent();
      if (existingCindy?.status === 'deleting') throwIpcError('PRECONDITION_FAILED', 'Cindy 正在删除，请稍后重试');
      if (existingCindy) return ports.readProfile(client, existingCindy.id);
    }
    owner.assertCurrent();
    const newHome = botProfileDir(owner.userDataDir, id).toLowerCase();
    if (existingIds.some((profile) => botProfileDir(owner.userDataDir, profile.id).toLowerCase() === newHome)) {
      throwIpcError('ALREADY_EXISTS', 'Bot home already belongs to another profile');
    }
    const selectedImage = avatarImage ?? (!requestedAvatar ? await ports.readDefaultTeammatePortrait?.(existingIds.length) : null);
    if (selectedImage && ports.storeTeammateAvatarImage) {
      const written = await ports.storeTeammateAvatarImage(selectedImage, db, owner.assertCurrent);
      avatar = written.url;
      botAvatarRef = { id: randomUUID(), hash: written.hash, createdAt: now };
    }
    owner.assertCurrent();
    try {
    await client.tx('bots.createProfile', {
      id,
      ...(botAvatarRef ? { botAvatarRef } : {}),
      displayName: name,
      description,
      avatar,
      avatarColor,
      identitySource,
      capabilitiesJson: safeJson(persistedCapabilities),
      ...(restored?.allowSameName === true ? { allowDuplicateName: true } : {}),
      inactiveCindyIds: inactiveCompanionCopyIds(companionHomes.snapshot()),
      now,
    }, undefined, owner.assertCurrent);
    } catch (error) {
      owner.assertCurrent();
      if (templateId === 'cindy' && (error as { code?: string }).code === 'ALREADY_EXISTS') {
        const existing = await findExistingCindyRow(client);
        if (existing?.status === 'deleting') throwIpcError('PRECONDITION_FAILED', 'Cindy 正在删除，请稍后重试');
        if (existing) return ports.readProfile(client, existing.id);
      }
      if ((error as { code?: string }).code === 'ALREADY_EXISTS') throwIpcError('ALREADY_EXISTS', '已有同名伙伴，请换一个名字');
      throw error;
    }
    const committedInvitation = prepareInvitation && ports.assertCommittedInvitationWritable;
    if (committedInvitation) {
      committedInvitation();
    } else {
      owner.assertCurrent();
      try {
        await ports.onNewTeammate(id, owner);
      } catch (error) {
        ports.warn('new buddy V2 setup failed; retries on next start', { botId: id, error: String(error) });
      }
      owner.assertCurrent();
    }
    if (prepareInvitation) {
      ports.queueBotInvitation?.(id);
      if (committedInvitation) {
        ports.onChanged(id, 'created');
        owner.assertCurrent();
      }
      const profile = await ports.readProfile(client, id);
      if (!committedInvitation) ports.onChanged(id, 'created');
      return profile;
    }
    await syncBotProfileFolder(
      id,
      { identitySource, userContextSource: botUserContextSource(persistedCapabilities) },
      owner,
    );
    owner.assertCurrent();
    const profile = await ports.readProfile(client, id);
    owner.assertCurrent();
    ports.onChanged(id, 'created');
    return profile;
  }

  async function updateBotProfile(raw: unknown, expectedVersion?: number,
    validateAdditions?: (update: BotCapabilityUpdate) => Promise<void>, restored?: RestoredBotOrigin) {
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const id = readText(body.id, 'botId', 128, true);
    const owner = ownerFor(restored);
    owner.assertCurrent();
    const client = owner.client;
    if (body.retryInvitation === true) {
      ports.queueBotInvitation?.(id, true);
      return ports.readProfile(client, id);
    }
    const db = client.drizzle;
    const [current] = await db.select().from(botProfiles).where(eq(botProfiles.id, id)).limit(1);
    if (!current) throwIpcError('NOT_FOUND', 'Bot 不存在');
    const acceptsSavedModel = body.acceptSavedModelSelectionVersion !== undefined;
    if (acceptsSavedModel && (!Number.isSafeInteger(body.acceptSavedModelSelectionVersion)
      || (body.acceptSavedModelSelectionVersion as number) < 1)) {
      throwIpcError('INVALID_PARAMS', 'acceptSavedModelSelectionVersion must be a positive integer');
    }
    if (acceptsSavedModel && current.currentVersion !== body.acceptSavedModelSelectionVersion) {
      throwIpcError('PRECONDITION_FAILED', '伙伴配置已更新，请重新读取后重试');
    }
    if (expectedVersion !== undefined && current.currentVersion !== expectedVersion) {
      throwIpcError('PRECONDITION_FAILED', '伙伴配置已更新，请重新读取后重试');
    }
    const now = Date.now();
    const patch: Partial<typeof botProfiles.$inferInsert> = { updatedAt: now };
    if (body.name !== undefined || body.displayName !== undefined)
      patch.displayName = readText(body.name ?? body.displayName, 'name', 200, true);
    if (body.description !== undefined)
      patch.description = readText(body.description, 'description', 12000);

    const expectedAvatar =
      body.avatar !== undefined && body.expectedAvatar !== undefined
        ? readBotAvatar(body.expectedAvatar, true)
        : current.avatar;
    if (body.avatar !== undefined) {
      const nextAvatar = readBotAvatar(body.avatar, true);
      if (isManagedBotAvatarUrl(nextAvatar) && nextAvatar !== current.avatar) {
        throwIpcError('INVALID_PARAMS', '请通过头像选择器上传图片');
      }
      if (expectedAvatar === current.avatar || nextAvatar === current.avatar) {
        patch.avatar = nextAvatar;
      }
    }
    if (body.avatarColor !== undefined)
      patch.avatarColor = readText(body.avatarColor, 'avatarColor', 32, true);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean')
        throwIpcError('INVALID_PARAMS', 'enabled 必须是 boolean');
      patch.status = body.enabled ? 'active' : 'paused';
    }
    const hiddenAt =
      body.hidden === undefined
        ? undefined
        : body.hidden === true
          ? now
          : body.hidden === false
            ? null
            : throwIpcError('INVALID_PARAMS', 'hidden 必须是 boolean');
    const pinnedAt =
      body.pinned === undefined
        ? undefined
        : body.pinned === true
          ? now
          : body.pinned === false
            ? null
            : throwIpcError('INVALID_PARAMS', 'pinned 必须是 boolean');
    const [version] = await db
      .select()
      .from(botProfileVersions)
      .where(
        and(
          eq(botProfileVersions.botId, id),
          eq(botProfileVersions.version, current.currentVersion),
        ),
      )
      .limit(1);
    const previous = parseJson(version?.capabilitiesJson ?? '{}');
    const preparation = botInvitationProgress(previous.invitation);
    const retryingPortrait = preparation?.stage === 'avatar' && current.canonicalSessionId;
    const droppingMeeting = restored?.replacesUnfinishedMeeting === true && !!preparation && preparation.stage !== 'ready';
    if (preparation && preparation.stage !== 'ready' && !retryingPortrait && !droppingMeeting && (body.name !== undefined || body.description !== undefined || body.identitySource !== undefined)) {
      throwIpcError('PRECONDITION_FAILED', '伙伴正在准备见面，请完成准备后再编辑资料');
    }
    const nextConfig = mergeBotProfileCapabilities({
      previous,
      capabilities:
        body.capabilities &&
        typeof body.capabilities === 'object' &&
        !Array.isArray(body.capabilities)
          ? (body.capabilities as Record<string, unknown>)
          : undefined,
      skills: body.skills,
      hasSkills: Object.prototype.hasOwnProperty.call(body, 'skills'),
      capabilityBaseline: body.capabilityBaseline,
    });
    const retainedTemplate = typeof previous.templateId === 'string' ? previous.templateId
      : isBotTemplatePresetId(restored?.templateId) ? restored.templateId
        : inferBotTemplatePresetId(version?.identitySource ?? '');
    if (retainedTemplate) nextConfig.templateId = retainedTemplate;
    else delete nextConfig.templateId;
    if (previous.invitation && !droppingMeeting) nextConfig.invitation = previous.invitation;
    else delete nextConfig.invitation;
    if (restored?.avatarFallback ?? (previous.cloudAvatarFallback === true)) nextConfig.cloudAvatarFallback = true;
    else delete nextConfig.cloudAvatarFallback;
    carryCompanionCloudSync(nextConfig, previous, restored?.cloudSync);
    if (Object.prototype.hasOwnProperty.call(body, 'userContextSource')) {
      nextConfig.userContextSource = readBotProfileSource(body.userContextSource, 'userContextSource');
    }
    if (Object.prototype.hasOwnProperty.call(body, 'gender')) {
      const nextGender = readBotGender(body.gender);
      if (nextGender) nextConfig.gender = nextGender;
      else delete nextConfig.gender;
    }
    if (readBotProjectMode(previous)) nextConfig.projectMode = true;
    const normalizedNextConfig = normalizeBotModelCapabilitiesOrThrow(nextConfig);
    const modelSelectionChanged = botProfileModelSelectionChanged(normalizeBotModelCapabilitiesOrThrow(previous), normalizedNextConfig);
    const acceptsModelSelection = modelSelectionChanged || acceptsSavedModel;
    const reportMissingDefault = !normalizedNextConfig.modelOverride && !normalizedNextConfig.modelChainOverride
      ? restored?.onMissingDefaultModel : undefined;
    if (acceptsModelSelection || reportMissingDefault) {
      const primary = (await ports.readEffectiveBotModelChain(normalizedNextConfig))[0];
      owner.assertCurrent();
      if (!primary || !await ports.validateTaskModel(primary)) {
        if (!reportMissingDefault) throwIpcError('INVALID_PARAMS', 'Model route unavailable');
        reportMissingDefault();
      }
      owner.assertCurrent();
    }
    const previousIdentitySource = version?.identitySource ?? '';
    const nextName = patch.displayName ?? current.displayName;
    const nextDescription = patch.description ?? current.description;
    const identityMetadataChanged =
      nextName !== current.displayName || nextDescription !== current.description;
    let regeneratedDefaultIdentity = false;
    if (
      body.identitySource === undefined
      && identityMetadataChanged
      && previousIdentitySource === buildDefaultBotIdentity(current.displayName, current.description)
    ) {
      const homeReady = await ensureBotProfileFolderSeeded(id, previousIdentitySource, previous, owner);
      owner.assertCurrent();
      regeneratedDefaultIdentity = homeReady && await folderSourcesUnchanged(
        owner.userDataDir,
        id,
        { identitySource: previousIdentitySource },
      );
      owner.assertCurrent();
    }
    const nextIdentitySource =
      body.identitySource !== undefined
        ? readBotProfileSource(body.identitySource, 'identitySource') ||
          buildDefaultBotIdentity(nextName, nextDescription)
        : regeneratedDefaultIdentity
          ? buildDefaultBotIdentity(nextName, nextDescription)
          : previousIdentitySource;
    const profileContentChanged = botProfileContentChanged({
      previousCapabilities: previous,
      nextCapabilities: normalizedNextConfig,
      previousIdentitySource,
      nextIdentitySource,
    }) || (patch.displayName !== undefined && patch.displayName !== current.displayName)
      || (patch.description !== undefined && patch.description !== current.description);
    await validateAdditions?.({ botId: id, canonicalSessionId: current.canonicalSessionId,
      previous, next: normalizedNextConfig });
    owner.assertCurrent();
    const changesPermissions = body.capabilities != null && typeof body.capabilities === 'object'
      && Object.prototype.hasOwnProperty.call(body.capabilities, 'permissions');
    const modelFollowers = acceptsModelSelection ? await db.select({ sessionId: botSessionLinks.sessionId })
      .from(botSessionLinks).where(and(eq(botSessionLinks.botId, id),
        inArray(botSessionLinks.role, ['canonical', 'group', 'channel', 'thread', 'routine']),
        isNull(botSessionLinks.archivedAt))) : [];
    const commitProfile = async () => {
      await ports.coordinateBotModelSelection(modelFollowers.map((link) => link.sessionId), async () => {
        owner.assertCurrent();
        await client.tx('bots.updateProfile', {
          id,
          ...(acceptsModelSelection ? { clearScheduledModelBaseline: true } : {}),
          ...(changesPermissions ? { canonicalPermissionMode: botSessionPermissionMode(normalizedNextConfig) } : {}),
          ...(restored?.allowSameName === true ? { allowDuplicateName: true } : {}),
          ...(restored?.templateId === 'cindy' ? { inactiveCindyIds: inactiveCompanionCopyIds(companionHomes.snapshot()) } : {}),
          ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
          ...(patch.avatarColor !== undefined ? { avatarColor: patch.avatarColor } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(hiddenAt !== undefined ? { hiddenAt } : {}),
          ...(pinnedAt !== undefined ? { pinnedAt } : {}),
          identitySource: nextIdentitySource,
          capabilitiesJson: safeJson(normalizedNextConfig),
          profileContentChanged,
          expectedCurrentVersion: current.currentVersion,
          clearBotAvatarRefs:
            patch.avatar !== undefined &&
            isManagedBotAvatarUrl(current.avatar) &&
            !isManagedBotAvatarUrl(patch.avatar),
          now,
        });
      });
      owner.assertCurrent();
      if (changesPermissions) {
        const [canonical] = await db.select({ sessionId: botSessionLinks.sessionId, mode: sessions.permissionMode })
          .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
          .where(and(eq(botSessionLinks.botId, id), eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt))).limit(1);
        owner.assertCurrent();
        await ports.onPermissionChanged(id, canonical, owner.assertCurrent);
      }
    };
    if (changesPermissions) {
      const [canonical] = await db.select({ sessionId: botSessionLinks.sessionId }).from(botSessionLinks)
        .where(and(eq(botSessionLinks.botId, id), eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt))).limit(1);
      owner.assertCurrent();
      await ports.withPermissionChange(id, canonical?.sessionId, commitProfile);
    } else await commitProfile();
    const budgetChange = botContextWindowBudgetChanged({
      previousCapabilities: previous, nextCapabilities: normalizedNextConfig,
    });
    if (budgetChange && ports.onContextWindowBudgetChanged) {
      await ports.onContextWindowBudgetChanged(id, budgetChange).catch(error => {
        ports.warn('bot context window budget runtime notify failed', { botId: id, error: String(error) });
      });
    }

    const nextUserContextSource = botUserContextSource(normalizedNextConfig);
    const previousUserContextSource = botUserContextSource(previous);
    const folderPatch = {
      ...(nextIdentitySource !== previousIdentitySource ? { identitySource: nextIdentitySource } : {}),
      ...(nextUserContextSource !== previousUserContextSource ? { userContextSource: nextUserContextSource } : {}),
    };
    const folderReady = await ensureBotProfileFolderSeeded(id, nextIdentitySource, normalizedNextConfig, owner);
    owner.assertCurrent();
    const finalFolderPatch = { ...folderPatch };
    if (regeneratedDefaultIdentity && finalFolderPatch.identitySource !== undefined) {
      const unchangedAtWriteBoundary = folderReady && await folderSourcesUnchanged(
        owner.userDataDir,
        id,
        { identitySource: previousIdentitySource },
      );
      owner.assertCurrent();
      if (!unchangedAtWriteBoundary) delete finalFolderPatch.identitySource;
    }
    if (Object.keys(finalFolderPatch).length > 0) {
      await syncBotProfileFolder(id, finalFolderPatch, owner);
      owner.assertCurrent();
    }
    if (readBotProjectMode(normalizedNextConfig) && !readBotProjectMode(previous)) {
      await ports.onProjectModeChanged(id, patch.displayName ?? current.displayName, normalizedNextConfig, owner);
      owner.assertCurrent();
    } else if (readBotProjectMode(normalizedNextConfig) && patch.displayName !== undefined
      && patch.displayName !== current.displayName) {
      await ports.onProjectRenamed(id, patch.displayName, current.displayName, owner);
      owner.assertCurrent();
    }
    if (profileContentChanged || acceptsSavedModel) {
      const followers = await db
        .select({ sessionId: botSessionLinks.sessionId, role: botSessionLinks.role })
        .from(botSessionLinks)
        .where(and(
          eq(botSessionLinks.botId, id),
          inArray(botSessionLinks.role, ['canonical', 'collab']),
          isNull(botSessionLinks.archivedAt),
        ));
      owner.assertCurrent();
      for (const follower of followers) {
        ports.requestRuntimeRefresh(follower.sessionId,
          follower.role === 'canonical' && acceptsModelSelection ? 'model' : 'profile');
      }
    }
    const profile = await ports.readProfile(client, id);
    owner.assertCurrent();
    ports.onChanged(id, 'updated');
    return profile;
  }

  return { createBotProfile, updateBotProfile };
}
