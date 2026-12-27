import { createHash, randomUUID } from 'node:crypto';
import type { InteractionRequest, Session } from '@cindy/maker-core';
import { chatGroupManagementActor } from '@cindy/maker-shared/botGroupPresentation';
import type { GroupToolOutcome } from '@cindy/mcps';
import type { createBlobStore } from '../cindy-media/blobStore.js';
import { createLogger } from '../logger.js';
import type { createGroupToolAuthorityRegistry } from '../maker-ipc/botGroupToolAuthorizationCore.js';
import type { GroupAvatarPorts } from '../maker-ipc/chatServerAgentTools.js';
import { chatGroupCapabilities, chatId, isGroupRoom, readChatMe, readChatSnapshot, setGroupAvatar } from '../maker-ipc/chatServerGroupCore.js';
import { resolveGhostFsSessionSnapshot } from '../maker-ipc/ghostFsSessionSnapshot.js';
import { requestHostInteraction } from '../maker-ipc/interactionRouter.js';
import { assertTaskActionCurrent, captureTaskActionSyncGuard } from '../maker-ipc/taskActionAuthorization.js';
import { AVATAR_UPLOAD_MAX_EDGE_PX, validateAvatarUpload } from '../profileEdit.js';
import { getSharp } from '../utils/lazySharp.js';

export interface GroupAvatarDeps {
  authorize(sessionId: string): ReturnType<ReturnType<typeof createGroupToolAuthorityRegistry>['authorizeGroupTool']>;
  getSession(id: string): Session | undefined;
  t(key: string): string;
  media: Pick<ReturnType<typeof createBlobStore>, 'parseBlobUrl' | 'readFile'>;
  canRead(sessionId: string, hash: string): Promise<boolean>;
}

const unavailable = { ok: false, errorCode: 'GROUP_REQUIRED',
  message: '只能在当前云端群聊中更换群头像，旧本地群不支持。请使用群助手或自己的伙伴。' } as const;
const foreign = { ok: false, errorCode: 'GROUP_AUTHORIZATION_REQUIRED',
  message: '不能借用其他成员的账号权限，请在群内使用群助手或自己的伙伴更换群头像。' } as const;
const invalidImage = { ok: false, errorCode: 'INVALID_IMAGE',
  message: '无法读取这张图片，请选择当前对话中已生成或附加的图片。' } as const;

type AvatarStage = 'authorize' | 'inspect' | 'image-access' | 'prepare-image' | 'preview' | 'revalidate' | 'upload' | 'patch' | 'notify';
const log = createLogger('mcp/group-avatar');
const lastWarning = new Map<AvatarStage, number>();

function warnAvatarFailure(stage: AvatarStage, error: unknown, signal?: AbortSignal) {
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return;
  const now = Date.now();
  const last = lastWarning.get(stage);
  if (last !== undefined && now - last < 60_000) return;
  lastWarning.set(stage, now);
  log.warn({ stage, code: 'GROUP_AVATAR_FAILED' });
}

async function prepareImage(buffer: Buffer) {
  const edge = AVATAR_UPLOAD_MAX_EDGE_PX;
  const sharp = getSharp();
  const { data, info } = await sharp(buffer, { limitInputPixels: 64 * 1024 * 1024, failOn: 'warning' })
    .rotate().resize(edge, edge, { fit: 'cover' }).flatten({ background: 'white' })
    .jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
  const image = { type: 'set', mimeType: 'image/jpeg', data } as const;
  validateAvatarUpload(image, () => info);
  return image;
}

export async function changeGroupAvatar(
  deps: GroupAvatarDeps | undefined, ports: GroupAvatarPorts | undefined,
  sessionId: string, url: string, assertAccount: () => Promise<void>,
): Promise<GroupToolOutcome> {
  if (!deps || !ports) return unavailable;
  const session = deps.getSession(sessionId);
  const permission = resolveGhostFsSessionSnapshot(deps.getSession, sessionId, session?.instanceId);
  if (!session || !permission || permission.planModeEnabled || permission.permissionMode === 'plan') return unavailable;
  const turn = session.getTurnGeneration();
  await assertTaskActionCurrent();
  const grant = await deps.authorize(sessionId).catch(error => {
    warnAvatarFailure('authorize', error);
    return null;
  });
  const room = grant?.sourceGroup?.groupId;
  if (!grant || !room || !chatId.safeParse(room).success) return unavailable;
  if (grant.mode !== 'owner' || !grant.requesterId) return foreign;
  const self = grant.requesterId;
  const assertTask = captureTaskActionSyncGuard();
  const controller = new AbortController();
  const check = () => {
    controller.signal.throwIfAborted();
    grant.assertCurrent();
    assertTask?.();
    if (session.getTurnGeneration() !== turn || !session.isTurnRunning() || !permission.isCurrent?.()) throw new Error('SESSION_CHANGED');
  };
  const current = async () => {
    check();
    await assertTaskActionCurrent();
    await assertAccount();
    check();
  };
  const inspect = async () => {
    await current();
    const me = await readChatMe(ports.api);
    check();
    if (me.actor?.id !== self) return foreign;
    if (!chatGroupCapabilities(me).supportsGroupAvatar) return { ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE',
      message: '当前群聊服务不支持更换群头像，请升级服务后重试。' } as const;
    const snapshot = await readChatSnapshot(ports.api, room);
    check();
    const group = snapshot.room;
    if (group.id !== room || !isGroupRoom(group) || !Number.isSafeInteger(group.revision)) return unavailable;
    if (group.archived || group.dissolved_at || (group.state && group.state !== 'joined')) {
      return { ok: false, errorCode: 'GROUP_INACTIVE', message: '无权修改已归档、已解散或已退出的群，请选择活跃群聊。' } as const;
    }
    const requester = snapshot.members.find(member => member.id === self && member.kind === 'human');
    if (!requester || requester.ownerActorId !== self) return foreign;
    if (chatGroupManagementActor([requester], self) !== self) return { ok: false, errorCode: 'ROLE_REQUIRED',
      message: '只有群主或管理员能更换群头像，请联系群主或管理员。' } as const;
    return { ok: true, revision: group.revision, name: group.name } as const;
  };
  const unsubscribe = session.onStatusChange(status => { if (status !== 'active') controller.abort(); });
  const timer = setTimeout(() => controller.abort(), 120_000);
  let stage: AvatarStage = 'inspect';
  try {
    const target = await inspect();
    if (!target.ok) return target;
    stage = 'image-access';
    const blob = deps.media.parseBlobUrl(url);
    if (!blob) return invalidImage;
    const readable = () => grant.deliveredImages?.().includes(url) || deps.canRead(sessionId, blob.hash);
    if (!await readable()) return invalidImage;
    check();
    const image = await deps.media.readFile(url).then(({ buffer, mimeType }) => {
      if (!mimeType.startsWith('image/') || createHash('sha256').update(buffer).digest('hex') !== blob.hash) return null;
      return prepareImage(buffer);
    }).catch(error => {
      warnAvatarFailure('prepare-image', error, controller.signal);
      return null;
    });
    if (!image) return invalidImage;
    stage = 'preview';
    await current();
    const title = deps.t('bots.groupChat.server.settings.changeGroupPicture');
    const request: Extract<InteractionRequest, { kind: 'permission' }> = {
      kind: 'permission', requestId: randomUUID(), toolName: 'cindy.group.avatar', title,
      description: title + ' · ' + target.name,
      input: { groupId: room, preview: 'data:image/jpeg;base64,' + image.data.toString('base64') },
      metadata: { hostOwnedConfirmation: 'group_avatar' },
    };
    const answer = await session.runHostInteraction(request, () => requestHostInteraction(session, request, controller.signal));
    if (controller.signal.aborted || answer.kind !== 'permission' || answer.behavior !== 'allow'
      || answer.updatedInput?.groupAvatarPreview !== request.requestId) {
      return { ok: false, errorCode: 'USER_CANCELLED', message: '未收到本次预览确认，群头像未更换。' };
    }
    const revalidate = async () => {
      stage = 'revalidate';
      await current();
      await grant.refresh();
      const fresh = await inspect();
      if (!fresh.ok || fresh.revision !== target.revision || fresh.name !== target.name
        || !await readable()) throw new Error('GROUP_CHANGED');
      await current();
    };
    await revalidate();
    stage = 'upload';
    const avatar = await ports.upload(image, check, controller.signal);
    await revalidate();
    stage = 'patch';
    await setGroupAvatar((route, method = 'GET', body, actor) => ports.patch(route, method, body, actor, { check, prepare: current }),
      room, target.revision, avatar, self);
    stage = 'notify';
    ports.changed(room);
    return { ok: true, group_id: room };
  } catch (error) {
    warnAvatarFailure(stage, error, controller.signal);
    return { ok: false, errorCode: 'GROUP_AVATAR_FAILED', message: '无法确认更换结果，请检查群头像、登录状态和群权限后再试。' };
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}
