import { changeGroupAvatar, type GroupAvatarDeps } from './groupAvatar.js';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, eq, gt, isNull, or } from 'drizzle-orm';
import type { GroupAttachmentSourceInput, GroupChatToolCallbacks, GroupToolOutcome } from '@cindy/mcps';
import type { MessageSourceGroup } from '@cindy/maker-shared/message-source';
import { isTaskStorage } from '../device-link/sharedTaskFileReferences.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, messages, orcaTeams, orcaWorkers, sessions } from '../localDb/schema.js';
import { GroupToolDenial } from '../maker-ipc/botGroupToolAuthorizationCore.js';
import type { GroupChatAgentService, GroupPluginMarket, TeammateAttachmentLookup, TeammateAttachmentSource } from '../maker-ipc/chatServerAgentTools.js';
import { isNetworkOrDevicePath } from '../maker-ipc/chatServerReplyAttachments.js';
import type { GroupReplyFollowPort } from '../maker-ipc/groupReplyFollows.js';
import { assertTaskActionCurrent, TaskActionAuthorizationError } from '../maker-ipc/taskActionAuthorization.js';

const MAX_PRIVATE_PDF_BYTES = 25 * 1024 * 1024;

export interface GroupLaneGrant {
  sourceGroup?: MessageSourceGroup;
  assertCurrent(): void;
}

export interface GroupChatToolCallbackDeps {
  getService(): GroupChatAgentService | null | undefined;
  withAccountDataAccess<T>(
    sessionId: string | undefined,
    operation: (assertCurrent: () => Promise<void>) => Promise<T>,
  ): Promise<T>;
  authorizeGroupLane?(sessionId: string, botId: string): Promise<GroupLaneGrant>;
  readLiveGroupSource?(sessionId: string): MessageSourceGroup | undefined;
  resolveAttachmentSource?(
    sessionId: string,
    source: GroupAttachmentSourceInput,
  ): Promise<{ ok: true; source: TeammateAttachmentSource } | { ok: false; errorCode: string; message: string }>;
  replyFollows?: GroupReplyFollowPort;
  pluginMarket?: GroupPluginMarket;
  avatar?: GroupAvatarDeps;
}

async function inspectPrivateAttachment(rawPath: string, sessionId: string, workingDir: string | null) {
  if (!path.isAbsolute(rawPath) || rawPath.includes('\0') || isNetworkOrDevicePath(rawPath)) {
    throw new Error('ATTACHMENT_UNAVAILABLE');
  }
  const real = await fs.realpath(rawPath);
  if ((await fs.lstat(rawPath, { bigint: true })).isSymbolicLink() || isNetworkOrDevicePath(real)) throw new Error('UNSAFE_FILE');
  const root = workingDir && path.isAbsolute(workingDir) && !isNetworkOrDevicePath(workingDir)
    ? await fs.realpath(workingDir).catch(() => null)
    : null;
  if (!root || !real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) {
    if (!await isTaskStorage(real, sessionId)) throw new Error('OUTSIDE_WORKSPACE');
  }
  const expected = await fs.stat(real, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n || !expected.ino) throw new Error('UNSAFE_FILE');
  return { real, expected };
}

async function readPrivateAttachmentFile(rawPath: string, maxBytes: number, sessionId: string, workingDir: string | null): Promise<Buffer> {
  const { real, expected } = await inspectPrivateAttachment(rawPath, sessionId, workingDir);
  if (expected.size > BigInt(maxBytes)) throw new Error('FILE_TOO_LARGE');
  const handle = await fs.open(rawPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (
      before.dev !== expected.dev ||
      before.ino !== expected.ino ||
      before.size !== expected.size ||
      before.nlink !== 1n ||
      (await fs.realpath(rawPath)) !== real
    ) {
      throw new Error('FILE_CHANGED');
    }
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('FILE_CHANGED');
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (
      after.nlink !== 1n ||
      before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs
    ) {
      throw new Error('FILE_CHANGED');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function resolveDefaultAttachmentSource(
  sessionId: string,
  source: GroupAttachmentSourceInput,
): Promise<{ ok: true; source: TeammateAttachmentSource } | { ok: false; errorCode: string; message: string }> {
  const db = tryGetDbClient();
  if (!db) {
    return {
      ok: false,
      errorCode: 'CAPABILITY_NOT_AVAILABLE',
      message: '本地会话数据暂不可用，无法读取附件来源。',
    };
  }
  const [session] = await db.drizzle
    .select({
      workingDir: sessions.workingDir,
      remoteHostId: sessions.remoteHostId,
      agentDeviceId: sessions.agentDeviceId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session) {
    return {
      ok: false,
      errorCode: 'ATTACHMENT_UNAVAILABLE',
      message: '无法找到当前会话，无法签发群附件凭证。',
    };
  }
  if (session.remoteHostId || session.agentDeviceId) {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message: '暂不支持从远程会话签发群 PDF 附件。',
    };
  }
  if (source.kind === 'workspace') {
    const workingDir = session.workingDir?.trim();
    if (!workingDir || !path.isAbsolute(workingDir)) {
      return {
        ok: false,
        errorCode: 'OUTSIDE_WORKSPACE',
        message: '当前会话没有可用的本地工作目录，无法读取工作目录内文件。',
      };
    }
    return { ok: true, source: { kind: 'workspace', workingDir, path: source.path } };
  }
  const readMessage = async () => {
    if (tryGetDbClient() !== db) return undefined;
    const [current] = await db.drizzle
      .select({ content: messages.content })
      .from(messages)
      .innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .where(and(
        eq(messages.id, source.messageId),
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'user'),
        isNull(messages.rewindAt),
        or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
        isNull(sessions.remoteHostId),
        isNull(sessions.agentDeviceId),
        session.workingDir === null ? isNull(sessions.workingDir) : eq(sessions.workingDir, session.workingDir),
      ))
      .limit(1);
    return current;
  };
  const row = await readMessage();
  if (!row) {
    return {
      ok: false,
      errorCode: 'ATTACHMENT_UNAVAILABLE',
      message: '当前私聊中找不到指定的附件消息。',
    };
  }
  let parsed: unknown = row.content;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errorCode: 'ATTACHMENT_UNAVAILABLE',
      message: '指定的私聊消息不包含可用的 PDF 附件。',
    };
  }
  const record = parsed as { images?: unknown; files?: unknown };
  const images = Array.isArray(record.images) ? record.images : [];
  const files = Array.isArray(record.files) ? record.files : [];
  const fileIndex = source.attachmentIndex - images.length;
  const item = fileIndex >= 0 && fileIndex < files.length ? files[fileIndex] : undefined;
  if (!item || typeof item !== 'object') {
    return {
      ok: false,
      errorCode: 'ATTACHMENT_UNAVAILABLE',
      message: '指定序号对应的私聊附件不存在或不是文件附件。',
    };
  }
  const file = item as { name?: unknown; originalName?: unknown; path?: unknown };
  const rawPath = typeof file.path === 'string' && file.path.trim() ? file.path.trim() : null;
  if (!rawPath || !path.isAbsolute(rawPath) || rawPath.includes('\0') || isNetworkOrDevicePath(rawPath)) {
    return {
      ok: false,
      errorCode: 'ATTACHMENT_UNAVAILABLE',
      message: '指定的私聊附件缺少可读的本机受控路径。',
    };
  }
  try {
    const { expected } = await inspectPrivateAttachment(rawPath, sessionId, session.workingDir);
    if (expected.size > BigInt(MAX_PRIVATE_PDF_BYTES)) {
      return { ok: false, errorCode: 'FILE_TOO_LARGE', message: '单个 PDF 附件不能超过 25 MiB。' };
    }
  } catch {
    return { ok: false, errorCode: 'ATTACHMENT_UNAVAILABLE', message: '无法读取指定的私聊附件文件。' };
  }
  const rawName =
    typeof file.originalName === 'string' && file.originalName.trim()
      ? file.originalName.trim()
      : typeof file.name === 'string' && file.name.trim()
        ? file.name.trim()
        : path.basename(rawPath);
  const name = path.basename(rawName);
  return {
    ok: true,
    source: {
      kind: 'private',
      name,
      read: async maxBytes => {
        if ((await readMessage())?.content !== row.content) throw new Error('ATTACHMENT_UNAVAILABLE');
        return readPrivateAttachmentFile(rawPath, Math.min(maxBytes, MAX_PRIVATE_PDF_BYTES), sessionId, session.workingDir);
      },
    },
  };
}

function mapAccessError(error: unknown): GroupToolOutcome {
  if (error instanceof GroupToolDenial) {
    return {
      ok: false,
      errorCode: error.code,
      message: error.message,
    };
  }
  if (error instanceof TaskActionAuthorizationError) {
    return {
      ok: false,
      errorCode: error.code,
      message: error.reason ?? error.message,
    };
  }
  if (error instanceof Error) {
    if (error.message === 'Account changed' || error.message === 'OWNER_SCOPE_CHANGED') {
      return { ok: false, errorCode: 'OWNER_SCOPE_CHANGED', message: '当前登录账号已切换，请重试。' };
    }
    if (error.message === 'Account data is unavailable for this task') {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前任务上下文无权访问账号群聊数据。' };
    }
    if (error.message === 'Account data caller unavailable') {
      return { ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE', message: '无法识别调用方任务身份。' };
    }
  }
  return {
    ok: false,
    errorCode: 'PERMISSION_DENIED',
    message: error instanceof Error ? error.message : '群聊访问校验未通过。',
  };
}

function startReplyFollow(
  follows: GroupReplyFollowPort,
  sessionId: string,
  sent: Extract<GroupToolOutcome, { ok: true }>,
): Record<string, unknown> {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const groupId = text(sent.group_id);
  const questionMessageId = text(sent.message_id);
  const askerActorId = text(sent.author_actor_id);
  if (!groupId || !questionMessageId || !askerActorId) {
    return { status: 'unavailable', message: '消息已发出，但回执缺少跟进所需的信息；不要重发，可稍后用 read_group_messages 查看回复。' };
  }
  try {
    const started = follows.start({
      sessionId,
      groupId,
      groupName: text(sent.group_name) ?? groupId,
      questionMessageId,
      askerActorId,
      seq: typeof sent.seq === 'string' && /^\d+$/.test(sent.seq) ? sent.seq : '0',
    });
    return { status: 'following', until: started.until, max_deliveries: started.maxDeliveries };
  } catch (error) {
    return {
      status: 'unavailable',
      message: '消息已发出，但未能开始跟进回复；不要重发，可稍后用 read_group_messages 查看回复。',
      ...(error instanceof Error ? { reason: error.message } : {}),
    };
  }
}

export function createGroupChatToolCallbacks(deps: GroupChatToolCallbackDeps): GroupChatToolCallbacks {
  async function resolveCallerAccess(
    callerSessionId: string | undefined,
    service: GroupChatAgentService,
    includeCallerBotId: boolean,
  ): Promise<{ defaultGroupId?: string; callerBotId?: string; assertGrantsCurrent(): void }> {
    if (!callerSessionId) {
      return { assertGrantsCurrent: () => undefined };
    }
    const db = tryGetDbClient();
    const guards: Array<() => void> = [];
    let defaultGroupId: string | undefined;

    const checkSessionLink = async (sessionId: string): Promise<string | undefined> => {
      if (!db) return undefined;
      const [link] = await db.drizzle
        .select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
        .from(botSessionLinks)
        .where(eq(botSessionLinks.sessionId, sessionId))
        .limit(1);
      if (link?.role === 'group') {
        if (!deps.authorizeGroupLane) {
          throw new GroupToolDenial('Group lane authorization is unavailable.');
        }
        const grant = await deps.authorizeGroupLane(sessionId, link.botId);
        grant.assertCurrent();
        guards.push(() => grant.assertCurrent());
        return grant.sourceGroup?.groupId;
      }
      return undefined;
    };

    const resolveCallerBotId = async (sessionId: string | undefined): Promise<string | undefined> => {
      if (!includeCallerBotId || !sessionId || !db) return undefined;
      const [row] = await db.drizzle
        .select({ botId: botSessionLinks.botId, status: botProfiles.status })
        .from(botSessionLinks)
        .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(and(eq(botSessionLinks.sessionId, sessionId), isNull(botSessionLinks.archivedAt)))
        .limit(1);
      return row && row.status === 'active' ? row.botId : undefined;
    };

    const directLaneGroup = await checkSessionLink(callerSessionId);
    const callerBotId = await resolveCallerBotId(callerSessionId);
    defaultGroupId =
      directLaneGroup ??
      deps.readLiveGroupSource?.(callerSessionId)?.groupId ??
      service.defaultGroupForSession(callerSessionId);

    if (db) {
      const [workerLead] = await db.drizzle
        .select({ leadSessionId: orcaTeams.leadSessionId })
        .from(orcaWorkers)
        .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
        .where(and(eq(orcaWorkers.sessionId, callerSessionId), eq(orcaTeams.status, 'active')))
        .limit(1);
      if (workerLead?.leadSessionId) {
        const leadLaneGroup = await checkSessionLink(workerLead.leadSessionId);
        if (!defaultGroupId) {
          defaultGroupId =
            leadLaneGroup ??
            deps.readLiveGroupSource?.(workerLead.leadSessionId)?.groupId ??
            service.defaultGroupForSession(workerLead.leadSessionId);
        }
      }
    }

    return {
      ...(defaultGroupId ? { defaultGroupId } : {}),
      ...(callerBotId ? { callerBotId } : {}),
      assertGrantsCurrent() {
        for (const check of guards) check();
      },
    };
  }

  async function execute(
    callerSessionId: string | undefined,
    isWrite: boolean,
    run: (
      service: GroupChatAgentService,
      defaultGroupId: string | undefined,
      beforeWrite: () => Promise<void>,
      callerBotId: string | undefined,
    ) => Promise<GroupToolOutcome>,
    includeCallerBotId = false,
  ): Promise<GroupToolOutcome> {
    try {
      return await deps.withAccountDataAccess(callerSessionId, async assertAccountCurrent => {
        if (isWrite) await assertTaskActionCurrent();
        const service = deps.getService();
        if (!service) {
          return {
            ok: false,
            errorCode: 'CHAT_UNAVAILABLE',
            message: '云端群聊服务尚未就绪或当前账号未登录。',
          };
        }
        const caller = await resolveCallerAccess(callerSessionId, service, includeCallerBotId);
        const beforeWrite = async () => {
          await assertTaskActionCurrent();
          caller.assertGrantsCurrent();
          await assertAccountCurrent();
        };
        caller.assertGrantsCurrent();
        await assertAccountCurrent();
        const outcome = await run(service, caller.defaultGroupId, beforeWrite, caller.callerBotId);
        if (!isWrite) {
          caller.assertGrantsCurrent();
          await assertAccountCurrent();
        }
        return outcome;
      });
    } catch (error) {
      return mapAccessError(error);
    }
  }

  return {
    async setAvatar({ callerSessionId, image }) {
      if (!callerSessionId) return { ok: false, errorCode: 'GROUP_REQUIRED', message: '请在当前云端群聊中更换群头像。' };
      try {
        return await deps.withAccountDataAccess(callerSessionId, check =>
          changeGroupAvatar(deps.avatar, deps.getService()?.groupAvatar, callerSessionId, image, check));
      } catch (error) {
        if (error instanceof TaskActionAuthorizationError) return mapAccessError(error);
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '请确认当前登录账号，并在云端群内使用群助手或自己的伙伴。' };
      }
    },

    listGroups: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, service => service.listGroups(rest)),

    getGroup: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.getGroup({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    searchMessages: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.searchMessages({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    readMessages: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.readMessages({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    listThreads: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.listThreads({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    prepareAttachment: ({ callerSessionId, groupId, targetMessageId, source }) =>
      execute(callerSessionId, false, async (service, defaultGroupId, beforeWrite, callerBotId) => {
        if (!callerSessionId) {
          return {
            ok: false,
            errorCode: 'CAPABILITY_NOT_AVAILABLE',
            message: '无法识别调用方任务身份，无法签发群附件凭证。',
          };
        }
        if (!callerBotId) {
          return {
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
            message: '当前会话不属于已启用的伙伴，无法签发群 PDF 附件凭证。',
          };
        }
        const resolvedSource = deps.resolveAttachmentSource
          ? await deps.resolveAttachmentSource(callerSessionId, source)
          : await resolveDefaultAttachmentSource(callerSessionId, source);
        if (!resolvedSource.ok) return resolvedSource;
        const lookup: TeammateAttachmentLookup = async (lookupSessionId, lookupGroupId, lookupTargetMessageId) => {
          if (lookupSessionId !== callerSessionId) return null;
          try {
            return await deps.withAccountDataAccess(lookupSessionId, async assertAccountCurrent => {
              const liveService = deps.getService();
              if (!liveService?.resolveAttachmentDestination) return null;
              const liveCaller = await resolveCallerAccess(lookupSessionId, liveService, true);
              liveCaller.assertGrantsCurrent();
              await assertAccountCurrent();
              if (!liveCaller.callerBotId) return null;
              const destination = await liveService.resolveAttachmentDestination({
                sessionId: lookupSessionId,
                asBotId: liveCaller.callerBotId,
                groupId: lookupGroupId,
                ...(liveCaller.defaultGroupId ? { defaultGroupId: liveCaller.defaultGroupId } : {}),
                ...(lookupTargetMessageId ? { targetMessageId: lookupTargetMessageId } : {}),
              });
              liveCaller.assertGrantsCurrent();
              await assertAccountCurrent();
              return destination;
            });
          } catch {
            return null;
          }
        };
        if (!service.prepareAttachment) {
          return {
            ok: false,
            errorCode: 'CAPABILITY_NOT_AVAILABLE',
            message: '当前群聊服务暂不支持签发 PDF 附件凭证。',
          };
        }
        return service.prepareAttachment({
          callerSessionId,
          asBotId: callerBotId,
          ...(groupId !== undefined ? { groupId } : {}),
          ...(defaultGroupId ? { defaultGroupId } : {}),
          ...(targetMessageId !== undefined ? { targetMessageId } : {}),
          source: resolvedSource.source,
          lookup,
          beforeWrite,
        });
      }, true),

    sendMessage: ({ callerSessionId, asTeammate, followReplies, ...rest }) =>
      execute(callerSessionId, true, async (service, defaultGroupId, beforeWrite, callerBotId) => {
        if (rest.attachments && rest.attachmentRefs) {
          return { ok: false, errorCode: 'INVALID_PARAMS', message: 'attachments 与 attachment_refs 不能同时使用。' };
        }
        if (rest.attachmentRefs?.length && !asTeammate) {
          return {
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_REQUIRED',
            message: '发送 PDF 附件仅支持以当前伙伴身份发送，请传 as_teammate=true。',
          };
        }
        if (asTeammate && !callerBotId) {
          return {
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
            message: '当前会话不属于已启用的伙伴，无法使用 as_teammate=true 以伙伴身份发消息。',
          };
        }
        const follows = followReplies ? deps.replyFollows : undefined;
        if (followReplies) {
          const refusal = !callerSessionId ? '无法识别调用方任务身份。'
            : !follows ? '当前环境不支持跟进群回复。'
            : await follows.refusal(callerSessionId);
          if (refusal) {
            return { ok: false, errorCode: 'FOLLOW_REPLIES_UNAVAILABLE', message: `${refusal} 消息未发送；可去掉 follow_replies 后再发。` };
          }
        }
        const sent = await service.sendMessage({
          ...rest,
          ...(callerSessionId ? { callerSessionId } : {}),
          ...(rest.pluginId ? { pluginMarket: deps.pluginMarket } : {}),
          ...(defaultGroupId ? { defaultGroupId } : {}),
          ...(asTeammate && callerBotId ? { asBotId: callerBotId } : {}),
          beforeWrite,
        });
        if (!sent.ok || !follows || !callerSessionId) return sent;
        return { ...sent, follow_replies: startReplyFollow(follows, callerSessionId, sent) };
      }, asTeammate === true),

    replyThread: ({ callerSessionId, asTeammate, ...rest }) =>
      execute(callerSessionId, true, (service, defaultGroupId, beforeWrite, callerBotId) => {
        if (rest.attachments && rest.attachmentRefs) {
          return Promise.resolve({ ok: false, errorCode: 'INVALID_PARAMS', message: 'attachments 与 attachment_refs 不能同时使用。' });
        }
        if (rest.attachmentRefs?.length && !asTeammate) {
          return Promise.resolve({
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_REQUIRED',
            message: '发送 PDF 附件仅支持以当前伙伴身份回复话题，请传 as_teammate=true。',
          });
        }
        if (rest.attachmentRefs?.length && rest.alsoShareToMain === true) {
          return Promise.resolve({
            ok: false,
            errorCode: 'INVALID_PARAMS',
            message: '带 PDF 附件的话题回复不支持同步转发到主群（also_share_to_main=true）。',
          });
        }
        if (asTeammate && !callerBotId) {
          return Promise.resolve({
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
            message: '当前会话不属于已启用的伙伴，无法使用 as_teammate=true 以伙伴身份回复话题。',
          });
        }
        return service.replyThread({
          ...rest,
          ...(callerSessionId ? { callerSessionId } : {}),
          ...(rest.pluginId ? { pluginMarket: deps.pluginMarket } : {}),
          ...(defaultGroupId ? { defaultGroupId } : {}),
          ...(asTeammate && callerBotId ? { asBotId: callerBotId } : {}),
          beforeWrite,
        });
      }, asTeammate === true),

    setReaction: ({ callerSessionId, asTeammate, ...rest }) =>
      execute(callerSessionId, true, (service, defaultGroupId, beforeWrite, callerBotId) => {
        if (asTeammate && !callerBotId) {
          return Promise.resolve({
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
            message: '当前会话不属于已启用的伙伴，无法使用 as_teammate=true 以伙伴身份操作表情。',
          });
        }
        return service.setReaction({
          ...rest,
          ...(defaultGroupId ? { defaultGroupId } : {}),
          ...(asTeammate && callerBotId ? { asBotId: callerBotId } : {}),
          beforeWrite,
        });
      }, asTeammate === true),
  };
}
