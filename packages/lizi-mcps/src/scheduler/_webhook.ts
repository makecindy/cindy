import { z } from 'zod';

import type { SchedulerMcpDeps } from '../types.js';

export const webhookSourceSchema = z
  .strictObject({
    preset: z.string().min(1).max(32),
    signed: z.boolean().optional(),
    format: z.record(z.string(), z.unknown()).optional(),
    repositories: z.array(z.string().min(1).max(140)).min(1).max(50).optional(),
    number: z.number().int().positive().optional().describe('只看这个编号的事件。github-app：此时 repositories 只能有一个（指定 Issue）。地址型预设（如 gitlab / gitlab-token，指定 GitLab Issue）：须同时给 repository。要按 PR / MR 状态（合并、CI、评审）触发请改用 prTrigger'),
    repository: z.string().min(3).max(300).optional().describe('地址型预设配合 number 使用：项目路径（如 GitLab 的 group/project），只接收这个项目里这个编号的事件'),
    sources: z.array(z.strictObject({
      plugin: z.string().min(1).max(512).describe('插件 id，取 schedule_list_event_sources 返回的 plugin'),
      events: z.array(z.string().min(1).max(128)).max(32).optional().describe('该插件声明的事件类型；省略 = 该插件的全部事件'),
      filters: z.array(z.strictObject({
        field: z.string().min(1).max(128).describe('插件声明的字段名'),
        operator: z.enum(['equals', 'contains', 'not-equals']),
        value: z.string().max(500),
      })).max(16).optional().describe('同一插件内的条件全部满足才触发；字段缺失时 equals / contains 不触发，not-equals 触发'),
    })).min(1).max(16).optional(),
  })
  .optional()
  .describe(
    '发送方。preset=plugin 使用本机已安装插件提供的事件（如收到消息、新邮件），sources 必填，先用 schedule_list_event_sources 查可选插件、事件与字段；'
      + '不需要 Cindy 账号、接收地址或密钥，事件只投给插件所在电脑上的自动化，此时不传顶层 events。插件不会替自动化过滤任何事件（包括自动化自己发出的消息），'
      + '要不要处理用 filters、前置检查或提示词决定；电脑休眠、关机或插件停用期间的事件收不到。'
      + 'preset=github-app 使用已连接的 Cindy GitHub App，repositories 必填仓库名列表（owner/repository），无需单独配置地址或密钥；'
      + '普通 Webhook 的 preset：github（默认）/ gitea / bitbucket / linear / gitlab / gitlab-token / standard-webhooks / stripe；'
      + 'signed=false 关闭签名（拿到地址的人都能触发）；preset=custom 时用 format 给出格式描述。省略 = 不修改',
  );

export function assertWebhookReceiverAvailable(
  deps: Pick<SchedulerMcpDeps, 'webhookReceiver'>,
  trigger?: { source?: { preset?: string } } | null,
): void {
  if (trigger?.source?.preset === 'plugin') return;
  const receiver = deps.webhookReceiver?.();
  if (receiver === 'signed-out') {
    throw new Error('invalid request: Webhook 触发需要登录 Cindy 账号');
  }
  if (receiver === 'unavailable') {
    throw new Error('invalid request: 当前环境没有可用的 Webhook 接收服务');
  }
}

export const PR_PRE_RUN_HOOK_DESCRIPTION =
  'GitHub PR 的 change 非 any 时，定时轮次只核对状态，不运行 preRunHook；只有匹配所选变化类别时才执行检查脚本。review 不含 PR 对话区普通评论；没有 GitHub App 事件时也可能漏掉已有评审讨论中的新回复。需要每轮执行脚本请选择 any 并启用定时检查（manual=false），由脚本筛选。GitLab MR 的定时轮次始终只核对状态（包括 any），匹配变化或发现跟进事项才运行检查脚本。GitHub 非 any 同时配置 preRunHook 时，成功回执会附带 prTriggerPreRunHookWarning，不拒绝或自动修改配置。';

export const schedulePrTriggerSchema = z.strictObject({
  url: z.string().url(),
  change: z.enum(['any', 'merged', 'review', 'ci']),
}).nullable().optional().describe('在指定 GitHub PR 或 GitLab MR（https://<实例>/group/project/-/merge_requests/N）变化时提前运行。any 包含评论事件和状态；merged 只在合并时，review 在评审时，ci 在检查变化时。GitHub 可选周期补查；GitLab 定时读取状态须启用重复定时检查（recurring=true、manual=false）。null 关闭 PR 提前触发。' + PR_PRE_RUN_HOOK_DESCRIPTION);
