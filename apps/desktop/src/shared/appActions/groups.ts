import { z } from 'zod';
import { action } from './define.js';
import {
  BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS,
  BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS,
  BOT_GROUP_MAX_MEMBERS,
  BOT_GROUP_SLOWMODE_MAX_SECONDS,
  BOT_GROUP_TOPIC_TITLE_MAX_CHARS,
} from '../botGroupChat.js';
import {
  GROUP_BOT_IDLE_LIMIT_DEFAULT,
  GROUP_BOT_IDLE_LIMIT_MAX,
  GROUP_BOT_IDLE_LIMIT_MIN,
  GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS,
} from '../groupBotSettings.js';

const none = z.strictObject({});
const id = z.string().trim().min(1).max(200);
const groupId = id.describe('取 list_groups 的群 id。');
const actorId = id.describe('取 group.read 的 members[].actorId。');
const messageId = id.describe('取 read_group_messages 或 list_group_threads 的消息 id；话题用它的首条消息。');
const planId = id.describe('取 group.read-plans 的 plans[].id。');
const inGroup = z.strictObject({ groupId });
const withActor = z.strictObject({ groupId, actorId });
const seconds = z.number().int().min(0).max(BOT_GROUP_SLOWMODE_MAX_SECONDS);
const invitePermission = z.enum(['managers_only', 'org_members', 'all_members']);
const inviteLink = z.string().trim().min(1).max(4096);
const change = <T extends z.ZodRawShape>(target: string[], shape: T) => z.strictObject(shape)
  .refine(value => Object.keys(value).some(key => !target.includes(key)), '至少给出一个要修改的字段');

const joinRules = change(['groupId'], {
  groupId,
  joinScope: z.enum(['any', 'org_only']).optional().describe('org_only 会同时停用公开地址，已在群里的外部成员不会被移出。'),
  joinVerification: z.enum(['open', 'external_approval', 'approval_required', 'closed']).optional()
    .describe('open 直接加入；external_approval 外部成员需审核；approval_required 所有人需审核；closed 暂停通过链接加入。'),
  memberInvitePermission: invitePermission.optional(),
  botInvitePermission: invitePermission.optional(),
});

const companionSettings = change(['groupId', 'actorId'], {
  groupId, actorId,
  guestsCanAsk: z.boolean().optional().describe('群成员能不能向这位伙伴提问。'),
  guestPermission: z.enum(['chat', 'read-only-project', 'auto', 'same-as-owner']).optional()
    .describe('群成员提问时的权限：chat 仅对话；read-only-project 只读绑定项目；auto 最高自动审批；same-as-owner 与伙伴权限相同。'),
  whoCanAsk: z.enum(['all', 'trusted']).optional(),
  trustedMemberIds: z.array(id).max(200).optional().describe('完整名单，取 group.read 的真人成员 actorId。'),
  allowGuestMemory: z.boolean().optional().describe('群成员提问时能不能用到伙伴的记忆。'),
  project: z.union([z.literal('follow'), z.literal('none'), z.strictObject({ path: z.string().min(1).max(4096) })]).optional()
    .describe('follow 跟随群；none 不用项目；path 取 group.read-companion 的 availableProjects[].path。'),
  systemPrompt: z.string().max(GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS).optional().describe('本群系统提示词；空字符串为清空。'),
  followCompanionModel: z.literal(true).optional().describe('把本群模型改回跟随伙伴。'),
  idleGuestLimitEnabled: z.boolean().optional(),
  idleGuestLimitMax: z.number().int().min(GROUP_BOT_IDLE_LIMIT_MIN).max(GROUP_BOT_IDLE_LIMIT_MAX).optional()
    .describe('用户没回来时，伙伴最多连续回复群成员几次。'),
});

function joinRulesRisk(args: z.infer<typeof joinRules>) {
  const opens = args.joinScope !== undefined || args.joinVerification === 'open' || args.joinVerification === 'external_approval'
    || (args.memberInvitePermission !== undefined && args.memberInvitePermission !== 'managers_only')
    || (args.botInvitePermission !== undefined && args.botInvitePermission !== 'managers_only');
  return opens ? 'confirm' : 'change';
}

function companionRisk(args: z.infer<typeof companionSettings>) {
  const opens = args.guestsCanAsk === true || args.allowGuestMemory === true || args.whoCanAsk === 'all'
    || (args.guestPermission !== undefined && args.guestPermission !== 'chat')
    || (args.trustedMemberIds !== undefined && args.trustedMemberIds.length > 0)
    || (args.project !== undefined && args.project !== 'none')
    || args.idleGuestLimitEnabled === false || (args.idleGuestLimitMax ?? 0) > GROUP_BOT_IDLE_LIMIT_DEFAULT;
  return opens ? 'confirm' : 'change';
}

export const groupsActions = {
  'group.read': action('读取一个群的资料、成员与角色、发言规则、入群与邀请权限、通知、归档与置顶状态', 'read', inGroup),
  'group.list-hidden': action('列出已隐藏的群：只在这台电脑隐藏的，和在所有设备上移除的', 'read', none),
  'group.list-my-companions': action('列出可以拉进群的自己的伙伴', 'read', none),
  'group.create': action('新建群聊，可同时选择自己的伙伴入群', 'change', z.strictObject({
    name: z.string().trim().min(1).max(40),
    companionIds: z.array(id).max(BOT_GROUP_MAX_MEMBERS).default([]).describe('伙伴 id；没有开通云端群聊时至少 1 位。'),
  })),
  'group.update-profile': action('修改群名称、群主题、群简介', 'change', change(['groupId'], {
    groupId, name: z.string().trim().min(1).max(40).optional(), topic: z.string().trim().max(250).optional(),
    description: z.string().trim().max(2000).optional(),
  })),
  'group.update-rules': action('修改群里的发言规则：伙伴何时接话、轮流还是同时说、话题模式、慢速模式、@全体、Cindy 回答', 'change', change(['groupId'], {
    groupId,
    replyMode: z.enum(['all', 'mentioned']).optional().describe('all 每条消息都接话；mentioned 只有被 @ 才接话。'),
    speakingMode: z.enum(['auto', 'sequential']).optional(),
    topicMode: z.boolean().optional().describe('打开时，原来每条都接话会一并改为被 @ 才接话。'),
    topicPostPermission: z.enum(['all', 'managers']).optional(),
    slowmodeSeconds: seconds.optional(), topicPostSlowmodeSeconds: seconds.optional(),
    allowMemberMentionAll: z.boolean().optional(), allowMentionAllBots: z.boolean().optional(),
    botReplyInThread: z.boolean().optional(), cindyAnswers: z.boolean().optional(),
  })),
  'group.update-join-rules': action('修改谁能加入这个群、是否需要审核、谁能邀请成员和添加伙伴', joinRulesRisk, joinRules),
  'group.set-nickname': action('修改或清除自己在本群的昵称', 'change', z.strictObject({
    groupId, nickname: z.string().trim().max(40).nullable().describe('null 为恢复账号名字。') })),
  'group.set-notifications': action('修改本群消息通知：所有消息、仅 @我、关闭', 'change',
    z.strictObject({ groupId, mode: z.enum(['all', 'mentions', 'none']) })),
  'group.set-project': action('修改或清除本群绑定的电脑文件夹和代码仓库', args => args.folder || args.repository ? 'confirm' : 'change',
    change(['groupId'], {
      groupId, folder: z.string().min(1).max(4096).nullable().optional().describe('这台电脑上已添加为项目的文件夹；null 为自动选择。'),
      repository: z.string().trim().min(1).max(1000).nullable().optional().describe('仓库链接或 所有者/仓库名；null 为清除。'),
    }), { timeoutMs: 600_000 }),
  'group.set-cindy-computer': action('选择 Cindy 在本群用哪台电脑干活', 'confirm',
    z.strictObject({ groupId, deviceId: id.describe('取 group.read 的 cindyComputers[].id。') })),
  'group.cancel-computer-wait': action('取消一条正在等待选择电脑的 Cindy 请求', 'change',
    z.strictObject({ groupId, executionId: id.describe('取 group.read 的 waitingForComputer[].executionId。') })),

  'group.set-role': action('设为或取消管理员', args => args.role === 'admin' ? 'confirm' : 'change',
    z.strictObject({ groupId, actorId, role: z.enum(['admin', 'member']) })),
  'group.transfer-owner': action('把群主转让给另一位成员', 'confirm', withActor),
  'group.remove-member': action('把成员或伙伴移出群聊', 'confirm', withActor),
  'group.ban-member': action('把成员移出并禁止再加入', 'confirm', withActor),
  'group.unban-member': action('允许被禁止的成员重新加入', 'confirm', withActor),
  'group.add-companion': action('把自己的伙伴拉进群', 'confirm',
    z.strictObject({ groupId, actorId: id.describe('取 group.list-my-companions 的 actorId。') })),

  'group.read-companion': action('读取自己的伙伴在某个群里的设置：项目、提示词、谁能提问、群成员权限', 'read', withActor),
  'group.update-companion': action('修改自己的伙伴在某个群里的设置：项目、提示词、谁能提问、群成员权限、记忆、连续回复上限', companionRisk, companionSettings,
    { timeoutMs: 60_000 }),
  'group.resume-companion': action('让暂停回复群成员的伙伴恢复回复', 'confirm', withActor, { timeoutMs: 60_000 }),

  'group.create-invite': action('生成入群邀请链接，拿到链接的人可以按入群规则加入', 'confirm', inGroup),
  'group.revoke-invite': action('撤销一条已生成的入群邀请链接', 'change', z.strictObject({ groupId, link: inviteLink })),
  'group.preview-invite': action('查看用户给出的入群邀请链接是哪个群、是否要审核', 'read', z.strictObject({ link: inviteLink })),
  'group.accept-invite': action('用邀请链接加入群聊，需要审核时提交入群申请', 'confirm',
    z.strictObject({ link: inviteLink, note: z.string().trim().max(BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS).optional().describe('入群申请附言。') })),
  'group.withdraw-request': action('撤回自己提交的入群申请', 'change', inGroup),
  'group.list-join-requests': action('列出等待审核的入群申请', 'read', z.strictObject({
    groupId, before: id.optional().describe('上一页的 nextBefore。') })),
  'group.decide-join-request': action('同意、拒绝或拉黑一条入群申请', args => args.decision === 'reject' ? 'change' : 'confirm', z.strictObject({
    groupId, requestId: id, decision: z.enum(['approve', 'reject', 'reject_and_ban']), reason: z.string().trim().max(BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS).optional(),
  })),

  'group.open-window': action('在新窗口中打开一个群', 'change', inGroup),
  'group.set-pinned': action('置顶或取消置顶一个群', 'change', z.strictObject({ groupId, pinned: z.boolean() })),
  'group.set-archived': action('归档或取消归档一个群，归档后所有成员都不能再发消息', 'confirm',
    z.strictObject({ groupId, archived: z.boolean() }), { confirmSwitch: 'archived' }),
  'group.set-hidden-here': action('只在这台电脑隐藏或重新显示一个群', 'change', z.strictObject({ groupId, hidden: z.boolean() })),
  'group.hide-everywhere': action('从自己所有设备的列表里移除一个群，不会退群', 'confirm', inGroup),
  'group.restore-hidden': action('恢复一个在所有设备上移除的群', 'change', inGroup),
  'group.leave': action('退出群聊；自己是唯一群主时先把群主转让给另一位成员', 'confirm',
    z.strictObject({ groupId, transferTo: actorId.optional() })),
  'group.dissolve': action('解散群聊，所有成员都会失去这个群', 'confirm', inGroup),

  'group.delete-message': action('删除群里的一条消息', 'confirm', z.strictObject({ groupId, messageId })),
  'group.lock-topic': action('锁定或解锁一个话题', 'change', z.strictObject({ groupId, messageId, locked: z.boolean() })),
  'group.rename-topic': action('修改话题标题', 'change',
    z.strictObject({ groupId, messageId, title: z.string().trim().min(1).max(BOT_GROUP_TOPIC_TITLE_MAX_CHARS) })),
  'group.follow-topic': action('关注或取消关注一个话题', 'change', z.strictObject({ groupId, messageId, following: z.boolean() })),

  'group.read-plans': action('读取群里的分工：步骤、进度、是否自动继续', 'read', inGroup),
  'group.run-plan': action('开始、继续、重试或放弃一份分工', 'change',
    z.strictObject({ groupId, planId, command: z.enum(['start', 'continue', 'retry', 'dismiss']) })),
  'group.edit-plan-step': action('给分工的某一步换人、跳过或删除', 'change', z.strictObject({
    groupId, planId, position: z.number().int().min(0).max(1000).describe('取 group.read-plans 的 steps[].position。'),
    command: z.enum(['reassign', 'skip', 'remove']), companionId: id.optional().describe('换人时必填，取群成员的 botId。'),
  })),
  'group.set-plan-auto-continue': action('设置分工做完一步后是否自动继续下一步', 'change', z.strictObject({ groupId, enabled: z.boolean() })),
  'group.continue-round': action('让伙伴们继续这一轮讨论', 'change', inGroup),
  'group.stop-round': action('停止群里正在进行的这一轮', 'confirm',
    z.strictObject({ groupId, everyone: z.boolean().default(false).describe('true 连别人发起的也停止，仅群主和管理员可用。') })),

  'group.set-local-members': action('修改只在这台电脑上的旧群里有哪些伙伴', 'change',
    z.strictObject({ groupId, companionIds: z.array(id).min(1).max(BOT_GROUP_MAX_MEMBERS) })),
  'group.delete-local': action('删除只在这台电脑上的旧群和它的聊天记录', 'confirm', inGroup),
};
