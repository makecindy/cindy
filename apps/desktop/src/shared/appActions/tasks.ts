import { z } from 'zod';
import { action } from './define.js';

const none = z.strictObject({});
const id = z.string().trim().min(1).max(2400);
const taskId = id.describe('取 list_tasks 或 list_sessions 的任务 id；其他电脑上的任务用 deviceId::sessionId。');
const sharedTaskId = z.string().trim().min(1).max(128).describe('取 shared-task.list 的 sharedTaskId。');
const directory = z.string().min(1).max(4096).describe('项目在这台电脑上的完整路径，取 list_projects。');
const remoteHostId = z.string().trim().min(1).max(200).describe('只有 SSH 远程项目才填，填它的主机 id。');
const view = z.enum(['tasks', 'inbox']).describe('tasks 是任务列表，inbox 是收件箱；不填就是当前显示的那个。');
const onTask = z.strictObject({ taskId });
const onShare = z.strictObject({ sharedTaskId });
const taskInfo = z.enum(['unmerged', 'time', 'pr', 'worktree', 'tokens', 'cost', 'harness', 'project', 'projectName', 'automation', 'teammate', 'remote']);
const SLOW = { timeoutMs: 120_000 };
const BULK = { timeoutMs: 600_000 };

export const tasksActions = {
  'task.read-state': action('读取一个任务的静音、未读、共享身份和所在电脑', 'read', onTask),
  'task.set-muted': action('静音一个任务，或恢复它的通知', 'change', z.strictObject({ taskId, muted: z.boolean() })),
  'task.set-unread': action('把一个任务标为未读或已读', 'change', z.strictObject({ taskId, unread: z.boolean() }), SLOW),
  'task.open-window': action('在新窗口中打开一个任务', 'change', onTask),

  'task.list-move-targets': action('查看一个任务能移到哪些电脑，以及会一起移动的内容', 'read', onTask, SLOW),
  'task.move': action('把一个任务移到另一台电脑继续', 'confirm', z.strictObject({
    taskId,
    targetDeviceId: id.describe('取 task.list-move-targets 的 deviceId。'),
    targetProject: z.string().min(1).max(4096).optional().describe('目标电脑上的已有项目，取 task.list-move-targets 的 projects；不填就新建文件夹，不覆盖已有文件。'),
    autoContinue: z.boolean().optional().describe('到达后是否自动接着做；不填就沿用用户上次的选择。'),
    whenRunning: z.enum(['wait', 'stop']).optional().describe('任务正在运行时：wait 等这一轮结束（默认），stop 立即停止这一轮。'),
  }), { timeoutMs: 240_000 }),
  'task.read-move': action('查看任务移动到另一台电脑的进度', 'read', onTask, SLOW),
  'task.retry-move': action('重试一次中断的任务移动', 'change', onTask, SLOW),
  'task.cancel-move': action('取消正在进行的任务移动，任务留在原来的电脑', 'change', onTask, SLOW),

  'project.list-hidden': action('列出已从侧边栏移除的项目', 'read', none),
  'project.preview-archive': action('查看归档或恢复整个项目会影响多少任务', 'read', z.strictObject({
    directory, remoteHostId: remoteHostId.optional(), archived: z.boolean().describe('true 查看归档，false 查看恢复。'),
  }), BULK),
  'project.set-archived': action('归档一个项目的全部任务，或把它们全部恢复', ({ archived }) => archived ? 'confirm' : 'change', z.strictObject({
    directory, remoteHostId: remoteHostId.optional(), archived: z.boolean(),
  }), BULK),

  'task-list.read': action('读取侧边栏任务列表的筛选、分组、排序和显示字段', 'read', z.strictObject({ view: view.optional() })),
  'task-list.show': action('把侧边栏切到任务列表或收件箱', 'change', z.strictObject({ view })),
  'task-list.update': action('修改侧边栏任务列表的筛选、分组、排序和显示字段', 'change', z.strictObject({
    view: view.optional(),
    status: z.enum(['active', 'archived', 'all']).optional().describe('显示进行中、已归档或全部任务。'),
    projects: z.union([z.literal('all'), z.array(z.string().min(1).max(4096)).min(1).max(200)]).optional()
      .describe('只看这些项目：填项目完整路径，或 task-list.read 的 availableProjects；dialogue 表示不属于项目的对话。'),
    harnesses: z.union([z.literal('all'), z.array(z.string().min(1).max(200)).min(1).max(50)]).optional()
      .describe('只看这些引擎：cc 是 Claude Code，还有 codex、pi，其他取 task-list.read 的 availableHarnesses。'),
    lastActivity: z.enum(['all', '1d', '3d', '7d', '30d']).optional().describe('只看最近多少天内有动静的任务。'),
    teammateTasks: z.enum(['show', 'hide']).optional().describe('显示或隐藏伙伴创建的任务。'),
    pluginTasks: z.enum(['all', 'ordinary', 'plugins']).optional().describe('all 全部，ordinary 不看插件任务，plugins 只看插件任务。'),
    hideAutomations: z.boolean().optional(),
    hideChatApps: z.boolean().optional().describe('隐藏来自聊天软件的任务。'),
    hideTaskCreated: z.boolean().optional().describe('隐藏由其他任务创建的任务。'),
    hideGroupChat: z.boolean().optional().describe('隐藏来自群聊的任务。'),
    hideEmptyProjects: z.boolean().optional(),
    groupBy: z.enum(['project', 'worktree', 'flat']).optional().describe('按项目、按 worktree 分组，或不分组。'),
    groupDialogue: z.boolean().optional().describe('把对话单独归为一组。'),
    groupAutomations: z.boolean().optional(),
    groupChatApps: z.boolean().optional(),
    groupPlugins: z.boolean().optional(),
    groupComputers: z.boolean().optional().describe('按电脑分组。'),
    sortBy: z.enum(['recency', 'created', 'priority']).optional(),
    pinnedSortBy: z.enum(['manual', 'recency']).optional(),
    projectOrder: z.enum(['activity', 'custom']).optional().describe('项目按最近活动排，或保持用户手动排的顺序。'),
    taskInfo: z.array(taskInfo).max(12).optional().describe('任务行上显示的信息，给出完整列表；空列表表示都不显示。'),
  }).refine(value => Object.keys(value).some(key => key !== 'view'), '至少给出一个要修改的字段')),
  'task-list.reset-filters': action('清除侧边栏的项目、引擎、伙伴、插件和时间筛选', 'change', z.strictObject({ view: view.optional() })),

  'shared-task.list': action('列出用户发起的和加入的共享任务', 'read', none, SLOW),
  'shared-task.read': action('查看一个共享任务的状态和成员', 'read', onShare, SLOW),
  'shared-task.start': action('开启一个任务的共享，受邀的人能看到完整历史并向它发消息', 'confirm', onTask, SLOW),
  'shared-task.create-invite': action('为已开启共享的任务生成邀请，拿到的人都能加入', 'confirm', onShare, SLOW),
  'shared-task.remove-member': action('把一位访客移出共享任务', 'confirm', z.strictObject({
    sharedTaskId, memberId: id.describe('取 shared-task.read 的 members[].memberId。'),
  }), SLOW),
  'shared-task.close': action('取消共享，访客会立即失去访问', 'confirm', z.strictObject({
    sharedTaskIds: z.array(sharedTaskId).min(1).max(100),
  }), BULK),
  'shared-task.join': action('用邀请加入别人的共享任务', 'confirm', z.strictObject({
    invitation: z.string().trim().min(1).max(8192).describe('用户提供的邀请链接或邀请码，原样传入。'),
  }), SLOW),
  'shared-task.leave': action('退出一个加入的共享任务', 'confirm', onShare, SLOW),
  'shared-task.reconnect': action('让共享任务重新尝试连接', 'change', z.strictObject({ sharedTaskId: sharedTaskId.optional() }), SLOW),
  'shared-task.read-settings': action('读取是否允许访客把工作委派到其他任务', 'read', none, SLOW),
  'shared-task.set-guest-delegation': action('允许或禁止访客把工作委派到其他任务', ({ allowed }) => allowed ? 'confirm' : 'change',
    z.strictObject({ allowed: z.boolean() }), SLOW),

  'session-import.cancel': action('停止正在进行的任务导入，已导入的保留', 'change', z.strictObject({
    requestId: id.describe('取 get_session_import_status 的 request_id。'),
  }), SLOW),
  'session-import.set-folder': action('为找不到原文件夹的导入任务重新指定文件夹', 'change', z.strictObject({
    taskId: id.describe('取 get_session_import_status 里需要处理的那一项的任务 id。'), directory,
  }), BULK),
};
