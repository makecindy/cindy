import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperMcpSessionCtx } from '../lizi_xdtHelperMcpServer.js';
import { errorPayload, okPayload, type ToolPayloadResult } from './_payload.js';

export type GroupToolOutcome<T extends Record<string, unknown> = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; errorCode: string; message: string; data?: Record<string, unknown> };

export type GroupAttachmentSourceInput =
  | { kind: 'workspace'; path: string }
  | { kind: 'private'; messageId: string; attachmentIndex: number };

export interface GroupChatToolCallbacks {
  setAvatar?(input: { callerSessionId?: string; image: string }): Promise<GroupToolOutcome>;
  prepareAttachment?(input: {
    callerSessionId?: string;
    groupId?: string;
    targetMessageId?: string;
    source: GroupAttachmentSourceInput;
  }): Promise<GroupToolOutcome>;
  listGroups(input: {
    callerSessionId?: string;
    query?: string;
    includeArchived?: boolean;
  }): Promise<GroupToolOutcome>;
  getGroup(input: {
    callerSessionId?: string;
    groupId?: string;
  }): Promise<GroupToolOutcome>;
  searchMessages(input: {
    callerSessionId?: string;
    groupId?: string;
    query?: string;
    author?: string;
    mentionsMe?: boolean;
    mentionsActorId?: string;
    threadRootId?: string;
    scope?: 'all' | 'main' | 'threads';
    hasMedia?: boolean;
    includeArchived?: boolean;
    from?: string;
    to?: string;
    contextRadius?: number;
    cursor?: string;
    limit?: number;
  }): Promise<GroupToolOutcome>;
  readMessages(input: {
    callerSessionId?: string;
    groupId?: string;
    threadRootId?: string;
    aroundMessageId?: string;
    aroundSeq?: string;
    beforeSeq?: string;
    afterSeq?: string;
    messageIds?: string[];
    includeThreads?: boolean;
    limit?: number;
  }): Promise<GroupToolOutcome>;
  listThreads(input: {
    callerSessionId?: string;
    groupId?: string;
    beforeSeq?: string;
    limit?: number;
  }): Promise<GroupToolOutcome>;
  sendMessage(input: {
    callerSessionId?: string;
    groupId?: string;
    text: string;
    attachments?: string[];
    pluginId?: string;
    attachmentRefs?: string[];
    quoteMessageId?: string;
    mentionActorIds?: string[];
    mentionAll?: boolean;
    asTeammate?: boolean;
    idempotencyKey?: string;
    followReplies?: boolean;
  }): Promise<GroupToolOutcome>;
  replyThread(input: {
    callerSessionId?: string;
    groupId?: string;
    targetMessageId: string;
    text: string;
    attachments?: string[];
    pluginId?: string;
    attachmentRefs?: string[];
    mentionActorIds?: string[];
    alsoShareToMain?: boolean;
    asTeammate?: boolean;
    idempotencyKey?: string;
  }): Promise<GroupToolOutcome>;
  setReaction(input: {
    callerSessionId?: string;
    groupId?: string;
    messageId: string;
    emoji: string;
    present: boolean;
    asTeammate?: boolean;
  }): Promise<GroupToolOutcome>;
}

const seqCursor = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .describe('消息序号（纯十进制非负整数字符串，来自消息的 seq 字段）。');

const groupSelector = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe('目标群的 group_id（UUID）或精确群名；在群内任务中省略则默认使用当前群。');

const pluginId = z.string().regex(/^c[a-z0-9]{24}$/).optional().describe(
  '发送插件卡片时填 ghost_market_search 返回的公开或有权访问的企业插件 plugin_id。不能用 ghost_id、本地或个人私有插件。可省略 text 单发卡片，配文对所有群成员可见。',
);

const groupAttachments = z
  .array(z.string().trim().min(1).max(4096))
  .min(1)
  .max(20)
  .optional()
  .describe(
    '要随消息发送的图片或文件附件列表（最多 20 个，单文件不超过 100 MB）。每项支持当前任务工作目录内的本地文件路径（相对或绝对路径，或 file:// / xdt-file://）或当前会话可读的受管媒体地址（cindy-media:// / xdt-image://）。可省略 text 单发图片或文件；仅把本地路径或 cindy-media:// 写在 text 中不会被其他群成员看到。',
  );

const idempotencyKey = z
  .string()
  .regex(/^[a-zA-Z0-9_.:-]{8,160}$/)
  .optional()
  .describe('可选幂等键（8-160 字符）。网络超时重试同一条消息时复用同一值，避免重复发送。');

const attachmentRefs = z
  .array(z.string().trim().min(1).max(128))
  .min(1)
  .max(10)
  .optional()
  .describe('由 prepare_group_attachment 签发的 PDF 附件凭证列表（最多 10 个）。须同时传 as_teammate=true，可省略 text 单发附件，不可与 plugin_id 同传。');

const attachmentSource = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('workspace'),
      path: z.string().trim().min(1).max(1024).describe('当前伙伴工作目录内的 PDF 相对路径或绝对路径。'),
    }),
    z.object({
      kind: z.literal('private'),
      message_id: z.string().trim().min(1).max(128).describe('当前私聊会话中携带受控 PDF 附件的消息 ID。'),
      attachment_index: z.number().int().min(0).max(100).describe('该消息中目标 PDF 附件的 0 基序号。'),
    }),
  ])
  .describe('PDF 来源：当前伙伴工作目录内的文件（kind="workspace"）或当前私聊中已有的受控附件（kind="private"）。');

function toResult(outcome: GroupToolOutcome): ToolPayloadResult {
  if (outcome.ok) {
    const { ok: _ok, ...rest } = outcome;
    return okPayload(rest);
  }
  return errorPayload(outcome.errorCode, outcome.message, outcome.data);
}

export function registerGroupChatTools(
  registry: XdtHelperToolRegistry,
  callbacks: GroupChatToolCallbacks,
  getSessionContext: () => XdtHelperMcpSessionCtx,
): void {
  const caller = () => getSessionContext().sessionId;

  registry.register({
    name: 'list_groups',
    category: 'groups',
    description:
      '列出当前登录用户已加入的群聊（按群名或话题筛选），返回 group_id、群名、话题、简介与本人 actor_id。' +
      '在普通任务、伙伴私聊、Subagent 或 Worker 中操作群聊前，先用本工具按名称定位目标群，无需让用户手动复制 ID。作用域：宿主当前账号连接的云端群聊服务。',
    inputShape: {
      query: z.string().trim().min(1).max(160).optional().describe('按群名称、话题或简介子串筛选（大小写不敏感）。'),
      include_archived: z.boolean().optional().describe('是否包含已归档或已收起隐藏的群，默认 false。'),
    },
    handler: async ({ query, include_archived }) =>
      toResult(await callbacks.listGroups({
        callerSessionId: caller(),
        ...(query !== undefined ? { query } : {}),
        ...(include_archived !== undefined ? { includeArchived: include_archived } : {}),
      })),
  });

  registry.register({
    name: 'get_group',
    category: 'groups',
    description:
      '读取指定群聊的详情与完整成员列表（含每位人类成员、伙伴和群公共助手的 actor_id、角色、显示名与头像链接 avatar_url）。' +
      '群内会话可省略 group_id；需要精确 @ 某位群成员或按成员筛选消息时可由此获取 actor_id。',
    inputShape: {
      group_id: groupSelector,
    },
    handler: async ({ group_id }) =>
      toResult(await callbacks.getGroup({
        callerSessionId: caller(),
        ...(group_id !== undefined ? { groupId: group_id } : {}),
      })),
  });

  registry.register({
    name: 'search_group_messages',
    category: 'groups',
    description:
      '在云端权威群消息库中检索消息（支持单群检索或跨当前账号所有已加入的群全局检索），直接返回命中消息及同主线/同话题前后上下文邻居。' +
      'group_id 不传时跨所有已加入的未归档群检索；在群内想只搜本群可传 group_id="current" 或具体 group_id。' +
      '支持关键词多词匹配（query）、发言人名称或 actor_id（author）、是否 @ 我本人（mentions_me）、指定话题（thread_root_id）、范围（main/threads/all）、时间区间（from/to）及游标翻页（cursor）。',
    inputShape: {
      group_id: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('指定单群（UUID、精确群名，或在群内传 "current"）；省略则跨当前已加入的全部群检索。'),
      query: z.string().trim().min(1).max(256).optional().describe('关键词（多个词以空格分隔表示同时包含）。'),
      author: z.string().trim().min(1).max(160).optional().describe('按发言人过滤：可传成员 actor_id（UUID），指定单群时也可传成员显示名。'),
      mentions_me: z.boolean().optional().describe('为 true 时仅匹配 @ 当前登录人类用户的消息。'),
      mentions_actor_id: z.string().uuid().optional().describe('仅匹配 @ 指定成员 actor_id 的消息。'),
      thread_root_id: z.string().uuid().optional().describe('仅在指定话题（根消息 ID）内检索。'),
      scope: z.enum(['all', 'main', 'threads']).optional().describe('检索范围：all（默认，主群+所有话题）、main（仅主群时间线）、threads（仅话题回复）。'),
      has_media: z.boolean().optional().describe('是否仅匹配含图片/文件附件的消息（true=有附件，false=无附件）。'),
      include_archived: z.boolean().optional().describe('跨群检索时是否包含已归档/隐藏的群，默认 false。'),
      from: z.string().trim().min(1).max(64).optional().describe('起始时间（ISO 8601 带时区，如 2026-12-01T00:00:00Z）。'),
      to: z.string().trim().min(1).max(64).optional().describe('结束时间（ISO 8601 带时区）。'),
      context_radius: z.number().int().min(0).max(5).optional().describe('每条命中附带同时间线前后邻居条数（0-5，默认 2）。'),
      cursor: z.string().min(1).max(120).optional().describe('上一页返回的 next_cursor，用于向更早结果翻页。'),
      limit: z.number().int().min(1).max(50).optional().describe('每页返回条数（1-50，默认 20）。'),
    },
    handler: async (args) =>
      toResult(await callbacks.searchMessages({
        callerSessionId: caller(),
        ...(args.group_id !== undefined ? { groupId: args.group_id } : {}),
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(args.author !== undefined ? { author: args.author } : {}),
        ...(args.mentions_me !== undefined ? { mentionsMe: args.mentions_me } : {}),
        ...(args.mentions_actor_id !== undefined ? { mentionsActorId: args.mentions_actor_id } : {}),
        ...(args.thread_root_id !== undefined ? { threadRootId: args.thread_root_id } : {}),
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.has_media !== undefined ? { hasMedia: args.has_media } : {}),
        ...(args.include_archived !== undefined ? { includeArchived: args.include_archived } : {}),
        ...(args.from !== undefined ? { from: args.from } : {}),
        ...(args.to !== undefined ? { to: args.to } : {}),
        ...(args.context_radius !== undefined ? { contextRadius: args.context_radius } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      })),
  });

  registry.register({
    name: 'read_group_messages',
    category: 'groups',
    description:
      '精确读取一个群聊的消息、上下文或完整话题楼层（返回完整未截断正文、引用内容、附件名、emoji 表情计数及序号 seq）。支持四种用法：' +
      '1) 传 message_ids 批量读取指定消息全文；' +
      '2) 传 around_message_id 或 around_seq 围绕某条消息展开前后上下文；' +
      '3) 传 thread_root_id 读取该话题的根消息与回复楼层；' +
      '4) 不传锚点（或配合 before_seq / after_seq）翻阅主群时间线。',
    inputShape: {
      group_id: groupSelector,
      thread_root_id: z.string().uuid().optional().describe('读取指定话题（若误传了话题内某条子回复 ID，会自动归一到该话题根消息）。'),
      around_message_id: z.string().uuid().optional().describe('围绕该消息 ID 展开同一主线或话题内的前后消息。'),
      around_seq: seqCursor.optional().describe('围绕该序号展开同一时间线内的前后消息。'),
      before_seq: seqCursor.optional().describe('读取早于该序号的消息（向旧消息翻页）。'),
      after_seq: seqCursor.optional().describe('读取晚于该序号的消息（向新消息翻页）。'),
      message_ids: z.array(z.string().uuid()).min(1).max(50).optional().describe('按消息 ID 批量读取（最多 50 条，不能与翻页/around 参数混用）。'),
      include_threads: z.boolean().optional().describe('读取时间线时是否把话题内回复一并混入返回，默认 false（仅主群消息）。'),
      limit: z.number().int().min(1).max(100).optional().describe('返回条数上限（1-100，默认 30）。'),
    },
    handler: async (args) => {
      if (args.message_ids && (args.before_seq || args.after_seq || args.around_seq || args.around_message_id || args.thread_root_id)) {
        return errorPayload('INVALID_ARGS', 'message_ids 批量读取不能与 thread_root_id / around_* / before_seq / after_seq 同时传入。');
      }
      if ((args.around_message_id || args.around_seq) && (args.before_seq || args.after_seq)) {
        return errorPayload('INVALID_ARGS', 'around_message_id / around_seq 不能与 before_seq / after_seq 同时传入。');
      }
      if (args.around_message_id && args.around_seq) {
        return errorPayload('INVALID_ARGS', 'around_message_id 与 around_seq 只需传其中一个。');
      }
      return toResult(await callbacks.readMessages({
        callerSessionId: caller(),
        ...(args.group_id !== undefined ? { groupId: args.group_id } : {}),
        ...(args.thread_root_id !== undefined ? { threadRootId: args.thread_root_id } : {}),
        ...(args.around_message_id !== undefined ? { aroundMessageId: args.around_message_id } : {}),
        ...(args.around_seq !== undefined ? { aroundSeq: args.around_seq } : {}),
        ...(args.before_seq !== undefined ? { beforeSeq: args.before_seq } : {}),
        ...(args.after_seq !== undefined ? { afterSeq: args.after_seq } : {}),
        ...(args.message_ids !== undefined ? { messageIds: args.message_ids } : {}),
        ...(args.include_threads !== undefined ? { includeThreads: args.include_threads } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      }));
    },
  });

  registry.register({
    name: 'list_group_threads',
    category: 'groups',
    description:
      '列出目标群聊中的话题（Thread）列表，按最新回复时间倒序排列，返回每个话题的根消息、回复总数、最新一条回复摘要及翻页游标 next_before_seq。',
    inputShape: {
      group_id: groupSelector,
      before_seq: seqCursor.optional().describe('翻页游标：传入上一页的 next_before_seq 读取更早活跃的话题。'),
      limit: z.number().int().min(1).max(50).optional().describe('返回话题数量（1-50，默认 20）。'),
    },
    handler: async ({ group_id, before_seq, limit }) =>
      toResult(await callbacks.listThreads({
        callerSessionId: caller(),
        ...(group_id !== undefined ? { groupId: group_id } : {}),
        ...(before_seq !== undefined ? { beforeSeq: before_seq } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })),
  });

  registry.register({
    name: 'send_group_message',
    category: 'groups',
    description:
      '在群主时间线发送消息、图片或文件附件，或引用回复某条消息（传 quote_message_id）。默认以登录用户身份发言。用户明确要求以当前伙伴身份发言时，传 as_teammate=true；从伙伴私聊或向其他群发言时指定 group_id。' +
      '发图或发文件时把当前任务工作目录内文件路径或当前会话的 cindy-media:// / xdt-image:// 媒体地址传入 attachments（可省略 text 单发附件）。' +
      '伙伴发送 PDF 首选 attachment_refs：只发内部群，每次强制确认，部分上传失败不发消息，同键重试复用已上传文件，话题回复不贴回主群。不得与 attachments 同用。先对每份 PDF 调用 prepare_group_attachment 获取 attachment_ref，再传 attachment_refs 与 as_teammate=true（可省略 text 单发附件）。' +
      '以伙伴身份主动 @ 其他伙伴时，teammate_execution_status=unconfirmed 表示消息已发出，无法确认对方是否开始处理。不要据此宣称对方已接手或重复发送。' +
      '注意：若你要围绕某条消息新建讨论话题或回复已有话题，请用 reply_group_thread。' +
      '需要群成员回答后才能继续当前任务时，传 follow_replies=true：发出后宿主跟进这条消息，他人在它的话题里回复或引用它回复时，把回复送回当前任务并唤醒继续。' +
      '传了之后直接结束本轮等待，不要轮询群消息、不要建定时检查；回执里的 follow_replies.status=following 表示已开始跟进。',
    inputShape: {
      group_id: groupSelector,
      text: z.string().trim().min(1).max(8000).optional().describe('消息正文（支持 Markdown），在发送附件或插件卡片时可省略。'),
      attachments: groupAttachments,
      plugin_id: pluginId,
      attachment_refs: attachmentRefs,
      quote_message_id: z.string().uuid().optional().describe('要引用回复的目标消息 ID（会自动附带原消息引用卡）。'),
      mention_actor_ids: z.array(z.string().uuid()).max(100).optional().describe('要显式 @ 的群成员 actor_id 列表（可从 get_group 获取）。'),
      mention_all: z.boolean().optional().describe('是否 @所有人（须具备群主/管理员权限或群已开启成员 @所有人；as_teammate=true 时不可用）。'),
      as_teammate: z.boolean().optional().describe('仅伙伴会话可用：true=以当前伙伴自己的群成员身份发送（须已加入目标群且本机为其宿主）；默认 false（以登录人类用户身份发送）。'),
      idempotency_key: idempotencyKey,
      follow_replies: z.boolean().optional().describe('true=发出后跟进回复：他人在这条消息的话题里回复或引用它回复时，宿主把回复送回当前任务并唤醒（最多 3 天、5 次）。仅普通任务可用。'),
    },
    handler: async (args) => {
      if (args.attachments && args.attachment_refs) {
        return errorPayload('INVALID_PARAMS', 'attachments 与 attachment_refs 不能同时使用。');
      }
      if (args.plugin_id && args.attachment_refs?.length) {
        return errorPayload('INVALID_PARAMS', '请分开发送插件卡片和 PDF 附件。');
      }
      return !args.text && !args.plugin_id && !args.attachments?.length && !args.attachment_refs?.length
        ? errorPayload('INVALID_PARAMS', '请提供消息正文、插件编号或附件凭证。')
        : toResult(await callbacks.sendMessage({
            callerSessionId: caller(),
            ...(args.group_id !== undefined ? { groupId: args.group_id } : {}),
            text: args.text ?? '',
            ...(args.plugin_id ? { pluginId: args.plugin_id } : {}),
            ...(args.attachments ? { attachments: args.attachments } : {}),
            ...(args.attachment_refs ? { attachmentRefs: args.attachment_refs } : {}),
            ...(args.quote_message_id !== undefined ? { quoteMessageId: args.quote_message_id } : {}),
            ...(args.mention_actor_ids !== undefined ? { mentionActorIds: args.mention_actor_ids } : {}),
            ...(args.mention_all !== undefined ? { mentionAll: args.mention_all } : {}),
            ...(args.as_teammate !== undefined ? { asTeammate: args.as_teammate } : {}),
            ...(args.idempotency_key !== undefined ? { idempotencyKey: args.idempotency_key } : {}),
            ...(args.follow_replies === true ? { followReplies: true } : {}),
          }));
    },
  });

  registry.register({
    name: 'reply_group_thread',
    category: 'groups',
    description:
      '在群内「生成新话题」或「回复已有话题」，支持同时附带图片或文件附件。默认以当前登录人类用户本人身份发言；用户明确要求以当前伙伴身份回复时，传 as_teammate=true；从伙伴私聊或向其他群回复时指定 group_id。' +
      '发图或发文件时把当前任务工作目录内文件路径或当前会话的 cindy-media:// / xdt-image:// 媒体地址传入 attachments（可省略 text 单发附件）。' +
      '伙伴发送 PDF 首选 attachment_refs：只发内部群，每次强制确认，部分上传失败不发消息，同键重试复用已上传文件，话题回复不贴回主群。不得与 attachments 同用。先对每份 PDF 调用 prepare_group_attachment（传入相同的 target_message_id），再传 attachment_refs 与 as_teammate=true（可省略 text 单发附件，且不可开启 also_share_to_main）。' +
      'target_message_id 传主群普通消息 ID 时，自动围绕该消息开启新话题；传已有话题的根消息 ID 或话题内任意子回复 ID 时，自动归一到该话题根消息并追加回复；' +
      'also_share_to_main=true 时会将本次话题回复同步转发到主群时间线。',
    inputShape: {
      group_id: groupSelector,
      target_message_id: z.string().uuid().describe('要开启话题的主群消息 ID，或要回复的已有话题根消息 / 楼层消息 ID。'),
      text: z.string().trim().min(1).max(8000).optional().describe('话题回复正文（支持 Markdown），在发送附件或插件卡片时可省略。'),
      attachments: groupAttachments,
      plugin_id: pluginId,
      attachment_refs: attachmentRefs,
      mention_actor_ids: z.array(z.string().uuid()).max(100).optional().describe('要显式 @ 的群成员 actor_id 列表。'),
      also_share_to_main: z.boolean().optional().describe('是否同时将该话题回复转发到主群时间线，默认 false；使用 attachment_refs 时不可开启。'),
      as_teammate: z.boolean().optional().describe('仅伙伴会话可用：true=以当前伙伴自己的群成员身份回复（须已加入目标群且本机为其宿主）；默认 false。'),
      idempotency_key: idempotencyKey,
    },
    handler: async (args) => {
      if (args.attachments && args.attachment_refs) {
        return errorPayload('INVALID_PARAMS', 'attachments 与 attachment_refs 不能同时使用。');
      }
      if (args.plugin_id && args.attachment_refs?.length) {
        return errorPayload('INVALID_PARAMS', '请分开发送插件卡片和 PDF 附件。');
      }
      return !args.text && !args.plugin_id && !args.attachments?.length && !args.attachment_refs?.length
        ? errorPayload('INVALID_PARAMS', '请提供话题回复正文、插件编号或附件凭证。')
        : args.attachment_refs?.length && args.also_share_to_main === true
          ? errorPayload('INVALID_PARAMS', '带 PDF 附件的话题回复不支持同步转发到主群（also_share_to_main=true）。')
          : toResult(await callbacks.replyThread({
              callerSessionId: caller(),
              ...(args.group_id !== undefined ? { groupId: args.group_id } : {}),
              targetMessageId: args.target_message_id,
              text: args.text ?? '',
              ...(args.plugin_id ? { pluginId: args.plugin_id } : {}),
              ...(args.attachments ? { attachments: args.attachments } : {}),
              ...(args.attachment_refs ? { attachmentRefs: args.attachment_refs } : {}),
              ...(args.mention_actor_ids !== undefined ? { mentionActorIds: args.mention_actor_ids } : {}),
              ...(args.also_share_to_main !== undefined ? { alsoShareToMain: args.also_share_to_main } : {}),
              ...(args.as_teammate !== undefined ? { asTeammate: args.as_teammate } : {}),
              ...(args.idempotency_key !== undefined ? { idempotencyKey: args.idempotency_key } : {}),
            }));
    },
  });

  const prepareAttachment = callbacks.prepareAttachment;
  if (prepareAttachment) {
    registry.register({
      name: 'prepare_group_attachment',
      category: 'groups',
      description:
        '在以当前伙伴身份向内部群或话题发送 PDF 附件前，由宿主核验文件来源并签发 10 分钟有效的 attachment_ref。' +
        '仅支持当前伙伴工作目录内的 PDF 或当前私聊中已有的受控 PDF 附件，单个不超过 25 MiB，单条消息最多 10 份且合计不超过 100 MiB。' +
        '签发成功后，将返回的 attachment_ref 放进 attachment_refs，并携带返回的 group_id 与 as_teammate=true 调用 send_group_message 或 reply_group_thread。',
      inputShape: {
        group_id: groupSelector,
        target_message_id: z.string().uuid().optional().describe('发往话题时传入目标消息 ID（与 reply_group_thread 的 target_message_id 一致）；发往主群时省略。'),
        source: attachmentSource,
      },
      handler: async (args) =>
        toResult(await prepareAttachment({
          callerSessionId: caller(),
          ...(args.group_id !== undefined ? { groupId: args.group_id } : {}),
          ...(args.target_message_id !== undefined ? { targetMessageId: args.target_message_id } : {}),
          source: args.source.kind === 'workspace'
            ? { kind: 'workspace', path: args.source.path }
            : { kind: 'private', messageId: args.source.message_id, attachmentIndex: args.source.attachment_index },
        })),
    });
  }

  registry.register({
    name: 'set_group_reaction',
    category: 'groups',
    description:
      '对群消息（主群消息或话题回复均可）「点 emoji 表情」或「移除 emoji 表情」。默认以当前登录人类用户本人身份操作；用户明确要求以当前伙伴身份点/撤表情时，传 as_teammate=true；从伙伴私聊或向其他群操作时指定 group_id。' +
      'present=true 表示添加该 emoji（已点过则幂等保持），present=false 表示移除对应操作身份自己点的该 emoji（未点过则幂等保持）。',
    inputShape: {
      group_id: groupSelector,
      message_id: z.string().uuid().describe('目标消息 ID（主群消息或话题内回复 ID）。'),
      emoji: z.string().trim().min(1).max(128).describe('Emoji 字符（如 "👍"、"🎉"、"❤️"、"👀"）或群自定义表情 key。'),
      present: z.boolean().describe('true=点上该表情，false=移除该表情。'),
      as_teammate: z.boolean().optional().describe('仅伙伴会话可用：true=以当前伙伴自己的群成员身份添加或移除该伙伴自己的表情（须已加入目标群且本机为其宿主）；默认 false（以登录人类用户身份操作）。'),
    },
    handler: async (args) =>
      toResult(await callbacks.setReaction({
        callerSessionId: caller(),
        ...(args.group_id !== undefined ? { groupId: args.group_id } : {}),
        messageId: args.message_id,
        emoji: args.emoji,
        present: args.present,
        ...(args.as_teammate !== undefined ? { asTeammate: args.as_teammate } : {}),
      })),
  });

  const setAvatar = callbacks.setAvatar;
  if (setAvatar) registry.register({
    name: 'set_group_avatar',
    category: 'groups',
    description: '仅在当前云端群聊中，群主或管理员可通过群助手或自己的伙伴更换群头像。宿主居中裁剪并展示预览，每次须本人确认。取消后不要重试。',
    inputShape: {
      image: z.string().trim().min(1).max(256).describe('本次会话生成或用户选定图片的 cindy-media://blobs/ 地址，原样传入。'),
    },
    handler: async ({ image }) => toResult(await setAvatar({ callerSessionId: caller(), image })),
  });
}
