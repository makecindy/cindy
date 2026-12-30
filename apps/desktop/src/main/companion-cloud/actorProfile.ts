import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { BOT_AVATAR_MAX_BYTES, isCindyBotAvatarValue, isSingleBotAvatarGrapheme } from '../../shared/botAvatarValue.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions } from '../localDb/schema.js';
import { CompanionAvatarSyncError, type CompanionApi, type CompanionLog } from './types.js';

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

interface Publication {
  warnAvatar?: ReturnType<typeof createAvatarWarning>;
  actor: { id: string; name: string; avatar?: string | null; avatarSource?: string | null };
  profile: { displayName: string; avatar: string | null };
  keepCloudAvatar: boolean;
  assertCurrent(): void;
  settle?: () => Promise<void>;
  api: CompanionApi;
  readAvatar(url: string): Promise<{ buffer: Buffer; mimeType: string } | null>;
  uploadAvatar(image: { buffer: Buffer; mimeType: string }): Promise<string>;
}

function portableAvatar(value: string | null) {
  return !value || isWebAvatar(value) || isSingleBotAvatarGrapheme(value);
}

async function resolveActorAvatar(input: Publication, guard: () => Promise<void>): Promise<{
  avatar: string | null;
  avatarSource: string | null;
  failure?: CompanionAvatarSyncError | undefined;
  warning?: { stage: AvatarStage; code: AvatarCode } | undefined;
}> {
  const { actor, profile } = input;
  const current = actor.avatar ?? null;
  const fallback = portableAvatar(current)
    ? { avatar: current, avatarSource: actor.avatarSource ?? null }
    : { avatar: null, avatarSource: null };
  if (input.keepCloudAvatar) return fallback;
  const saved = profile.avatar;
  if (!saved || portableAvatar(saved)) return { avatar: saved || null, avatarSource: null };
  const managed = saved.startsWith('cindy-media://');
  if (!managed && !isCindyBotAvatarValue(saved)) return fallback;
  const avatarSource = createHash('sha256').update(saved).digest('hex');
  if (actor.avatarSource === avatarSource && isWebAvatar(current)) return fallback;
  function failed(stage: AvatarStage, error?: unknown) {
    const code = stage === 'read' || stage === 'validate' ? 'INVALID_AVATAR' : 'AVATAR_UPLOAD_FAILED';
    const reason = (error as NodeJS.ErrnoException | undefined)?.code;
    const cancelled = (error instanceof Error && error.name === 'AbortError') || reason === 'ABORT_ERR' || reason === 'ERR_CANCELED';
    const optionalMissing = stage === 'read' && !managed && reason === 'ENOENT';
    const diagnostic: AvatarCode = stage === 'read' ? 'AVATAR_READ_FAILED' : code;
    return {
      ...fallback,
      failure: managed ? new CompanionAvatarSyncError(code) : undefined,
      warning: cancelled || optionalMissing ? undefined : { stage, code: diagnostic },
    };
  }
  await guard();
  let media;
  try {
    media = await input.readAvatar(saved);
  } catch (error) {
    return failed('read', error);
  }
  if (!media) return managed ? failed('read') : fallback;
  if (!media.buffer.length || media.buffer.length > BOT_AVATAR_MAX_BYTES ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(media.mimeType)) return failed('validate');
  await guard();
  let avatar;
  try {
    avatar = await input.uploadAvatar(media);
  } catch (error) {
    const stage = error instanceof Error && 'stage' in error ? error.stage : undefined;
    return failed(stage === 'presign' || stage === 'put' ? stage : 'upload', error);
  }
  return isWebAvatar(avatar) ? { avatar, avatarSource } : failed('upload');
}

export async function publishCompanionActorProfile(input: Publication) {
  const { actor, profile } = input;
  const guard = async () => {
    await input.settle?.();
    input.assertCurrent();
  };
  const { avatar, avatarSource: source, failure, warning } = await resolveActorAvatar(input, guard);
  await guard();
  if (warning) input.warnAvatar?.(warning.stage, warning.code);
  if (actor.name === profile.displayName && (actor.avatar ?? null) === avatar && (actor.avatarSource ?? null) === source) return failure;
  await input.api(`/actors/${actor.id}/profile`, 'POST', { name: profile.displayName, avatar, avatarSource: source });
  Object.assign(actor, { name: profile.displayName, avatar, avatarSource: source });
  return failure;
}
