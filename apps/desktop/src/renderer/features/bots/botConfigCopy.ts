import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  isManagedBotAvatarUrl,
  portableBotAvatarOrFallback,
} from '../../../shared/botAvatarValue';
import { normalizeBotName } from '../../../shared/botCreation';
import type {
  CompanionConfigCapabilitiesSnapshot,
  CompanionConfigSkillSnapshot,
  CompanionConfigSnapshot,
  CompanionConfigSnapshotErrorCode,
} from '../../../shared/companionCloud';
import { createIpcError } from '../../../shared/ipc-errors';
import type { BotSkillDetail, BotSkillSummary } from '../../../shared/botSkill';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { galleryPortrait } from './BotPortraitPicker';
import type { BotCapabilityEntry, BotCapabilityKind } from './botSettingsTarget';
import {
  addBotProfileAndWait,
  chooseBotAvatar,
  ensureBotProfilesLoaded,
  getBotProfiles,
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
import {
  hostDeclaresBotSettings,
  invokeBotSettings,
  readBotSettingsCaps,
  splitProfilePatch,
} from './remoteBotSettingsClient';
import { readRemoteBots, retryRemoteBotRoster } from './useRemoteBots';

export type BotConfigCopySource =
  | { kind: 'local'; botId: string; name: string }
  | { kind: 'remote'; deviceId: string; deviceName: string; botId: string; name: string; online: boolean };

export type BotConfigCopyTarget =
  | { kind: 'local'; existingBotId?: string; existingBotName?: string }
  | { kind: 'remote'; deviceId: string; deviceName: string; existingBotId?: string; existingBotName?: string };

export interface BotConfigCopyMissingCapabilities {
  skills: string[];
  mcpServers: string[];
  toolsets: string[];
  personalSkillsSkipped: string[];
}

export interface BotConfigCopyResult {
  botId: string;
  botName: string;
  deviceId: string | null;
  mode: 'create' | 'update';
  sourceKind: 'local' | 'remote' | 'cloud';
  missing: BotConfigCopyMissingCapabilities;
}

export class BotConfigCopyError extends Error {
  readonly code: CompanionConfigSnapshotErrorCode | 'UNSUPPORTED_CAPABILITY' | 'OWNER_CHANGED';

  constructor(code: CompanionConfigSnapshotErrorCode | 'UNSUPPORTED_CAPABILITY' | 'OWNER_CHANGED', message: string) {
    super(message);
    this.name = 'BotConfigCopyError';
    this.code = code;
  }
}

const MAX_REFS = 100;
const MAX_REF_LENGTH = 200;
const MAX_PERSONAL_SKILLS = 50;

export function isCopyableBotIdentity(bot: { id: string; templateId?: string | null }): boolean {
  if (bot.templateId === 'cindy') return false;
  if (bot.id === 'cindy-default' || bot.id.startsWith('cindy-default-')) return false;
  return true;
}

function uniqueRefs(values: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  return [...new Set(values.filter((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= MAX_REF_LENGTH))].slice(0, MAX_REFS);
}

export function sanitizeBotConfigCapabilities(
  rawSkills: readonly string[] | undefined,
  rawCaps: Partial<BotCapabilities> & CompanionConfigCapabilitiesSnapshot,
  gender?: string,
): CompanionConfigCapabilitiesSnapshot {
  const result: CompanionConfigCapabilitiesSnapshot = {};
  const skills = uniqueRefs(rawSkills ?? rawCaps.skills);
  if (skills) result.skills = skills;
  if (rawCaps.skillMode === 'inherit' || rawCaps.skillMode === 'allowlist') result.skillMode = rawCaps.skillMode;
  const excluded = uniqueRefs(rawCaps.skillsExcluded);
  if (excluded) result.skillsExcluded = excluded;
  const toolsets = uniqueRefs(rawCaps.toolsets);
  if (toolsets) result.toolsets = toolsets;
  if (rawCaps.toolsetMode === 'inherit' || rawCaps.toolsetMode === 'allowlist') result.toolsetMode = rawCaps.toolsetMode;
  const mcpServers = uniqueRefs(rawCaps.mcpServers);
  if (mcpServers) result.mcpServers = mcpServers;
  if (rawCaps.mcpMode === 'inherit' || rawCaps.mcpMode === 'allowlist') result.mcpMode = rawCaps.mcpMode;
  if (rawCaps.mcpServerNames && mcpServers?.length) {
    const names: Record<string, string> = {};
    for (const id of mcpServers) {
      const label = rawCaps.mcpServerNames[id];
      if (typeof label === 'string' && label.trim()) names[id] = label.trim().slice(0, 80);
    }
    if (Object.keys(names).length > 0) result.mcpServerNames = names;
  }
  if (typeof rawCaps.memory === 'boolean') result.memory = rawCaps.memory;
  if (typeof rawCaps.inputHandoff === 'boolean') result.inputHandoff = rawCaps.inputHandoff;
  if (typeof rawCaps.allowSchedulerFollow === 'boolean') result.allowSchedulerFollow = rawCaps.allowSchedulerFollow;
  if (Array.isArray(rawCaps.systemSkillsOff)) {
    result.systemSkillsOff = [...new Set(rawCaps.systemSkillsOff.filter((id) => typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id)))].slice(0, 16);
  }
  if (typeof gender === 'string' && gender.length <= 16) result.gender = gender;
  return result;
}

export function chooseCopiedBotName(sourceName: string, existingNames: readonly string[]): string {
  const trimmed = sourceName.trim().slice(0, 200) || 'Buddy';
  const taken = new Set(existingNames.map((name) => normalizeBotName(name)));
  if (!taken.has(normalizeBotName(trimmed))) return trimmed;
  for (let index = 2; index < 100; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${trimmed.slice(0, Math.max(1, 200 - suffix.length))}${suffix}`;
    if (!taken.has(normalizeBotName(candidate))) return candidate;
  }
  throw createIpcError('ALREADY_EXISTS', 'No free name for the copied buddy');
}

export function reconcileTargetCapabilities(
  source: CompanionConfigCapabilitiesSnapshot,
  catalog: Partial<Record<BotCapabilityKind, ReadonlyArray<Pick<BotCapabilityEntry, 'id' | 'available'>>>> | null,
): {
  skills: string[];
  capabilities: Record<string, unknown>;
  missing: Pick<BotConfigCopyMissingCapabilities, 'skills' | 'mcpServers' | 'toolsets'>;
} {
  const missingSkills: string[] = [];
  const missingMcps: string[] = [];
  const missingToolsets: string[] = [];

  const availableIds = (kind: BotCapabilityKind): Set<string> | null => {
    const entries = catalog?.[kind];
    if (!entries) return null;
    return new Set(entries.filter((entry) => entry.available).map((entry) => entry.id));
  };

  const availableSkills = availableIds('skill');
  const rawSkills = source.skills ?? [];
  const skills = availableSkills
    ? rawSkills.filter((id) => {
        if (availableSkills.has(id)) return true;
        missingSkills.push(id);
        return false;
      })
    : [...rawSkills];

  const availableMcps = availableIds('mcp');
  const rawMcps = source.mcpServers ?? [];
  const mcpServers = availableMcps
    ? rawMcps.filter((id) => {
        if (availableMcps.has(id)) return true;
        missingMcps.push(source.mcpServerNames?.[id] || id);
        return false;
      })
    : [...rawMcps];

  const availableToolsets = availableIds('toolset');
  const rawToolsets = source.toolsets ?? [];
  const toolsets = availableToolsets
    ? rawToolsets.filter((id) => {
        if (availableToolsets.has(id)) return true;
        missingToolsets.push(id);
        return false;
      })
    : [...rawToolsets];

  const capabilities: Partial<BotCapabilities> & { systemSkillsOff?: string[] } = {
    skillMode: source.skillMode ?? 'inherit',
    skillsExcluded: source.skillsExcluded ?? [],
    toolsetMode: source.toolsetMode ?? 'inherit',
    toolsets,
    mcpMode: source.mcpMode ?? 'inherit',
    mcpServers,
    ...(typeof source.memory === 'boolean' ? { memory: source.memory } : {}),
    ...(typeof source.inputHandoff === 'boolean' ? { inputHandoff: source.inputHandoff } : {}),
    ...(typeof source.allowSchedulerFollow === 'boolean' ? { allowSchedulerFollow: source.allowSchedulerFollow } : {}),
    ...(source.systemSkillsOff !== undefined ? { systemSkillsOff: source.systemSkillsOff } : {}),
  };

  return {
    skills,
    capabilities,
    missing: {
      skills: missingSkills,
      mcpServers: missingMcps,
      toolsets: missingToolsets,
    },
  };
}

function remoteCapabilitiesPatch(
  capabilities: Partial<BotCapabilities> & { systemSkillsOff?: string[] },
): Record<string, unknown> {
  const { skillsExcluded: _excluded, ...remoteSafe } = capabilities;
  return remoteSafe;
}

function emptyMissing(): BotConfigCopyMissingCapabilities {
  return { skills: [], mcpServers: [], toolsets: [], personalSkillsSkipped: [] };
}

export function totalMissingCapabilities(missing: BotConfigCopyMissingCapabilities): string[] {
  return [
    ...missing.skills,
    ...missing.mcpServers,
    ...missing.toolsets,
    ...missing.personalSkillsSkipped,
  ];
}

async function readLocalPersonalSkills(botId: string): Promise<CompanionConfigSkillSnapshot[]> {
  const bots = window.electronAPI.localDb?.bots;
  if (!bots?.listSkills || !bots.skills?.read) return [];
  let list: BotSkillSummary[];
  try {
    list = await bots.listSkills(botId);
  } catch {
    return [];
  }
  const results: CompanionConfigSkillSnapshot[] = [];
  for (const item of list.slice(0, MAX_PERSONAL_SKILLS)) {
    try {
      const detail = await bots.skills.read(botId, item.slug);
      if (!detail || !detail.body.trim()) continue;
      results.push({
        slug: detail.slug,
        name: (detail.name.trim() || detail.slug).slice(0, 64),
        description: (detail.description.trim() || detail.name.trim() || detail.slug).slice(0, 280),
        body: detail.body,
        enabled: detail.enabled !== false && item.enabled !== false,
      });
    } catch {
    }
  }
  return results;
}

async function readRemotePersonalSkills(
  deviceId: string,
  botId: string,
  ops: ReadonlySet<string>,
): Promise<CompanionConfigSkillSnapshot[]> {
  if (!ops.has('capabilities.catalog') || !ops.has('skills.read')) return [];
  try {
    const catalog = await invokeBotSettings<{ personal?: BotSkillSummary[] }>(
      deviceId,
      'capabilities.catalog',
      botId,
    );
    const personal = Array.isArray(catalog?.personal) ? catalog.personal : [];
    const results: CompanionConfigSkillSnapshot[] = [];
    for (const item of personal.slice(0, MAX_PERSONAL_SKILLS)) {
      try {
        const detail = await invokeBotSettings<BotSkillDetail | null>(
          deviceId,
          'skills.read',
          botId,
          { slug: item.slug },
        );
        if (!detail || !detail.body.trim()) continue;
        results.push({
          slug: detail.slug,
          name: (detail.name.trim() || detail.slug).slice(0, 64),
          description: (detail.description.trim() || detail.name.trim() || detail.slug).slice(0, 280),
          body: detail.body,
          enabled: detail.enabled !== false && item.enabled !== false,
        });
      } catch {
      }
    }
    return results;
  } catch {
    return [];
  }
}

async function readManagedAvatarBase64(avatar: string, deviceId?: string): Promise<string | undefined> {
  try {
    let url = avatar;
    if (deviceId) {
      const resolved = await window.electronAPI.maker?.resolveCompanionAvatar?.({
        avatar,
        deviceId,
        fetch: true,
      });
      if (!resolved) return undefined;
      url = resolved;
    }
    const image = await window.electronAPI.readCachedImageAsBase64?.({ url });
    return image?.base64 || undefined;
  } catch {
    return undefined;
  }
}

async function readSourceSnapshot(
  source: BotConfigCopySource,
  assertCurrent: () => void,
): Promise<{ snapshot: CompanionConfigSnapshot; sourceKind: 'local' | 'remote' | 'cloud' }> {
  if (source.kind === 'local') {
    await ensureBotProfilesLoaded().catch(() => undefined);
    assertCurrent();
    const bot = getBotProfiles().find((item) => item.id === source.botId);
    if (!bot) throw new BotConfigCopyError('NOT_FOUND', 'Buddy not found');
    if (!isCopyableBotIdentity(bot)) throw new BotConfigCopyError('CINDY_NOT_ALLOWED', 'Default Cindy cannot be copied');
    const [avatarImageBase64, personalSkills] = await Promise.all([
      isManagedBotAvatarUrl(bot.avatar) ? readManagedAvatarBase64(bot.avatar) : Promise.resolve(undefined),
      readLocalPersonalSkills(bot.id),
    ]);
    assertCurrent();
    return {
      sourceKind: 'local',
      snapshot: {
        name: bot.name,
        description: bot.description,
        identitySource: bot.identitySource ?? '',
        userContextSource: bot.userContextSource ?? '',
        ...(avatarImageBase64 ? { avatarImageBase64 } : { avatar: bot.avatar }),
        avatarColor: bot.avatarColor,
        ...(bot.gender ? { gender: bot.gender } : {}),
        capabilities: sanitizeBotConfigCapabilities(bot.skills, bot.capabilities, bot.gender),
        personalSkills,
      },
    };
  }

  if (source.online) {
    try {
      await window.electronAPI.deviceLink.openLink(source.deviceId);
      assertCurrent();
      if (await hostDeclaresBotSettings(source.deviceId)) {
        const caps = await readBotSettingsCaps(source.deviceId);
        assertCurrent();
        const opSet = new Set<string>(caps.ops);
        if (opSet.has('profile.get')) {
          const { profile } = await invokeBotSettings<{ profile: BotProfile }>(
            source.deviceId,
            'profile.get',
            source.botId,
          );
          assertCurrent();
          if (!isCopyableBotIdentity(profile)) {
            throw new BotConfigCopyError('CINDY_NOT_ALLOWED', 'Default Cindy cannot be copied');
          }
          const [avatarImageBase64, personalSkills] = await Promise.all([
            isManagedBotAvatarUrl(profile.avatar)
              ? readManagedAvatarBase64(profile.avatar, source.deviceId)
              : Promise.resolve(undefined),
            readRemotePersonalSkills(source.deviceId, source.botId, opSet),
          ]);
          assertCurrent();
          return {
            sourceKind: 'remote',
            snapshot: {
              name: profile.name,
              description: profile.description,
              identitySource: profile.identitySource ?? '',
              userContextSource: profile.userContextSource ?? '',
              ...(avatarImageBase64
                ? { avatarImageBase64 }
                : { avatar: portableBotAvatarOrFallback(profile.avatar) }),
              avatarColor: profile.avatarColor,
              ...(profile.gender ? { gender: profile.gender } : {}),
              capabilities: sanitizeBotConfigCapabilities(profile.skills, profile.capabilities, profile.gender),
              personalSkills,
            },
          };
        }
      }
    } catch (error) {
      if (error instanceof BotConfigCopyError) throw error;
    }
  }

  assertCurrent();
  const cloudApi = companionCloudApi();
  if (typeof cloudApi?.readCompanionConfigSnapshot !== 'function') {
    throw new BotConfigCopyError(
      source.online ? 'UNSUPPORTED_CAPABILITY' : 'NOT_ENABLED',
      'Configuration snapshot unavailable',
    );
  }
  const result = await cloudApi.readCompanionConfigSnapshot(source.botId);
  assertCurrent();
  if (!result.ok) {
    throw new BotConfigCopyError(result.code, `Cloud snapshot failed: ${result.code}`);
  }
  return { sourceKind: 'cloud', snapshot: result.snapshot };
}

async function resolveRemoteCreateAvatarBase64(snapshot: CompanionConfigSnapshot): Promise<string> {
  if (snapshot.avatarImageBase64) {
    return snapshot.avatarImageBase64.length <= 60_000
      ? snapshot.avatarImageBase64
      : toRemoteAvatar(snapshot.avatarImageBase64);
  }
  const fallbackDataUrl = await galleryPortrait(0);
  const raw = fallbackDataUrl.split(',')[1] ?? '';
  return raw.length <= 60_000 ? raw : toRemoteAvatar(raw);
}

export async function copyBotConfiguration(params: {
  source: BotConfigCopySource;
  target: BotConfigCopyTarget;
  locale: string;
}): Promise<BotConfigCopyResult> {
  const owner = getDataOwnerGeneration();
  const assertCurrent = () => {
    if (!isDataOwnerGenerationCurrent(owner)) {
      throw new BotConfigCopyError('OWNER_CHANGED', 'Account changed');
    }
  };

  const { snapshot, sourceKind } = await readSourceSnapshot(params.source, assertCurrent);
  const missing = emptyMissing();

  if (params.target.kind === 'local') {
    await ensureBotProfilesLoaded().catch(() => undefined);
    assertCurrent();
    const localBots = getBotProfiles();
    let targetBot: BotProfile;
    let mode: 'create' | 'update' = 'create';

    if (params.target.existingBotId) {
      mode = 'update';
      const existing = localBots.find((item) => item.id === params.target.existingBotId);
      if (!existing) throw new BotConfigCopyError('NOT_FOUND', 'Target buddy not found');
      if (!isCopyableBotIdentity(existing)) {
        throw new BotConfigCopyError('CINDY_NOT_ALLOWED', 'Default Cindy cannot be overwritten');
      }
      targetBot = existing;
    } else {
      const name = chooseCopiedBotName(
        snapshot.name,
        localBots.filter((item) => item.status !== 'archived').map((item) => item.name),
      );
      const portableAvatar = snapshot.avatar && !isLiveBlackCatAvatar(snapshot.avatar)
        ? portableBotAvatarOrFallback(snapshot.avatar)
        : undefined;
      const gender = snapshot.gender === 'female' || snapshot.gender === 'male' || snapshot.gender === 'neutral'
        ? snapshot.gender
        : undefined;
      targetBot = await addBotProfileAndWait({
        name,
        description: snapshot.description,
        identitySource: snapshot.identitySource,
        userContextSource: snapshot.userContextSource,
        ...(gender ? { gender } : {}),
        ...(snapshot.avatarImageBase64
          ? { avatarImageBase64: snapshot.avatarImageBase64 }
          : portableAvatar
            ? { avatar: portableAvatar }
            : {}),
        ...(snapshot.avatarColor ? { avatarColor: snapshot.avatarColor } : {}),
      });
      assertCurrent();
    }

    let localCatalog: Partial<Record<BotCapabilityKind, BotCapabilityEntry[]>> | null = null;
    if (targetBot.canonicalSessionId) {
      try {
        localCatalog = await localBotSettingsTarget.capabilities.load(
          targetBot,
          getEffectiveBotModelChain(),
          () => isDataOwnerGenerationCurrent(owner),
        );
      } catch {
        localCatalog = null;
      }
    }
    assertCurrent();
    const reconciled = reconcileTargetCapabilities(snapshot.capabilities, localCatalog);
    missing.skills.push(...reconciled.missing.skills);
    missing.mcpServers.push(...reconciled.missing.mcpServers);
    missing.toolsets.push(...reconciled.missing.toolsets);

    const portableAvatar = snapshot.avatar && !isLiveBlackCatAvatar(snapshot.avatar)
      ? portableBotAvatarOrFallback(snapshot.avatar)
      : undefined;
    const updatePatch: BotProfileUpdatePatch = {
      skills: reconciled.skills,
      capabilities: reconciled.capabilities,
      ...(mode === 'update' ? {
        description: snapshot.description,
        identitySource: snapshot.identitySource,
        userContextSource: snapshot.userContextSource,
        ...(snapshot.avatarColor ? { avatarColor: snapshot.avatarColor } : {}),
        ...(!snapshot.avatarImageBase64 && portableAvatar ? { avatar: portableAvatar } : {}),
      } : {}),
    };
    await updateBotProfile(targetBot.id, updatePatch);
    assertCurrent();

    if (mode === 'update' && snapshot.avatarImageBase64) {
      try {
        await chooseBotAvatar(targetBot.id, snapshot.avatarImageBase64);
      } catch {
      }
      assertCurrent();
    }

    const skillsApi = window.electronAPI.localDb?.bots?.skills;
    if (skillsApi?.save) {
      for (const skill of snapshot.personalSkills) {
        assertCurrent();
        try {
          await skillsApi.save(targetBot.id, {
            slug: skill.slug,
            name: skill.name,
            description: skill.description,
            body: skill.body,
          });
          if (!skill.enabled && skillsApi.setEnabled) {
            await skillsApi.setEnabled(targetBot.id, skill.slug, false);
          }
        } catch {
          missing.personalSkillsSkipped.push(skill.name);
        }
      }
    } else if (snapshot.personalSkills.length > 0) {
      missing.personalSkillsSkipped.push(...snapshot.personalSkills.map((skill) => skill.name));
    }

    await ensureBotProfilesLoaded(true).catch(() => undefined);
    return {
      botId: targetBot.id,
      botName: targetBot.name,
      deviceId: null,
      mode,
      sourceKind,
      missing,
    };
  }

  const targetDeviceId = params.target.deviceId;
  await window.electronAPI.deviceLink.openLink(targetDeviceId);
  assertCurrent();
  if (!(await hostDeclaresBotSettings(targetDeviceId))) {
    throw new BotConfigCopyError('UNSUPPORTED_CAPABILITY', 'Target computer does not support remote buddy settings');
  }
  const caps = await readBotSettingsCaps(targetDeviceId);
  assertCurrent();
  const opSet = new Set<string>(caps.ops);
  if (!opSet.has('profile.update')) {
    throw new BotConfigCopyError('UNSUPPORTED_CAPABILITY', 'Target computer does not support remote buddy updates');
  }

  let targetBotId: string;
  let targetBotName: string;
  let mode: 'create' | 'update' = 'create';

  if (params.target.existingBotId) {
    mode = 'update';
    if (!isCopyableBotIdentity({ id: params.target.existingBotId })) {
      throw new BotConfigCopyError('CINDY_NOT_ALLOWED', 'Default Cindy cannot be overwritten');
    }
    targetBotId = params.target.existingBotId;
    targetBotName = params.target.existingBotName || snapshot.name;
  } else {
    const remoteRoster = readRemoteBots().filter(
      (bot) => bot.deviceId === targetDeviceId && bot.status !== 'archived',
    );
    targetBotName = chooseCopiedBotName(
      snapshot.name,
      remoteRoster.map((bot) => bot.name),
    );
    const avatarBase64 = await resolveRemoteCreateAvatarBase64(snapshot);
    assertCurrent();
    targetBotId = await createRemoteBuddy(
      targetDeviceId,
      params.locale,
      {
        name: targetBotName,
        avatarImageBase64: avatarBase64,
        requestId: crypto.randomUUID(),
      },
      false,
      () => undefined,
    );
    assertCurrent();
  }

  let remoteCatalog: Partial<Record<BotCapabilityKind, ReadonlyArray<Pick<BotCapabilityEntry, 'id' | 'available'>>>> | null = null;
  if (opSet.has('capabilities.catalog')) {
    try {
      const response = await invokeBotSettings<{ entries?: Partial<Record<BotCapabilityKind, BotCapabilityEntry[]>> }>(
        targetDeviceId,
        'capabilities.catalog',
        targetBotId,
      );
      remoteCatalog = response?.entries ?? null;
    } catch {
      remoteCatalog = null;
    }
  }
  assertCurrent();
  const reconciled = reconcileTargetCapabilities(snapshot.capabilities, remoteCatalog);
  missing.skills.push(...reconciled.missing.skills);
  missing.mcpServers.push(...reconciled.missing.mcpServers);
  missing.toolsets.push(...reconciled.missing.toolsets);

  const portableAvatar = snapshot.avatar && !isLiveBlackCatAvatar(snapshot.avatar)
    ? portableBotAvatarOrFallback(snapshot.avatar)
    : undefined;
  const fullPatch: Record<string, unknown> = {
    description: snapshot.description,
    identitySource: snapshot.identitySource,
    userContextSource: snapshot.userContextSource,
    skills: reconciled.skills,
    capabilities: remoteCapabilitiesPatch(reconciled.capabilities),
    ...(snapshot.avatarColor ? { avatarColor: snapshot.avatarColor } : {}),
    ...(!snapshot.avatarImageBase64 && portableAvatar ? { avatar: portableAvatar } : {}),
  };
  for (const part of splitProfilePatch(fullPatch)) {
    assertCurrent();
    await invokeBotSettings(targetDeviceId, 'profile.update', targetBotId, { patch: part });
  }
  assertCurrent();

  if (mode === 'update' && snapshot.avatarImageBase64 && opSet.has('profile.chooseAvatar')) {
    try {
      const resized = snapshot.avatarImageBase64.length <= 60_000
        ? snapshot.avatarImageBase64
        : await toRemoteAvatar(snapshot.avatarImageBase64);
      assertCurrent();
      await invokeBotSettings(targetDeviceId, 'profile.chooseAvatar', targetBotId, {
        avatarImageBase64: resized,
      });
    } catch {
    }
  }

  if (opSet.has('skills.save')) {
    for (const skill of snapshot.personalSkills) {
      assertCurrent();
      try {
        await invokeBotSettings(targetDeviceId, 'skills.save', targetBotId, {
          slug: skill.slug,
          name: skill.name,
          description: skill.description,
          body: skill.body,
        });
        if (!skill.enabled && opSet.has('skills.setEnabled')) {
          await invokeBotSettings(targetDeviceId, 'skills.setEnabled', targetBotId, {
            slug: skill.slug,
            enabled: false,
          });
        }
      } catch {
        missing.personalSkillsSkipped.push(skill.name);
      }
    }
  } else if (snapshot.personalSkills.length > 0) {
    missing.personalSkillsSkipped.push(...snapshot.personalSkills.map((skill) => skill.name));
  }

  retryRemoteBotRoster(targetDeviceId);
  return {
    botId: targetBotId,
    botName: targetBotName,
    deviceId: targetDeviceId,
    mode,
    sourceKind,
    missing,
  };
}
