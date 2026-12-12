import { z } from 'zod';

import { EFFORT, EXECUTION_MODE, SCHEDULE_AGENT_KIND, SCHEDULE_LIFECYCLE, SCRIPT_CAPABILITY } from './_enums.js';
import {
  assertCronAndTimezoneValid,
  buildJsonResult,
  residentConfigInputSchema,
  resolveGroupDeliveryInput,
  resolveResidentAdmission,
  withScheduler,
} from './_shared.js';
import { classifySchedulerError } from './errors.js';
import { isLocalDevice, runOnDevice, writeDeviceShape } from './_devices.js';
import { schedulePrTriggerSchema, assertWebhookReceiverAvailable, webhookSourceSchema } from './_webhook.js';
import { LOCAL_SCHEDULE_AGENT_DEVICE } from './listModels.js';
import { attachPrWarnings, attachRemotePrWarnings } from './_prSessionGuard.js';
import type { LiziMcpSessionContext, SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';
import { stabilizePreRunHookForUpdate, type UpdateScheduleInput } from '@cindy/maker-scheduler';

export function registerScheduleUpdateTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
  getSessionContext?: () => LiziMcpSessionContext,
): void {
  registry.register({
    name: 'schedule_update',
    category: 'scheduler',
    description:
      '绑定插件引擎（ACP）伙伴主对话时不支持显式模型覆盖。修复已有绑定：modelAgentKind / model / providerId / effort / modelAgentDeviceId 设为 null，fastMode 设为 false，沿用伙伴当前模型；schedule_get / schedule_list 的 modelSelectionWarning 提示失效覆盖。普通桌面 ACP 任务仍支持临时模型选择。' +
      '修改一条定时任务的部分字段（patch 形态）。默认改本机的；其它电脑上的任务传 device（此时不支持 bindToCurrentSession；null 可清空 intervalMs、groupDelivery，以及支持模型位置选择的目标电脑上的 modelAgentDeviceId / modelAgentKind / model / providerId / effort，其它字段暂不支持；改 preRunHook 必须显式带 timeoutMs（数值，或 null 表示不限时）；targetSessionId 可传该电脑的 deviceId::sessionId 或其本机 id，不能指向别的电脑）。改 cronExpr / timezone 时 nextFireAt 会自动重算。要暂停 / 恢复请用 schedule_pause / schedule_resume，不要直接 patch status。把任务改成跟进**当前对话**的 heartbeat 请传 bindToCurrentSession=true（代码自动绑定本会话,无需也不要自己查 / 传 session id）。' +
      '**目标值缺失时先问用户，禁止盲猜**：用户指令模糊（如"改一下时间"没说改到几点、"换个模型"没说换哪个）时，先用 AskUserQuestion（或一句话追问）确认目标值再 patch；只改用户点名的字段，不要顺手"优化"其它字段。',
    inputShape: {
      id: z.string().min(1).describe('Schedule id'),
      name: z.string().min(1).optional(),
      prompt: z.string().min(1).optional(),
      lifecycle: z
        .enum(SCHEDULE_LIFECYCLE)
        .nullable()
        .optional()
        .describe(
          '运行方式：oneshot / resident。切到 resident 时任务必须同时满足 executionMode="script"、有 scriptConfig.command 与 workingDir、无 preRunHook；' +
            '切回 oneshot 不会动当前正在跑的执行体（下一次触发前生效）。传 null 等同 oneshot。',
        ),
      residentConfig: z
        .object(residentConfigInputSchema)
        .nullable()
        .optional()
        .describe('整体替换持续运行阈值（不是逐子字段合并），仅 lifecycle="resident" 生效。传 null 回到全部默认值，省略保持原值；约束同 schedule_create。改阈值会重启执行体'),
      cronExpr: z.string().min(1).optional(),
      intervalMs: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe('相对间隔毫秒。设置后优先于 cronExpr。省略 = 不修改（真 partial：只改 prompt / cronExpr 不会动它）；传 null = 清空，调度回到 cronExpr 壁钟槽位语义。'),
      timezone: z.string().min(1).optional(),
      recurring: z.boolean().optional(),
      manual: z
        .boolean()
        .optional()
        .describe('true=停止按时间触发并清空 nextFireAt，保留 cronExpr / intervalMs，仍可立即运行；已有 webhookTrigger 时仅由事件触发。false=按保存的 cronExpr / intervalMs 恢复定时；省略=不修改。适用于 agent 和 script。本机可与其它字段一起改；跨电脑请勿同时传 cronExpr、manual、notify（会与旧手机全量表单混淆），可单独修改 manual。'),
      agentKind: z.enum(SCHEDULE_AGENT_KIND).optional().describe('acp = 插件提供的执行引擎；与 modelAgentKind 一起改'),
      modelAgentKind: z.enum(SCHEDULE_AGENT_KIND).nullable().optional().describe('显式模型选择的引擎；null 清除覆盖。插件引擎：modelAgentKind 传 acp（新建任务时 agentKind 也传 acp），providerId 传 schedule_list_models 的 pluginEngines[].providerId，若用另一台电脑同时传对应 agentDeviceId / modelAgentDeviceId'),
      fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional().describe('模型速度：false 标准、true 快速、ultrafast 超快；省略不修改'),
      modelAgentDeviceId: z.string().nullable().optional().describe('模型运行位置必须与所选模型来源配套：明确选择本机模型时也要传空字符串，不能省略后误用绑定任务的远程电脑；远程或分享供应商传其 agentDeviceId；空字符串=自动化所在电脑（schedule_list_models 的 local 在此须转为空字符串），null=恢复沿用绑定任务及首次新建的 agentDeviceId 默认位置，省略=不修改。远程选择须同时指定 modelAgentKind、model、providerId；绑定任务或持续模式切回本机也须有 modelAgentKind 和 model，可沿用已保存的完整选择'),
      kind: z.literal('cron').optional(),
      model: z
        .string()
        .nullable()
        .optional()
        .describe('传 null = 清空,回到所选 agentKind 的默认模型路由;省略 = 不修改。换 agentKind 时上一引擎的 model 会被引擎自动丢弃,无需手动清。'),
      providerId: z
        .string()
        .nullable()
        .optional()
        .describe('传 null = 清空(同 model 一起回到默认路由);省略 = 不修改。'),
      agentDeviceId: z
        .string()
        .min(1)
        .nullable()
        .optional()
        .describe('每次新建任务时 Agent 的运行位置，语义见 schedule_create 同名字段（schedule_list_models 查位置与模型）。传 null 或 "local" = 回到本机；省略 = 不修改，但本次改了 agentKind / model / providerId 时会回到本机（来源与位置成对），要留在原处须一并重传。仅本机定时任务可设。'),
      effort: z
        .enum(EFFORT)
        .nullable()
        .optional()
        .describe('传 null = 清空(按模型默认档);省略 = 不修改。'),
      modelGroup: z
        .string()
        .min(1)
        .max(64)
        .nullable()
        .optional()
        .describe('自定义路由 / 模型组 id，取 schedule_list_models 的 customRoutes[].id（或 mergedProviderRoutes[].id）；新建任务时按路由选源，发到已有任务时按那个任务自己的模式。传 null = 去掉模式、按 model 运行；省略 = 不修改，但本次改了 agentKind / modelAgentKind / model / providerId 时会一并去掉模式(选了具体模型)，要保留须一并重传。'),
      workingDir: z
        .string()
        .nullable()
        .optional()
        .describe('传 null = 清空(回到绑定会话 / 对话工作区语义);省略 = 不修改。'),
      useWorktree: z.boolean().optional(),
      targetSessionId: z
        .string()
        .min(1)
        .nullable()
        .optional()
        .describe('显式绑定到某条已存 session。跟进**当前对话**请改用 bindToCurrentSession,不要自己查 / 抄 session id。传 null = 解绑；省略 = 不修改。script 模式同样可绑定，绑定为生命周期归属及唯一投递目标，归档或删除后停止。'),
      bindToCurrentSession: z
        .boolean()
        .optional()
        .describe('true → 由代码把 targetSessionId 改绑为**当前调用方会话**(跟进"这条对话"的标准用法)。设了它就别再传 targetSessionId,也无需调 get_current_session_id —— 避免 agent 复用上下文里过期的 session id 绑错会话。无法识别当前会话时本工具报错而非绑错。'),
      persistentSession: z.boolean().optional(),
      silentWhenIdle: z
        .boolean()
        .optional()
        .describe('静默运行开关,语义见 schedule_create 同名字段'),
      executionMode: z
        .enum(EXECUTION_MODE)
        .optional()
        .describe('执行方式：agent / script（仅运行脚本，零 token），语义见 schedule_create 同名字段。切到 script 时任务须已有（或本次 patch 同时带）scriptConfig，且 workingDir 是本地项目目录、未开 worktree 或 persistentSession，否则报 INVALID_PARAMS'),
      scriptConfig: z
        .object({
          command: z.string().min(1),
          timeoutMs: z.number().int().positive().optional(),
          capabilities: z.array(z.enum(SCRIPT_CAPABILITY)).default([]),
        })
        .nullable()
        .optional()
        .describe('script 模式的脚本配置，语义见 schedule_create 同名字段。传 null = 清空（先/同时把 executionMode 切回 agent）；省略 = 不修改'),
      preRunPlugin: z
        .object({
          pluginId: z.string().min(1).max(512),
          onFailure: z.enum(['allow', 'skip', 'block']),
        })
        .nullable()
        .optional()
        .describe('插件前置检查，语义见 schedule_create 同名字段。传 null = 关闭；省略 = 不修改。只支持本机的定时任务。'),
      prTrigger: schedulePrTriggerSchema,
      webhookTrigger: z
        .strictObject({
          events: z
            .array(z.string().min(1).max(100))
            .max(32)
            .optional()
            .describe('只响应这些事件，每项为 event 或 event.action，例 "check_suite"、"pull_request.closed"；省略 = 全部'),
          source: webhookSourceSchema,
          maxRuns: z
            .number()
            .int()
            .min(1)
            .max(1_000)
            .nullable()
            .optional()
            .describe('事件触发次数熔断上限（1–1000）。传 null = 清除上限，省略 = 保留原值；修改上限后会重新计数'),
        })
        .nullable()
        .optional()
        .describe('Webhook / 事件触发，语义见 schedule_create 同名字段。传 null = 关闭（接收地址和密钥一并作废）；省略 = 不修改；修改筛选时地址和密钥不变。支持已登录且有接收服务的目标电脑。'),
      preRunHook: z
        .object({
          command: z.string().min(1),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .nullable()
            .optional()
            .describe('省略 = 沿用任务现有 timeoutMs(只改 command 不用重传超时);传 null = 显式清除超时(不限时)。'),
        })
        .nullable()
        .optional()
        .describe('前置检查脚本,语义见 schedule_create 同名字段。传 null = 关闭前置检查(清空);省略 = 不修改。**新建/改写脚本请走 schedule_set_pre_run_hook**(统一落盘+自测),本字段只用于关闭或挂载已知命令。'),
      notify: z
        .object({
          desktop: z.boolean(),
          feishu: z.boolean(),
        })
        .optional(),
      groupDelivery: z
        .strictObject({
          groupId: z.string().uuid().describe('目标 Cindy 群聊 ID（UUID）'),
          threadRootId: z.string().uuid().optional().describe('可选：目标群内话题根消息 ID（UUID）'),
          sender: z
            .enum(['assistant', 'bot'])
            .optional()
            .describe('群内发送身份：assistant=群里 @Cindy，bot=已入群伙伴（伙伴会话省略默认 bot，否则默认 assistant）'),
          botId: z.string().min(1).max(128).optional().describe('sender=bot 时的伙伴 ID；伙伴会话内省略时自动取当前伙伴'),
          groupName: z.string().min(1).max(128).optional().describe('可选：目标群名称（仅用于离线展示）'),
        })
        .nullable()
        .optional()
        .describe('Cindy 群聊投递目标，语义见 schedule_create 同名字段。传 null = 清除显式群投递；省略 = 不修改。'),
      expireAt: z.number().int().nullable().optional().describe('Unix ms 截止时间戳；省略保留，null 清除。到期后不再自动触发，已开始的运行继续完成。'),
      ...writeDeviceShape,
    },
    handler: async ({ id, bindToCurrentSession, device, ...patch }) => {
      const expected = deps.getApprovedScheduleGuard?.();
      if (patch.groupDelivery) {
        try {
          patch.groupDelivery = await resolveGroupDeliveryInput(patch.groupDelivery, deps, getSessionContext?.());
        } catch (err) {
          return buildJsonResult({ ok: false, ...classifySchedulerError(err) }, true);
        }
      }
      if (!isLocalDevice(device)) {
        if (patch.cronExpr !== undefined && patch.manual !== undefined && patch.notify !== undefined) {
          return buildJsonResult({
            ok: false,
            code: 'INVALID_PARAMS',
            message: 'invalid request: 跨电脑更新不能同时传 cronExpr、manual、notify；目标电脑可能将其视为旧手机全量表单并清除未传的间隔或模型设置。请单独修改 manual，其它字段另行更新。',
          }, true);
        }
        const target = (patch as { targetSessionId?: string | null }).targetSessionId;
        let targetInvalid = false;
        if (typeof target === 'string' && target.includes('::')) {
          const split = target.indexOf('::');
          const localId = target.slice(split + 2);
          targetInvalid = target.slice(0, split) !== device || !localId || localId.includes('::');
          if (!targetInvalid) (patch as { targetSessionId?: string }).targetSessionId = localId;
        }
        const unsupported = bindToCurrentSession
          ? 'bindToCurrentSession 只能绑定本机的当前任务'
          : targetInvalid
            ? 'targetSessionId 必须是目标定时任务所在电脑上的任务（deviceId::sessionId 或该电脑的任务 id）'
          : patch.preRunHook
              && typeof (patch.preRunHook as { timeoutMs?: unknown }).timeoutMs !== 'number'
              && (patch.preRunHook as { timeoutMs?: unknown }).timeoutMs !== null
            ? '改其它电脑上的 preRunHook 必须显式传 timeoutMs(数值,或 null 表示不限时;先用 schedule_get 读到当前值)'
          : (patch as { preRunPlugin?: unknown }).preRunPlugin !== undefined
            ? '插件前置检查只能在本机设置（插件装在各自的电脑上）'
          : (patch as { agentDeviceId?: string | null }).agentDeviceId !== undefined
            ? '其它电脑上的定时任务不能设运行位置 agentDeviceId'
          : Object.entries(patch).some(([key, value]) => value === null
              && !['intervalMs', 'expireAt', 'prTrigger', 'webhookTrigger', 'groupDelivery', 'modelAgentDeviceId', 'modelAgentKind', 'model', 'providerId', 'effort', 'modelGroup'].includes(key))
            ? '其它电脑上的定时任务只支持用 null 清空间隔、截止时间、Webhook、群聊投递和模型选择字段'
            : null;
        if (unsupported) {
          return buildJsonResult(
            { ok: false, code: 'INVALID_PARAMS', message: `invalid request: ${unsupported}` },
            true,
          );
        }
        try {
          assertCronAndTimezoneValid(patch.cronExpr, patch.timezone);
        } catch (err) {
          return buildJsonResult(
            { ok: false, code: 'INVALID_PARAMS', message: (err as Error).message },
            true,
          );
        }
        const hook = patch.preRunHook as { command: string; timeoutMs?: number | null } | undefined;
        const remotePatch = hook?.timeoutMs === null
          ? { ...patch, preRunHook: { command: hook.command } }
          : patch;
        return runOnDevice(deps, device, async () => undefined, {
          op: 'update',
          args: expected ? [id, remotePatch, expected] : [id, remotePatch],
          map: (data) => attachRemotePrWarnings(deps, device!, data),
        });
      }
      return withScheduler(deps, async (scheduler) => {
        let input = patch as UpdateScheduleInput;
        if (input.webhookTrigger) assertWebhookReceiverAvailable(deps, input.webhookTrigger);
        if ((patch as { targetSessionId?: string | null }).targetSessionId === null) {
          input = { ...input, targetSessionId: undefined };
        }
        if ((patch as { intervalMs?: number | null }).intervalMs === null) {
          input = { ...input, intervalMs: undefined };
        }
        const agentDeviceId = (patch as { agentDeviceId?: string | null }).agentDeviceId;
        if (agentDeviceId === null || agentDeviceId === LOCAL_SCHEDULE_AGENT_DEVICE) {
          input = { ...input, agentDeviceId: undefined };
        }
        for (const key of ['model', 'providerId', 'effort', 'workingDir', 'modelAgentKind', 'modelAgentDeviceId', 'modelGroup'] as const) {
          if ((patch as Record<string, unknown>)[key] === null) {
            input = { ...input, [key]: undefined };
          }
        }
        const clearsWorkingDir = (patch as { workingDir?: string | null }).workingDir === null;
        if (clearsWorkingDir) {
          input = { ...input, workspaceKind: 'dialogue' };
        }
        assertCronAndTimezoneValid(input.cronExpr, input.timezone);
        if (bindToCurrentSession) {
          const sessionId = getSessionContext?.().sessionId;
          if (!sessionId) {
            throw new Error(
              'invalid request: bindToCurrentSession 无法解析当前会话(没有可用的 session 上下文);如确需绑定,请改用显式 targetSessionId',
            );
          }
          input = { ...input, targetSessionId: sessionId };
        }
        const authorizeDelivery = getSessionContext ? deps.captureFeishuDeliveryOwner?.(getSessionContext()) : undefined;
        const authorizeGroupDelivery = getSessionContext && patch.groupDelivery
          ? deps.captureCindyGroupDeliveryOwner?.(getSessionContext())
          : undefined;
        const update = () => scheduler.updateFromCurrent(id, async (existing) => {
          const nextUseWorktree = Object.prototype.hasOwnProperty.call(input, 'useWorktree')
            ? input.useWorktree
            : existing.useWorktree;
          if (clearsWorkingDir && nextUseWorktree) {
            throw new Error(
              'invalid request: workingDir 传 null 清空时任务仍开启 useWorktree(worktree 需要 workingDir 作为基仓);请同时传 useWorktree:false,或改传新的 workingDir',
            );
          }
          const rawHook = (patch as { preRunHook?: { command: string; timeoutMs?: number | null } | null })
            .preRunHook;
          if (rawHook && typeof rawHook === 'object') {
            if (rawHook.timeoutMs === null) {
              input = { ...input, preRunHook: { command: rawHook.command } };
            } else if (
              rawHook.timeoutMs === undefined &&
              existing.preRunHook?.timeoutMs !== undefined
            ) {
              input = {
                ...input,
                preRunHook: { command: rawHook.command, timeoutMs: existing.preRunHook.timeoutMs },
              };
            }
          }
          const nextHook = Object.prototype.hasOwnProperty.call(input, 'preRunHook')
            ? input.preRunHook
            : existing.preRunHook;
          const nextLifecycleRaw = Object.prototype.hasOwnProperty.call(input, 'lifecycle')
            ? input.lifecycle
            : existing.lifecycle;
          if (nextLifecycleRaw === 'resident' || input.lifecycle === 'resident') {
            const nextResidentConfig = Object.prototype.hasOwnProperty.call(input, 'residentConfig')
              ? input.residentConfig
              : existing.residentConfig;
            const admission = resolveResidentAdmission({
              lifecycle: 'resident',
              residentConfig: nextResidentConfig,
              executionMode: Object.prototype.hasOwnProperty.call(input, 'executionMode')
                ? input.executionMode
                : existing.executionMode,
              workingDir: Object.prototype.hasOwnProperty.call(input, 'workingDir')
                ? (input.workingDir ?? undefined)
                : (existing.workingDir ?? undefined),
              preRunHook: nextHook?.command,
              script: Object.prototype.hasOwnProperty.call(input, 'scriptConfig')
                ? input.scriptConfig?.command
                : existing.scriptConfig?.command,
            });
            input = { ...input, lifecycle: 'resident', residentConfig: admission.residentConfig };
          } else if (input.lifecycle === 'oneshot' || input.lifecycle === null) {
            input = { ...input, lifecycle: 'oneshot', residentConfig: null };
          }
          if (!nextHook?.command?.trim()) return input;
          if (!deps.hookScript?.stabilizeCommand) {
            throw new Error(
              'invalid request: 当前 host 未提供 pre-run hook 路径稳定化服务，拒绝更新带 hook 的任务',
            );
          }
          return stabilizePreRunHookForUpdate(existing, input, {
            resolveSessionWorkDir:
              deps.hookScript.resolveSessionWorkDir ?? (async () => undefined),
            stabilizeCommand: deps.hookScript.stabilizeCommand,
          });
        }, expected);
        const caller = getSessionContext?.().sessionId;
        const updated = await (bindToCurrentSession && caller && deps.withReplyOrigin
          ? deps.withReplyOrigin(caller, update) : update());
        await authorizeDelivery?.(updated);
        await authorizeGroupDelivery?.(updated);
        return attachPrWarnings(scheduler, updated);
      });
    },
  });
}
