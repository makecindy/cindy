import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { isManagedBotAvatarUrl } from '../../../shared/botAvatarValue';
import { normalizeBotName } from '../../../shared/botCreation';
import type {
  CompanionProfileConfigCapabilities,
  CompanionProfileConfigSkill,
} from '../../../shared/companionCloud';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { isLiveBlackCatAvatar, LIVE_BLACK_CAT_AVATAR } from './botAvatarIdentity';
import { galleryPortrait } from './BotPortraitPicker';
import type { BotCapabilityEntry, BotCapabilityKind } from './botSettingsTarget';
import {
  addBotProfileAndWait,
  BotModelSelectionRequiredError,
  chooseBotAvatar,
  getEffectiveBotModelChain,
  updateBotProfile,
  type BotCapabilities,
  type BotProfile,
  type BotProfileUpdatePatch,
} from './botStore';
import { companionCloudApi } from './companionCloudStore';
import { createRemoteBuddy } from './createRemoteBuddy';
import { localBotSettingsTarget } from './localBotSettingsTarget';
import { toRemoteAvatar } from './remoteBotAvatar';
import { hostDeclaresBotSettings, invokeBotSettings, readBotSettingsCaps, splitProfilePatch } from './remoteBotSettingsClient';

export type BotConfigSyncErrorCode =
  | 'CINDY_IDENTITY_BLOCKED'
  | 'PROFILE_SNAPSHOT_MISSING'
  | 'REMOTE_HOST_UNSUPPORTED'
  | 'REMOTE_OFFLINE'
  | 'REMOTE_CONTROL_OFF'
  | 'REMOTE_MODEL_UNAVAILABLE'
  | 'DUPLICATE_NAME'
  | 'MODEL_REQUIRED'
  | 'OWNER_CHANGED'
  | 'FAILED';

export interface CreatedRemoteSyncTarget {
  botId: string;
  deviceId: string;
  name: string;
}

export class BotConfigSyncError extends Error {
  constructor(
    readonly code: BotConfigSyncErrorCode,
    message?: string,
    readonly createdTarget?: CreatedRemoteSyncTarget,
  ) {
    super(message ?? code);
    this.name = 'BotConfigSyncError';
  }
}

export type BotConfigSyncSource =
  | { kind: 'local'; bot: BotProfile }
  | {
      kind: 'remote';
      bot: {
        id: string;
        name: string;
        avatar?: string | null;
        avatarColor?: string | null;
        deviceId: string;
        deviceName: string;
        online: boolean;
        templateId?: string;
      };
      cloudSynced: boolean;
    };

export type BotConfigSyncTarget =
  | { kind: 'local'; mode: 'create'; name: string }
  | { kind: 'local'; mode: 'update'; botId: string; botName: string }
  | { kind: 'remote'; deviceId: string; deviceName: string; mode: 'create'; name: string }
  | { kind: 'remote'; deviceId: string; deviceName: string; mode: 'update'; botId: string; botName: string };

export interface PortableBotConfig {
  name: string;
  description: string;
  identitySource: string;
  userContextSource: string;
  gender?: BotProfile['gender'];
  avatar?: string;
  avatarImageBase64?: string;
  avatarColor?: string;
  skills: CompanionProfileConfigSkill[];
  capabilities: CompanionProfileConfigCapabilities;
}

export interface BotConfigSyncResult {
  botId: string;
  deviceId?: string;
  mode: 'create' | 'update';
  missingSkills: string[];
  missingMcpServers: string[];
  missingToolsets: string[];
  failedPersonalSkills: string[];
}

const VALID_GENDERS = new Set(['female', 'male', 'neutral']);

function uniqueStrings(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const list = [...new Set(values.filter((item): item is string => typeof item === 'string' && item.trim().length > 0))];
  return list.slice(0, 100);
}

function validMode(value: unknown): 'inherit' | 'allowlist' | undefined {
  return value === 'inherit' || value === 'allowlist' ? value : undefined;
}

export function sanitizePortableCapabilities(
  raw: Record<string, unknown> | undefined | null,
  explicitSkills?: readonly string[],
): CompanionProfileConfigCapabilities {
  const input = raw && typeof raw === 'object' ? raw : {};
  const result: CompanionProfileConfigCapabilities = {};
  const skills = uniqueStrings(explicitSkills ?? input.skills);
  if (skills) result.skills = skills;
  const skillMode = validMode(input.skillMode);
  if (skillMode) result.skillMode = skillMode;
  const skillsExcluded = uniqueStrings(input.skillsExcluded);
  if (skillsExcluded) result.skillsExcluded = skillsExcluded;
  const toolsets = uniqueStrings(input.toolsets);
  if (toolsets) result.toolsets = toolsets;
  const toolsetMode = validMode(input.toolsetMode);
  if (toolsetMode) result.toolsetMode = toolsetMode;
  const mcpServers = uniqueStrings(input.mcpServers);
  if (mcpServers) result.mcpServers = mcpServers;
  const mcpMode = validMode(input.mcpMode);
  if (mcpMode) result.mcpMode = mcpMode;
  if (input.mcpServerNames && typeof input.mcpServerNames === 'object' && !Array.isArray(input.mcpServerNames) && result.mcpServers?.length) {
    const names: Record<string, string> = {};
    for (const id of result.mcpServers) {
      const value = (input.mcpServerNames as Record<string, unknown>)[id];
      if (typeof value === 'string' && value.trim()) names[id] = value.trim().slice(0, 80);
    }
    if (Object.keys(names).length > 0) result.mcpServerNames = names;
  }
  if (typeof input.memory === 'boolean') result.memory = input.memory;
  if (typeof input.inputHandoff === 'boolean') result.inputHandoff = input.inputHandoff;
  if (typeof input.allowSchedulerFollow === 'boolean') result.allowSchedulerFollow = input.allowSchedulerFollow;
  const systemSkillsOff = uniqueStrings(input.systemSkillsOff);
  if (systemSkillsOff) result.systemSkillsOff = systemSkillsOff;
  if (typeof input.gender === 'string' && VALID_GENDERS.has(input.gender)) result.gender = input.gender;
  return result;
}

export function pickUniqueCopyName(baseName: string, existingNames: readonly string[]): string {
  const trimmed = baseName.trim().slice(0, 200) || 'Buddy';
  const taken = new Set(existingNames.map((entry) => normalizeBotName(entry)).filter(Boolean));
  if (!taken.has(normalizeBotName(trimmed))) return trimmed;
  for (let number = 2; number < 100; number += 1) {
    const suffix = `-${number}`;
    const candidate = `${trimmed.slice(0, Math.max(1, 200 - suffix.length))}${suffix}`;
    if (!taken.has(normalizeBotName(candidate))) return candidate;
  }
  return trimmed;
}

export interface PartitionedCapabilitiesResult {
  applicableSkills: string[] | undefined;
  applicableCapabilities: Partial<BotCapabilities> & { systemSkillsOff?: string[] };
  missingSkills: string[];
  missingMcpServers: string[];
  missingToolsets: string[];
}

export function partitionCapabilitiesForTarget(
  desired: CompanionProfileConfigCapabilities,
  catalog: Partial<Record<BotCapabilityKind, BotCapabilityEntry[]>> | null,
  options: {
    filterUnavailableForUpdate: boolean;
    existing?: { skills?: readonly string[]; mcpServers?: readonly string[]; toolsets?: readonly string[] };
  },
): PartitionedCapabilitiesResult {
  const availableIds = (kind: BotCapabilityKind): Set<string> | null => {
    const entries = catalog?.[kind];
    if (!entries) return null;
    return new Set(entries.filter((entry) => entry.available && !entry.personal).map((entry) => entry.id));
  };
  const availableSkills = availableIds('skill');
  const availableMcps = availableIds('mcp');
  const availableToolsets = availableIds('toolset');

  const existingSkills = new Set(options.existing?.skills ?? []);
  const existingMcps = new Set(options.existing?.mcpServers ?? []);
  const existingToolsets = new Set(options.existing?.toolsets ?? []);

  const missingSkills = availableSkills && desired.skills
    ? desired.skills.filter((id) => !availableSkills.has(id))
    : [];
  const missingMcpServers = availableMcps && desired.mcpServers
    ? desired.mcpServers
        .filter((id) => !availableMcps.has(id))
        .map((id) => desired.mcpServerNames?.[id] || id)
    : [];
  const missingToolsets = availableToolsets && desired.toolsets
    ? desired.toolsets.filter((id) => !availableToolsets.has(id))
    : [];

  const filterList = (
    list: string[] | undefined,
    available: Set<string> | null,
    existing: Set<string>,
  ): string[] | undefined => {
    if (!list) return undefined;
    if (!options.filterUnavailableForUpdate || !available) return [...list];
    return list.filter((id) => available.has(id) || existing.has(id));
  };

  const applicableSkills = filterList(desired.skills, availableSkills, existingSkills);
  const applicableMcps = filterList(desired.mcpServers, availableMcps, existingMcps);
  const applicableToolsets = filterList(desired.toolsets, availableToolsets, existingToolsets);

  const applicableCapabilities: Partial<BotCapabilities> & { systemSkillsOff?: string[] } = {};
  if (desired.skillMode !== undefined) applicableCapabilities.skillMode = desired.skillMode;
  if (desired.skillsExcluded !== undefined) applicableCapabilities.skillsExcluded = [...desired.skillsExcluded];
  if (applicableToolsets !== undefined) applicableCapabilities.toolsets = applicableToolsets;
  if (desired.toolsetMode !== undefined) applicableCapabilities.toolsetMode = desired.toolsetMode;
  if (applicableMcps !== undefined) applicableCapabilities.mcpServers = applicableMcps;
  if (desired.mcpMode !== undefined) applicableCapabilities.mcpMode = desired.mcpMode;
  if (desired.memory !== undefined) applicableCapabilities.memory = desired.memory;
  if (desired.inputHandoff !== undefined) applicableCapabilities.inputHandoff = desired.inputHandoff;
  if (desired.allowSchedulerFollow !== undefined) applicableCapabilities.allowSchedulerFollow = desired.allowSchedulerFollow;
  if (desired.systemSkillsOff !== undefined) applicableCapabilities.systemSkillsOff = [...desired.systemSkillsOff];

  return {
    applicableSkills,
    applicableCapabilities,
    missingSkills,
    missingMcpServers,
    missingToolsets,
  };
}

function classifyRemoteError(error: unknown): BotConfigSyncError {
  if (error instanceof BotConfigSyncError) return error;
  if (error instanceof BotModelSelectionRequiredError) return new BotConfigSyncError('MODEL_REQUIRED');
  const ipc = extractIpcError(error);
  const code = ipc?.code;
  if (code === 'ALREADY_EXISTS') return new BotConfigSyncError('DUPLICATE_NAME');
  if (code === 'BOT_CREATION_MODEL_UNAVAILABLE' || (code === 'INVALID_PARAMS' && ipc?.message.endsWith('Model route unavailable'))) {
    return new BotConfigSyncError('REMOTE_MODEL_UNAVAILABLE');
  }
  if (code === 'DEVICE_LINK_ACCESS_REVOKED' || code === 'DEVICE_LINK_REMOTE_DISABLED' || code === 'DEVICE_LINK_CONTROL_DISABLED') {
    return new BotConfigSyncError('REMOTE_CONTROL_OFF');
  }
  if (code === 'DEVICE_LINK_NOT_CONNECTED' || code === 'DEVICE_LINK_DEVICE_OFFLINE') {
    return new BotConfigSyncError('REMOTE_OFFLINE');
  }
  if (code === 'UNSUPPORTED_CAPABILITY' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' || code === 'NOT_FOUND') {
    return new BotConfigSyncError('REMOTE_HOST_UNSUPPORTED');
  }
  return new BotConfigSyncError('FAILED', error instanceof Error ? error.message : undefined);
}

async function readLocalPersonalSkills(botId: string): Promise<CompanionProfileConfigSkill[]> {
  const botsApi = window.electronAPI?.localDb?.bots;
  if (!botsApi?.listSkills || !botsApi?.skills?.read) return [];
  const summaries = await botsApi.listSkills(botId).catch(() => []);
  const skills: CompanionProfileConfigSkill[] = [];
  for (const summary of summaries) {
    const detail = await botsApi.skills.read(botId, summary.slug).catch(() => null);
    if (!detail || !detail.body.trim()) continue;
    skills.push({
      slug: detail.slug,
      name: detail.name,
      description: detail.description,
      body: detail.body,
      enabled: detail.enabled !== false && summary.enabled !== false,
    });
  }
  return skills;
}

async function readRemoteAvatarBase64(avatar: string | null | undefined, deviceId: string): Promise<string | undefined> {
  if (!avatar || !isManagedBotAvatarUrl(avatar)) return undefined;
  const readImage = window.electronAPI?.readCachedImageAsBase64;
  if (typeof readImage !== 'function') return undefined;
  const url = rewriteToRemoteMediaOrigin(avatar, { kind: 'device', deviceId });
  const loaded = await readImage({ url }).catch(() => null);
  return loaded?.base64 || undefined;
}

async function readCloudProfileSnapshot(botId: string): Promise<PortableBotConfig> {
  const reader = companionCloudApi()?.getCompanionProfileSnapshot;
  if (typeof reader !== 'function') throw new BotConfigSyncError('PROFILE_SNAPSHOT_MISSING');
  const result = await reader(botId);
  if (!result.ok) {
    if (result.code === 'CINDY_IDENTITY_BLOCKED') throw new BotConfigSyncError('CINDY_IDENTITY_BLOCKED');
    if (result.code === 'PROFILE_SNAPSHOT_MISSING' || result.code === 'NOT_ENABLED') {
      throw new BotConfigSyncError('PROFILE_SNAPSHOT_MISSING');
    }
    throw new BotConfigSyncError('FAILED');
  }
  const snap = result.snapshot;
  const gender = snap.capabilities.gender && VALID_GENDERS.has(snap.capabilities.gender)
    ? (snap.capabilities.gender as BotProfile['gender'])
    : undefined;
  return {
    name: snap.name,
    description: snap.description,
    identitySource: snap.identitySource,
    userContextSource: snap.userContextSource,
    ...(gender ? { gender } : {}),
    ...(snap.avatar ? { avatar: snap.avatar } : {}),
    ...(snap.avatarImageBase64 ? { avatarImageBase64: snap.avatarImageBase64 } : {}),
    skills: snap.skills,
    capabilities: sanitizePortableCapabilities(snap.capabilities as Record<string, unknown>),
  };
}

export async function readPortableBotConfig(
  source: BotConfigSyncSource,
  assertCurrent: () => void,
): Promise<PortableBotConfig> {
  if (source.bot.templateId === 'cindy') {
    throw new BotConfigSyncError('CINDY_IDENTITY_BLOCKED');
  }
  if (source.kind === 'local') {
    const bot = source.bot;
    const [avatarLoaded, personalSkills] = await Promise.all([
      isManagedBotAvatarUrl(bot.avatar) && typeof window.electronAPI?.readCachedImageAsBase64 === 'function'
        ? window.electronAPI.readCachedImageAsBase64({ url: bot.avatar }).catch(() => null)
        : Promise.resolve(null),
      readLocalPersonalSkills(bot.id),
    ]);
    assertCurrent();
    return {
      name: bot.name,
      description: bot.description,
      identitySource: bot.identitySource ?? '',
      userContextSource: bot.userContextSource ?? '',
      ...(bot.gender ? { gender: bot.gender } : {}),
      ...(avatarLoaded?.base64
        ? { avatarImageBase64: avatarLoaded.base64 }
        : bot.avatar ? { avatar: bot.avatar } : {}),
      ...(bot.avatarColor ? { avatarColor: bot.avatarColor } : {}),
      skills: personalSkills,
      capabilities: sanitizePortableCapabilities(bot.capabilities as unknown as Record<string, unknown>, bot.skills),
    };
  }

  const { bot, cloudSynced } = source;
  if (!bot.online) {
    if (!cloudSynced) throw new BotConfigSyncError('REMOTE_OFFLINE');
    const cloudConfig = await readCloudProfileSnapshot(bot.id);
    assertCurrent();
    return {
      ...cloudConfig,
      ...(bot.avatarColor && !cloudConfig.avatarColor ? { avatarColor: bot.avatarColor } : {}),
    };
  }

  try {
    const supported = await hostDeclaresBotSettings(bot.deviceId);
    assertCurrent();
    if (!supported) {
      if (cloudSynced) return readCloudProfileSnapshot(bot.id);
      throw new BotConfigSyncError('REMOTE_HOST_UNSUPPORTED');
    }
    const caps = await readBotSettingsCaps(bot.deviceId);
    assertCurrent();
    const ops = new Set(caps.ops);
    if (!ops.has('profile.get')) {
      if (cloudSynced) return readCloudProfileSnapshot(bot.id);
      throw new BotConfigSyncError('REMOTE_HOST_UNSUPPORTED');
    }
    const { profile } = await invokeBotSettings<{ profile: BotProfile }>(bot.deviceId, 'profile.get', bot.id);
    assertCurrent();
    if (profile.templateId === 'cindy') {
      throw new BotConfigSyncError('CINDY_IDENTITY_BLOCKED');
    }
    const personalSkills: CompanionProfileConfigSkill[] = [];
    if (ops.has('capabilities.catalog') && ops.has('skills.read')) {
      const catalog = await invokeBotSettings<{
        personal?: Array<{ slug: string; enabled?: boolean }>;
      }>(bot.deviceId, 'capabilities.catalog', bot.id);
      assertCurrent();
      for (const summary of catalog?.personal ?? []) {
        const detail = await invokeBotSettings<{
          slug: string;
          name: string;
          description: string;
          body: string;
          enabled?: boolean;
        } | null>(bot.deviceId, 'skills.read', bot.id, { slug: summary.slug });
        assertCurrent();
        if (!detail || !detail.body.trim()) continue;
        personalSkills.push({
          slug: detail.slug,
          name: detail.name,
          description: detail.description,
          body: detail.body,
          enabled: detail.enabled !== false && summary.enabled !== false,
        });
      }
    }
    const avatarBase64 = await readRemoteAvatarBase64(profile.avatar, bot.deviceId);
    assertCurrent();
    return {
      name: profile.name || bot.name,
      description: profile.description ?? '',
      identitySource: profile.identitySource ?? '',
      userContextSource: profile.userContextSource ?? '',
      ...(profile.gender ? { gender: profile.gender } : {}),
      ...(avatarBase64
        ? { avatarImageBase64: avatarBase64 }
        : profile.avatar && !isManagedBotAvatarUrl(profile.avatar)
          ? { avatar: profile.avatar }
          : {}),
      ...(profile.avatarColor ? { avatarColor: profile.avatarColor } : {}),
      skills: personalSkills,
      capabilities: sanitizePortableCapabilities(profile.capabilities as unknown as Record<string, unknown>, profile.skills),
    };
  } catch (error) {
    if (error instanceof BotConfigSyncError) throw error;
    if (cloudSynced) {
      return readCloudProfileSnapshot(bot.id);
    }
    throw classifyRemoteError(error);
  }
}

async function resolveRemoteCreateAvatarBase64(config: PortableBotConfig): Promise<string> {
  if (config.avatarImageBase64) {
    return config.avatarImageBase64.length <= 60_000
      ? config.avatarImageBase64
      : toRemoteAvatar(config.avatarImageBase64);
  }
  const fallback = await galleryPortrait(0);
  const raw = fallback.split(',')[1] ?? '';
  return raw.length <= 60_000 ? raw : toRemoteAvatar(raw);
}

interface RemoteCatalogResponse {
  entries: Partial<Record<BotCapabilityKind, BotCapabilityEntry[]>> | null;
  personal: Array<{ slug: string; name?: string; enabled?: boolean }> | null;
}

async function fetchRemoteCatalog(
  deviceId: string,
  botId: string,
  ops: ReadonlySet<string>,
): Promise<RemoteCatalogResponse> {
  if (!ops.has('capabilities.catalog')) return { entries: null, personal: null };
  const response = await invokeBotSettings<{
    entries?: Partial<Record<BotCapabilityKind, BotCapabilityEntry[]>>;
    personal?: Array<{ slug: string; name?: string; enabled?: boolean }>;
  }>(deviceId, 'capabilities.catalog', botId).catch(() => null);
  return {
    entries: response?.entries ?? null,
    personal: Array.isArray(response?.personal) ? response.personal : null,
  };
}

export async function syncBotConfigAcrossDevices(input: {
  source: BotConfigSyncSource;
  target: BotConfigSyncTarget;
  locale: string;
  localProfiles: readonly BotProfile[];
}): Promise<BotConfigSyncResult> {
  const owner = getDataOwnerGeneration();
  const assertCurrent = () => {
    if (!isDataOwnerGenerationCurrent(owner)) {
      throw new BotConfigSyncError('OWNER_CHANGED');
    }
  };
  const isCurrent = () => isDataOwnerGenerationCurrent(owner);

  if (input.target.kind === 'remote') {
    let targetOps: Set<string>;
    try {
      await window.electronAPI.deviceLink.openLink(input.target.deviceId);
      assertCurrent();
      const supported = await hostDeclaresBotSettings(input.target.deviceId);
      assertCurrent();
      if (!supported) throw new BotConfigSyncError('REMOTE_HOST_UNSUPPORTED');
      const caps = await readBotSettingsCaps(input.target.deviceId);
      assertCurrent();
      targetOps = new Set(caps.ops);
      if (!targetOps.has('profile.update')) throw new BotConfigSyncError('REMOTE_HOST_UNSUPPORTED');
    } catch (error) {
      throw classifyRemoteError(error);
    }

    const config = await readPortableBotConfig(input.source, assertCurrent);
    assertCurrent();

    let targetBotId: string;
    let createdTarget: CreatedRemoteSyncTarget | undefined;
    let existingOnTarget: BotProfile | null = null;
    if (input.target.mode === 'create') {
      try {
        const avatarImageBase64 = await resolveRemoteCreateAvatarBase64(config);
        assertCurrent();
        const createdName = input.target.name.trim();
        targetBotId = await createRemoteBuddy(
          input.target.deviceId,
          input.locale,
          { name: createdName, avatarImageBase64, requestId: crypto.randomUUID() },
          false,
          assertCurrent,
        );
        assertCurrent();
        createdTarget = { botId: targetBotId, deviceId: input.target.deviceId, name: createdName };
      } catch (error) {
        throw classifyRemoteError(error);
      }
    } else {
      targetBotId = input.target.botId;
      if (targetOps.has('profile.get')) {
        const loaded = await invokeBotSettings<{ profile: BotProfile }>(
          input.target.deviceId,
          'profile.get',
          targetBotId,
        ).catch(() => null);
        assertCurrent();
        existingOnTarget = loaded?.profile ?? null;
        if (existingOnTarget?.templateId === 'cindy') {
          throw new BotConfigSyncError('CINDY_IDENTITY_BLOCKED');
        }
      }
    }

    const remoteCatalog = await fetchRemoteCatalog(input.target.deviceId, targetBotId, targetOps);
    assertCurrent();
    const partitioned = partitionCapabilitiesForTarget(config.capabilities, remoteCatalog.entries, {
      filterUnavailableForUpdate: true,
      existing: existingOnTarget
        ? {
            skills: existingOnTarget.skills,
            mcpServers: existingOnTarget.capabilities.mcpServers,
            toolsets: existingOnTarget.capabilities.toolsets,
          }
        : undefined,
    });

    const patch: Record<string, unknown> = {
      description: config.description,
      identitySource: config.identitySource,
      userContextSource: config.userContextSource,
      ...(config.avatarColor ? { avatarColor: config.avatarColor } : {}),
      ...(partitioned.applicableSkills !== undefined ? { skills: partitioned.applicableSkills } : {}),
      ...(Object.keys(partitioned.applicableCapabilities).length > 0
        ? { capabilities: partitioned.applicableCapabilities }
        : {}),
    };
    if (
      !config.avatarImageBase64
      && config.avatar
      && !isLiveBlackCatAvatar(config.avatar)
      && !isManagedBotAvatarUrl(config.avatar)
    ) {
      patch.avatar = config.avatar;
    }

    try {
      for (const piece of splitProfilePatch(patch)) {
        await invokeBotSettings(input.target.deviceId, 'profile.update', targetBotId, { patch: piece });
        assertCurrent();
      }
      if (input.target.mode === 'update' && config.avatarImageBase64 && targetOps.has('profile.chooseAvatar')) {
        const encoded = config.avatarImageBase64.length <= 60_000
          ? config.avatarImageBase64
          : await toRemoteAvatar(config.avatarImageBase64);
        assertCurrent();
        await invokeBotSettings(input.target.deviceId, 'profile.chooseAvatar', targetBotId, {
          avatarImageBase64: encoded,
        });
        assertCurrent();
      }
    } catch (error) {
      const classified = classifyRemoteError(error);
      if (classified.code === 'OWNER_CHANGED' || !createdTarget) throw classified;
      throw new BotConfigSyncError(classified.code, classified.message, createdTarget);
    }

    const failedPersonalSkills: string[] = [];
    if (config.skills.length > 0 && targetOps.has('skills.save')) {
      for (const skill of config.skills) {
        try {
          await invokeBotSettings(input.target.deviceId, 'skills.save', targetBotId, {
            slug: skill.slug,
            name: skill.name,
            description: skill.description,
            body: skill.body,
          });
          assertCurrent();
          if (input.target.mode === 'update' || !skill.enabled) {
            if (targetOps.has('skills.setEnabled')) {
              await invokeBotSettings(input.target.deviceId, 'skills.setEnabled', targetBotId, {
                slug: skill.slug,
                enabled: skill.enabled,
              });
              assertCurrent();
            } else {
              failedPersonalSkills.push(skill.name || skill.slug);
            }
          }
        } catch (error) {
          if (error instanceof BotConfigSyncError && error.code === 'OWNER_CHANGED') throw error;
          failedPersonalSkills.push(skill.name || skill.slug);
        }
      }
    } else if (config.skills.length > 0) {
      for (const skill of config.skills) failedPersonalSkills.push(skill.name || skill.slug);
    }

    if (input.target.mode === 'update') {
      const sourceSlugs = new Set(config.skills.map((skill) => skill.slug));
      for (const existingSkill of remoteCatalog.personal ?? []) {
        if (sourceSlugs.has(existingSkill.slug)) continue;
        if (!targetOps.has('skills.delete')) {
          failedPersonalSkills.push(existingSkill.name || existingSkill.slug);
          continue;
        }
        try {
          await invokeBotSettings(input.target.deviceId, 'skills.delete', targetBotId, {
            slug: existingSkill.slug,
          });
          assertCurrent();
        } catch (error) {
          if (error instanceof BotConfigSyncError && error.code === 'OWNER_CHANGED') throw error;
          failedPersonalSkills.push(existingSkill.name || existingSkill.slug);
        }
      }
    }

    return {
      botId: targetBotId,
      deviceId: input.target.deviceId,
      mode: input.target.mode,
      missingSkills: partitioned.missingSkills,
      missingMcpServers: partitioned.missingMcpServers,
      missingToolsets: partitioned.missingToolsets,
      failedPersonalSkills,
    };
  }

  const config = await readPortableBotConfig(input.source, assertCurrent);
  assertCurrent();

  let targetBot: BotProfile;
  let catalog: Partial<Record<BotCapabilityKind, BotCapabilityEntry[]>> | null = null;
  let missingSkills: string[] = [];
  let missingMcpServers: string[] = [];
  let missingToolsets: string[] = [];

  const localTarget = input.target;
  if (localTarget.kind !== 'local') throw new BotConfigSyncError('FAILED');
  if (localTarget.mode === 'create') {
    const createCapabilities: Partial<BotCapabilities> & Record<string, unknown> = {
      ...(config.capabilities.skillMode ? { skillMode: config.capabilities.skillMode } : {}),
      ...(config.capabilities.skillsExcluded ? { skillsExcluded: [...config.capabilities.skillsExcluded] } : {}),
      ...(config.capabilities.toolsets ? { toolsets: [...config.capabilities.toolsets] } : {}),
      ...(config.capabilities.toolsetMode ? { toolsetMode: config.capabilities.toolsetMode } : {}),
      ...(config.capabilities.mcpServers ? { mcpServers: [...config.capabilities.mcpServers] } : {}),
      ...(config.capabilities.mcpMode ? { mcpMode: config.capabilities.mcpMode } : {}),
      ...(config.capabilities.mcpServerNames ? { mcpServerNames: { ...config.capabilities.mcpServerNames } } : {}),
      ...(typeof config.capabilities.memory === 'boolean' ? { memory: config.capabilities.memory } : {}),
      ...(typeof config.capabilities.inputHandoff === 'boolean' ? { inputHandoff: config.capabilities.inputHandoff } : {}),
      ...(typeof config.capabilities.allowSchedulerFollow === 'boolean' ? { allowSchedulerFollow: config.capabilities.allowSchedulerFollow } : {}),
      ...(config.capabilities.systemSkillsOff ? { systemSkillsOff: [...config.capabilities.systemSkillsOff] } : {}),
    };
    try {
      targetBot = await addBotProfileAndWait({
        name: localTarget.name.trim(),
        description: config.description,
        identitySource: config.identitySource,
        userContextSource: config.userContextSource,
        ...(config.gender ? { gender: config.gender } : {}),
        ...(config.avatarImageBase64
          ? { avatarImageBase64: config.avatarImageBase64 }
          : config.avatar
            ? { avatar: isLiveBlackCatAvatar(config.avatar) ? LIVE_BLACK_CAT_AVATAR : config.avatar }
            : {}),
        ...(config.avatarColor ? { avatarColor: config.avatarColor } : {}),
        ...(config.capabilities.skills ? { skills: [...config.capabilities.skills] } : {}),
        ...(Object.keys(createCapabilities).length > 0 ? { capabilities: createCapabilities } : {}),
      });
      assertCurrent();
    } catch (error) {
      throw classifyRemoteError(error);
    }

    if (targetBot.canonicalSessionId) {
      catalog = await localBotSettingsTarget.capabilities
        .load(targetBot, getEffectiveBotModelChain(), isCurrent)
        .catch(() => null);
      assertCurrent();
      const report = partitionCapabilitiesForTarget(config.capabilities, catalog, {
        filterUnavailableForUpdate: false,
      });
      missingSkills = report.missingSkills;
      missingMcpServers = report.missingMcpServers;
      missingToolsets = report.missingToolsets;
    }
  } else {
    const existing = input.localProfiles.find((candidate) => candidate.id === localTarget.botId);
    if (!existing) throw new BotConfigSyncError('FAILED', 'Target buddy not found');
    if (existing.templateId === 'cindy') throw new BotConfigSyncError('CINDY_IDENTITY_BLOCKED');

    if (existing.canonicalSessionId) {
      catalog = await localBotSettingsTarget.capabilities
        .load(existing, getEffectiveBotModelChain(), isCurrent)
        .catch(() => null);
      assertCurrent();
    }
    const partitioned = partitionCapabilitiesForTarget(config.capabilities, catalog, {
      filterUnavailableForUpdate: true,
      existing: {
        skills: existing.skills,
        mcpServers: existing.capabilities.mcpServers,
        toolsets: existing.capabilities.toolsets,
      },
    });
    missingSkills = partitioned.missingSkills;
    missingMcpServers = partitioned.missingMcpServers;
    missingToolsets = partitioned.missingToolsets;

    const patch: BotProfileUpdatePatch = {
      description: config.description,
      identitySource: config.identitySource,
      userContextSource: config.userContextSource,
      ...(config.gender ? { gender: config.gender } : {}),
      ...(config.avatarColor ? { avatarColor: config.avatarColor } : {}),
      ...(!config.avatarImageBase64 && config.avatar && !isManagedBotAvatarUrl(config.avatar)
        ? { avatar: config.avatar }
        : {}),
      ...(partitioned.applicableSkills !== undefined ? { skills: partitioned.applicableSkills } : {}),
      ...(Object.keys(partitioned.applicableCapabilities).length > 0
        ? { capabilities: partitioned.applicableCapabilities }
        : {}),
    };
    try {
      targetBot = await updateBotProfile(existing.id, patch);
      assertCurrent();
      if (config.avatarImageBase64) {
        await chooseBotAvatar(existing.id, config.avatarImageBase64);
        assertCurrent();
      }
    } catch (error) {
      throw classifyRemoteError(error);
    }
  }

  const failedPersonalSkills: string[] = [];
  const localSkillsApi = window.electronAPI?.localDb?.bots?.skills;
  if (config.skills.length > 0 && localSkillsApi?.save) {
    for (const skill of config.skills) {
      try {
        await localSkillsApi.save(targetBot.id, {
          slug: skill.slug,
          name: skill.name,
          description: skill.description,
          body: skill.body,
        });
        assertCurrent();
        if (localTarget.mode === 'update' || !skill.enabled) {
          if (typeof localSkillsApi.setEnabled === 'function') {
            await localSkillsApi.setEnabled(targetBot.id, skill.slug, skill.enabled);
            assertCurrent();
          } else {
            failedPersonalSkills.push(skill.name || skill.slug);
          }
        }
      } catch (error) {
        if (error instanceof BotConfigSyncError && error.code === 'OWNER_CHANGED') throw error;
        failedPersonalSkills.push(skill.name || skill.slug);
      }
    }
  } else if (config.skills.length > 0) {
    for (const skill of config.skills) failedPersonalSkills.push(skill.name || skill.slug);
  }

  if (localTarget.mode === 'update') {
    const listSkills = window.electronAPI?.localDb?.bots?.listSkills;
    const existingLocalSkills = typeof listSkills === 'function'
      ? await listSkills(targetBot.id).catch(() => null)
      : null;
    assertCurrent();
    const sourceSlugs = new Set(config.skills.map((skill) => skill.slug));
    for (const existingSkill of existingLocalSkills ?? []) {
      if (sourceSlugs.has(existingSkill.slug)) continue;
      if (typeof localSkillsApi?.delete !== 'function') {
        failedPersonalSkills.push(existingSkill.name || existingSkill.slug);
        continue;
      }
      try {
        await localSkillsApi.delete(targetBot.id, existingSkill.slug);
        assertCurrent();
      } catch (error) {
        if (error instanceof BotConfigSyncError && error.code === 'OWNER_CHANGED') throw error;
        failedPersonalSkills.push(existingSkill.name || existingSkill.slug);
      }
    }
  }

  return {
    botId: targetBot.id,
    mode: input.target.mode,
    missingSkills,
    missingMcpServers,
    missingToolsets,
    failedPersonalSkills,
  };
}
