import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { BOT_AVATAR_MAX_BYTES, isSingleBotAvatarGrapheme, LIVE_BLACK_CAT_AVATAR } from '../../shared/botAvatarValue.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions } from '../localDb/schema.js';
import { CompanionAvatarSyncError, type CompanionLog, withCompanionRequestGuard, type CompanionApi } from './types.js';

const CLOUD_AVATAR_PRESET = /^cindy:\/\/avatar\/preset\/(?:cindy|dash|lizi)$/;

export async function readCompanionActorProfile(botId: string) {
  const [saved] = await getDbClient().drizzle.select({ profile: botProfiles, capabilitiesJson: botProfileVersions.capabilitiesJson })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)).limit(1);
  if (!saved) throw new Error('PROFILE_UNAVAILABLE');
  return { profile: saved.profile, keepCloudAvatar: JSON.parse(saved.capabilitiesJson).cloudAvatarFallback === true };
}

function isWebAvatar(value: string | null): boolean {
  if (!value || !/^https?:\/\//i.test(value)) return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password;
}

type AvatarStage = 'read' | 'validate' | 'presign' | 'put' | 'upload';
type AvatarCode = 'AVATAR_READ_FAILED' | 'INVALID_AVATAR' | 'AVATAR_UPLOAD_FAILED';

export function createAvatarWarning(log: CompanionLog | undefined) {
  const nextWarning = new Map<AvatarStage, number>();
  return (stage: AvatarStage, code: AvatarCode) => {
    const now = Date.now();
    if (now < (nextWarning.get(stage) ?? 0)) return;
    nextWarning.set(stage, now + 60_000);
    log?.warn('Companion avatar sync failed', { stage, code });
  };
}

export async function publishCompanionActorProfile(input: {
  warnAvatar?: ReturnType<typeof createAvatarWarning>;
  actor: { id: string; name: string; avatar?: string | null; avatarSource?: string | null };
  profile: { id: string; displayName: string; avatar: string | null };
  keepCloudAvatar: boolean;
  supportsLiveBlackCat?: boolean;
  assertCurrent(): void;
  settle?: () => Promise<void>;
  api: CompanionApi;
  readLivePortrait?: () => Promise<Buffer | undefined>;
  readAvatar(url: string): Promise<{ buffer: Buffer; mimeType: string }>;
  uploadAvatar(image: { buffer: Buffer; mimeType: string }): Promise<string>;
}) {
  const { actor, profile } = input;
  const guard = async () => {
    await input.settle?.();
    input.assertCurrent();
  };
  const publish = async (avatar: string | null, avatarSource: string | null) => {
    await guard();
    if (actor.name === profile.displayName && (actor.avatar ?? null) === avatar && (actor.avatarSource ?? null) === avatarSource) return;
    const data = { name: profile.displayName, avatar, avatarSource };
    await withCompanionRequestGuard(input.assertCurrent, () => input.api(`/actors/${actor.id}/profile`, 'POST', data));
    Object.assign(actor, data);
  };
  const current = actor.avatar ?? null;
  const portable = (value: string | null) => !value || isWebAvatar(value) || isSingleBotAvatarGrapheme(value)
    || CLOUD_AVATAR_PRESET.test(value) || (input.supportsLiveBlackCat && value === LIVE_BLACK_CAT_AVATAR);
  const fallback = () => portable(current) ? publish(current, actor.avatarSource ?? null) : publish(null, null);
  const saved = profile.avatar;
  if (input.keepCloudAvatar) return fallback();
  if (portable(saved)) return publish(saved || null, null);
  const portrait = saved === LIVE_BLACK_CAT_AVATAR ? input.readLivePortrait : undefined;
  if (!saved || (!portrait && !saved.startsWith('cindy-media://'))) return fallback();
  const source = createHash('sha256').update(saved).digest('hex');
  if (actor.avatarSource === source && isWebAvatar(current)) return fallback();

  async function fail(stage: AvatarStage, error?: unknown) {
    await guard();
    const code = stage === 'read' || stage === 'validate' ? 'INVALID_AVATAR' : 'AVATAR_UPLOAD_FAILED';
    const reason = (error as NodeJS.ErrnoException | undefined)?.code;
    const cancelled = (error instanceof Error && error.name === 'AbortError') || reason === 'ABORT_ERR' || reason === 'ERR_CANCELED';
    if (cancelled || (portrait && stage === 'read' && reason === 'ENOENT')) {
      if (portrait) return fallback();
      throw new CompanionAvatarSyncError(code);
    }
    input.warnAvatar?.(stage, stage === 'read' ? 'AVATAR_READ_FAILED' : code);
    if ((portrait || code === 'AVATAR_UPLOAD_FAILED') && actor.name !== profile.displayName) {
      const { profile: latest } = await readCompanionActorProfile(profile.id);
      if (latest.status === 'active' && latest.displayName === profile.displayName) await fallback();
    }
    if (!portrait) throw new CompanionAvatarSyncError(code);
  }

  await guard();
  let media;
  try {
    if (portrait) {
      const buffer = await portrait();
      if (!buffer) return fallback();
      media = { buffer, mimeType: 'image/png' };
    } else {
      media = await input.readAvatar(saved);
    }
  } catch (error) {
    return fail('read', error);
  }
  if (!media.buffer.length || media.buffer.length > BOT_AVATAR_MAX_BYTES ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(media.mimeType)) return fail('validate');
  await guard();
  let avatar;
  try {
    avatar = await input.uploadAvatar(media);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'AVATAR_UPLOAD_FAILED') throw error;
    const stage = 'stage' in error ? error.stage : undefined;
    return fail(stage === 'presign' || stage === 'put' ? stage : 'upload', error);
  }
  if (!isWebAvatar(avatar)) return fail('upload');
  await publish(avatar, source);
}
