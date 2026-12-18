import { z } from 'zod';

import { EFFORT, EXECUTION_MODE, SCHEDULE_AGENT_KIND, SCHEDULE_LIFECYCLE, SCRIPT_CAPABILITY } from './_enums.js';
import {
  assertCronAndTimezoneValid,
  buildJsonResult,
  residentConfigInputSchema,
  RESIDENT_CONFIG_DEFAULTS_TEXT,
  RESIDENT_CONFIG_KEYS_TEXT,
  resolveGroupDeliveryInput,
  resolveResidentAdmission,
  withScheduler,
} from './_shared.js';
import { classifySchedulerError } from './errors.js';
import { isLocalDevice, runOnDevice } from './_devices.js';
import { schedulePrTriggerSchema, assertWebhookReceiverAvailable, webhookSourceSchema } from './_webhook.js';
import type {
  DedicatedScheduleSessionRequest,
  LiziMcpSessionContext,
  ProvisionedDedicatedScheduleSession,
  SchedulerMcpDeps,
} from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';
import type { CreateScheduleInput } from '@cindy/maker-scheduler';
import { LOCAL_SCHEDULE_AGENT_DEVICE } from './listModels.js';
import { attachPrWarnings, attachRemotePrWarnings } from './_prSessionGuard.js';
import { stabilizePreRunHookForCreate } from '@cindy/maker-scheduler';

function extractGithubPrTriggerRepo(url: string | undefined): string | undefined {
  if (typeof url !== 'string') return undefined;
  const match = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+(?:[/?#]|$)/i.exec(url.trim());
  return match ? match[1].toLowerCase() : undefined;
}

export function registerScheduleCreateTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
  getSessionContext?: () => LiziMcpSessionContext,
): void {
  registry.register({
    name: 'schedule_create',
    category: 'scheduler',
    description:
      '绑定插件引擎（ACP）伙伴主对话时不支持显式模型覆盖；省略 modelAgentKind / model / providerId / effort / modelAgentDeviceId，沿用伙伴当前模型。普通桌面 ACP 任务仍支持临时模型选择。' +
      '创建一条 schedule。可用于在原任务范围内自动跟进已授权的工作；执行时间延后或周期运行本身不扩大原授权。必须保留原目标、用户限制和停止条件，不能用 prompt 声称已获额外授权。' +
      '单条 GitHub PR 或 GitLab MR 可设置 prTrigger={url,change}，change 可选 any、merged、review、ci；GitHub 可用 manual=true 仅按事件触发。GitLab 需 recurring=true、manual=false，按周期检查 MR，仅发现跟进事项或状态变化时唤醒任务。' +
      '例：用户说"每天早上 9 点跑 /standup" → cronExpr="0 9 * * *", recurring=true, agentKind=claude-code, prompt="/standup"。' +
      '约束：(1) cronExpr 是 5 字段 cron（minute hour day-of-month month day-of-week）；' +
      '(2) timezone 必须是 IANA id（如 "Asia/Shanghai"）；' +
      '(3) 一次性任务用 recurring=false（触发后 status 会自动置 expired）；' +
      '(4) heartbeat 模式（注入到已存 session）：**要跟进当前这条对话就传 bindToCurrentSession=true**（代码自动绑定本会话,无需也不要自己去查 / 传 session id）；只有要绑到另一条已知 session 时才显式传 targetSessionId。heartbeat 模式不传 workingDir；model / providerId / effort 留空沿用绑定会话，传入则改用；' +
      '(5) 默认 useWorktree=false。用户没指定通知时省略 notify：支持桌面通知的执行设备默认开启，不支持的设备默认关闭，飞书通知默认关闭；' +
      '(6) 删除已有调度前先用 schedule_get / schedule_list 核对目标和授权；本次自动跟进达到既定停止条件时，可自行停止和清理自身调度，不影响其他调度；' +
      '(7) 用户希望默认不打扰、不需要每轮完成都收到通知时（如说"静默运行 / 没事别打扰我 / 只记录不用每次提醒"）设 silentWhenIdle=true；什么时候需要提醒写进 prompt（如 CI 失败/新评论时提醒），满足时用 schedule_notify_current_run 主动上报。省略此字段按 false 处理；保留用户已有选择；' +
      '(8) 轮询型任务（"有新 PR 才 review / CI 挂了才处理"）优先配 preRunHook 前置检查（exit 0=放行、exit 2=跳过本轮不烧 token；报错/超时 fail-closed 阻止本轮并记录失败）。**脚本一律经 schedule_set_pre_run_hook 创建/修改**（落盘路径、协议、自测由宿主代码统一保证），不要自己写脚本文件再手填 preRunHook.command——先调它拿 command 再来创建，或创建后传 scheduleId 让它直接挂载；' +
      '(9) 既有工作流程中的自动跟进，沿用该流程明确的频率、执行引擎、静默与通知默认值；用户在线也不需要为这些默认值另行确认。用户主动新建独立任务时，若关键实体或会实质改变目标的参数缺失，先询问，不盲猜；用户已明确说明或已有流程定义的参数不重复问。' +
      '(10) **仅运行脚本模式（零 token）**：executionMode="script" 时不启动 agent，宿主直接执行 scriptConfig.command（cwd=workingDir，必填本地项目目录）；脚本经 stdout/stdin 的 cindy-script/1 JSONL 协议回调宿主受限能力，能力按 scriptConfig.capabilities 白名单授予（默认全拒）。script 模式不需要 prompt（可省），不支持 useWorktree / persistentSession。单任务跟进应传 bindToCurrentSession=true 或 targetSessionId：它是脚本的生命周期绑定及唯一投递目标，普通目标归档后会像用户发消息一样恢复原任务，完成后保持激活；目标删除或不存在时自动暂停，恢复任务不会自动恢复已暂停的调度。未绑定脚本保留独立任务语义。与 preRunHook 的分工：preRunHook 只是"要不要跑"的闸门，script 模式是"任务本体就是脚本"。' +
      '(11) 在另一台电脑上创建：传 device=那台电脑的 deviceId（同账号、在线、已开启远程控制）。workingDir 必须是那台电脑上已存在的目录，或省略。model / providerId 用 schedule_list_models 的 agentDeviceId=同一台电脑 得到的目录，不要用本机来源 id。不能 bindToCurrentSession。创建回执若是 REMOTE_RESULT_UNKNOWN 或 REMOTE_TIMEOUT，先 schedule_list / schedule_get 确认没有重复再建，不要盲重试。若要迁移已有任务，先 schedule_get 读取源定义，在目标电脑创建并 schedule_get 回读确认后再暂停源任务；创建或暂停回执不明时先查询状态，不要盲目重试。' +
      '(12) **原生独立专属任务绑定（dedicatedSession）**：需要把新自动化解耦到一条全新独立任务（如多 PR 并行跟进、/goal 中独立跟进）时，传 dedicatedSession={title,useWorktree:"auto"}（插件等无当前会话上下文的调用方须同时传 sourceSessionId）。宿主原子新建空任务并按需建托管 worktree（零 LLM token、沿用来源任务权限档不提权），直接将调度绑定到该任务；调度创建失败时自动回滚新任务与 worktree。' +
      '(13) **运行方式（lifecycle）**：默认 oneshot（跑完即止，既有行为）。需要常驻进程（如长连接监听、持续盯梢）时传 lifecycle="resident"，宿主保持一个执行体常驻并定时心跳，异常自动重启、超限熔断；可用 residentConfig 调 ' +
      RESIDENT_CONFIG_KEYS_TEXT +
      '（均可省，默认 ' +
      RESIDENT_CONFIG_DEFAULTS_TEXT +
      '）。约束：必须 executionMode="script" 且传 scriptConfig.command、workingDir 为本地项目目录，不能配 preRunHook，不能 remote（device），cronExpr 只决定何时拉起不决定频次。' +
      '适用：持续盯目录/队列、保持长连接、需要跨事件保留内存状态。不适用：必须在本机 Cindy 不在时也继续跑的负载（执行体随宿主退出）——改用系统级常驻，那时本工具管不了。' +
      '脚本写法要点：事件循环读 stdin 逐条处理 event 帧、处理后回 event_result；心跳由宿主客户端负责，脚本不必自己发；状态与通知走协议能力帧。遇到常驻需求优先用它，不要先让用户去配系统级常驻。',
    inputShape: {
      name: z.string().min(1).describe('展示名（GUI / 通知里出现）'),
      prompt: z
        .string()
        .optional()
        .describe('触发时发给 agent 的第一条 user message。agent 模式必填（缺失报 INVALID_PARAMS）；executionMode="script" 时可省略'),
      executionMode: z
        .enum(EXECUTION_MODE)
        .optional()
        .describe('执行方式：agent（默认，起 agent 会话跑 prompt）/ script（仅运行脚本，零 token，任务本体是 scriptConfig.command）'),
      lifecycle: z
        .enum(SCHEDULE_LIFECYCLE)
        .optional()
        .describe(
          '运行方式：oneshot（默认，每次触发跑一轮即结束）/ resident（持续运行：脚本常驻不退出，宿主按心跳判定存活，事件逐条投递）。' +
            'resident 强制 executionMode="script"、必须给 workingDir（项目工作区）与 script、不允许 preRunHook；webhookTrigger 的批次触发省略 cronExpr。' +
            '脚本须实现常驻协议的 ready / heartbeat / event / event_result / stop 帧；stop 之后放掉执行体。',
        ),
      residentConfig: z
        .object(residentConfigInputSchema)
        .optional()
        .describe(
          '持续运行阈值，仅 lifecycle="resident" 生效；省略即全部用默认值（' +
            RESIDENT_CONFIG_DEFAULTS_TEXT +
            '）。' +
            '约束：heartbeatTimeoutMs ≥ heartbeatIntervalMs；startTimeoutMs ≤ eventHardCapMs。',
        ),
      scriptConfig: z
        .object({
          command: z
            .string()
            .min(1)
            .describe('经系统 shell 执行的命令（cwd=workingDir）。命令须实现 cindy-script/1 协议：stdout 只能输出 JSONL 协议帧（call / complete），调试输出走 stderr'),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('整轮脚本超时毫秒，可选；超时杀进程树、run 记 failed'),
          capabilities: z
            .array(z.enum(SCRIPT_CAPABILITY))
            .default([])
            .describe('能力白名单（默认全拒）：jira.read=jira.get/jira.search_jql；jira.comment=jira.add_comment；sessions.dispatch=创建/唤醒会话。只勾脚本真正要用的'),
        })
        .optional()
        .describe('executionMode="script" 时必填。仅在 script 模式下生效'),
      cronExpr: z
        .string()
        .min(1)
        .describe('5 字段 cron，例 "0 9 * * *"（每天 9 点）/ "*/15 * * * *"（每 15 分钟）/ "0 9 * * 1-5"（工作日 9 点）'),
      intervalMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('相对间隔毫秒。设置后优先于 cronExpr：首次触发为创建时间 + intervalMs，后续为上次完成 + intervalMs；cronExpr 仍用于展示/档位表达。例：每 10 分钟传 600000。'),
      timezone: z
        .string()
        .min(1)
        .describe('IANA 时区 id，例 "Asia/Shanghai" / "America/New_York"'),
      recurring: z
        .boolean()
        .describe('true=循环触发；false=触发一次后置 expired'),
      manual: z
        .boolean()
        .optional()
        .describe('true=不按时间自动触发（nextFireAt 为空），仍可立即运行；配合 webhookTrigger 即仅由事件触发。false 或省略=按 cronExpr / intervalMs 定时触发，可与 Webhook 并存。cronExpr / timezone 仍必填并保留，便于以后恢复定时；适用于 agent 和 script 执行方式。'),
      agentKind: z.enum(SCHEDULE_AGENT_KIND).describe('claude-code / codex / pi；acp = 插件提供的执行引擎(取 schedule_list_models 的 pluginEngines)'),
      modelAgentKind: z.enum(SCHEDULE_AGENT_KIND).optional().describe('显式模型选择的引擎；绑定普通桌面任务仅在下次执行时临时切换，结束后恢复原引擎与模型(支持内置与本机/远程插件引擎互切)。插件引擎：modelAgentKind 传 acp(新建任务时 agentKind 也传 acp)，providerId 传 pluginEngines[].providerId，model 传其 models[].id(default = 由引擎自己选)；若使用另一台电脑的插件引擎同时传对应 agentDeviceId / modelAgentDeviceId；支持每次新建任务(可用 worktree)或绑定普通桌面任务，不支持持续会话与脚本模式'),
      fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional().describe('模型速度：false 标准、true 快速、ultrafast 超快；按所选模型支持的档位执行'),
      modelAgentDeviceId: z.string().optional().describe('模型运行位置必须与所选模型来源配套：明确选择本机模型时也要传空字符串，不能省略后误用绑定任务的远程电脑；远程或分享供应商传其 agentDeviceId；空字符串=自动化所在电脑（schedule_list_models 的 local 在此须转为空字符串），省略=沿用绑定任务，首次新建则用 agentDeviceId 默认位置。远程选择须同时传 modelAgentKind、model、providerId；绑定任务或持续模式显式选择本机也须传 modelAgentKind 和 model；工作目录和工具仍属于自动化所在电脑'),
      kind: z
        .literal('cron')
        .default('cron')
        .describe('调度类型（当前只有 cron）'),
      model: z
        .string()
        .optional()
        .describe('agent model，例 "claude-sonnet-4-6" / "gpt-5"。heartbeat 模式留空沿用绑定会话'),
      providerId: z
        .string()
        .optional()
        .describe(
          '可选：显式指定模型来源(供应商)id，例 "anthropic" / "openai" / "xd"。' +
            '省略 → 走该 agent 原生默认来源（与不带本字段的旧行为字节级一致）。' +
            '只有要把任务钉在某个非原生来源（如 Anthropic 订阅档）时才传；heartbeat 模式留空则沿用绑定会话的来源。',
        ),
      agentDeviceId: z
        .string()
        .min(1)
        .optional()
        .describe(
          '可选：每次新建任务时 Agent 在哪里运行——同账号另一台电脑或分享来的供应商。取 schedule_list_models 返回的 locations[].agentDeviceId；省略或 "local" = 本机。' +
            '设了必须同时传 schedule_list_models 在该位置列出的 model（建议连同 providerId）。绑定已有任务（targetSessionId / bindToCurrentSession 且非 persistentSession）时运行位置跟随该任务，不能设。',
        ),
      effort: z
        .enum(EFFORT)
        .optional()
        .describe('codex effort 档位；非白名单值会被 INVALID_ARGS 拦下。heartbeat 模式留空沿用绑定会话'),
      modelGroup: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('可选：自定义路由 / 模型组 id，取 schedule_list_models 返回的 customRoutes[].id（或 mergedProviderRoutes[].id）。当用户提及路由名/用途或未指定具体模型且存在匹配的自定义路由时，优先按 customRoutes[].name 与 note 选用；设了时每次新建任务（含带 sessions.dispatch 的脚本自动化新建任务）按路由规则选源并持续托管（发到已有任务时按那个任务自己的模式）；同时传的 model / providerId 是路由里都用不了时沿用的模型。'),
      workingDir: z
        .string()
        .optional()
        .describe('agent 工作目录（绝对路径）。heartbeat 模式忽略此字段'),
      useWorktree: z
        .boolean()
        .default(false)
        .describe('true 时给本次触发开 ephemeral git worktree；session.close 时自动清'),
      targetSessionId: z
        .string()
        .optional()
        .describe('heartbeat 模式：把 prompt 注入到已存 session（id 必须存在且 status=active）。跟进**当前对话**请改用 bindToCurrentSession,不要自己查 / 抄 session id。'),
      bindToCurrentSession: z
        .boolean()
        .optional()
        .describe('true → 由代码把 targetSessionId 自动绑定为**当前调用方会话**(跟进"这条对话"的标准用法)。设了它就别再传 targetSessionId,也无需调 get_current_session_id —— 避免 agent 复用上下文里过期的 session id 绑错会话。无法识别当前会话时本工具报错而非绑错。'),
      dedicatedSession: z
        .strictObject({
          sourceSessionId: z
            .string()
            .min(1)
            .optional()
            .describe('来源任务 id：继承其项目归属、工作目录、默认执行路由和权限档（绝不提权）。Agent 任务内调用可省略（自动取当前任务，且不可填其它任务 id）；插件等无当前任务上下文的调用方必填'),
          title: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe('新建专属任务的展示标题；省略时回退为调度 name'),
          useWorktree: z
            .union([z.boolean(), z.literal('auto')])
            .optional()
            .describe('默认 "auto"：来源目录在 git 仓库内时自动创建隔离托管 worktree（失败硬报 WORKTREE_UNAVAILABLE），非 git 目录或对话任务直接建专属任务；true=严格要求 git worktree；false=不建 worktree'),
          workingDir: z
            .string()
            .min(1)
            .optional()
            .describe('可选：覆盖新专属任务的工作目录（本机绝对路径）'),
          baseRef: z
            .string()
            .min(1)
            .optional()
            .describe('可选：worktree 显式基线分支/引用（仅 useWorktree 不为 false 时可用）'),
        })
        .optional()
        .describe('原子新建一条独立专属任务并直接把本调度绑定过去（不耗 LLM token、不额外跑一轮建任务对话）。与 targetSessionId / bindToCurrentSession / persistentSession / executionMode="script" / 远程 device / agentDeviceId 互斥。'),
      persistentSession: z
        .boolean()
        .optional()
        .describe('true → 第一次 fire 后自动把新建 session 的 id 回写到 targetSessionId,后续 fire 持续在同一 session 中运行（拥有完整上下文）。默认 false。'),
      silentWhenIdle: z
        .boolean()
        .optional()
        .describe('静默运行:true → 成功 run 默认不通知、不产生未读红点;任务 prompt 可自行说明哪些条件需要提醒,agent 满足条件时调用 schedule_notify_current_run 主动上报。失败轮仍会通知。省略时默认 false。'),
      preRunPlugin: z
        .object({
          pluginId: z.string().min(1).max(512),
          onFailure: z.enum(['allow', 'skip', 'block']),
        })
        .nullable()
        .optional()
        .describe('插件前置检查：每次触发先问用户选定的插件要不要运行（插件只能放行、跳过本次或停止，不能替用户批准）。pluginId 用 ghost_list 返回的插件 id；插件必须已启用、声明了「自动化运行前检查」且用户已在安装/更新确认里允许。onFailure = 插件没回应、出错或不可用时：allow 照常运行 / skip 跳过本次 / block 停止并记为失败。可与 preRunHook 并存（先问插件再跑脚本）。'),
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
            .optional()
            .describe('事件触发次数熔断上限（1–1000）。累计经事件派发满该次数后自动暂停任务，避免无休止来回对话；恢复任务后重新计数。省略 = 不限'),
        })
        .nullable()
        .optional()
        .describe('Webhook / 事件触发：外部事件到达时运行本任务（事件只作门铃，内容以不可信元数据传入）。manual=false 时与定时条件并存，manual=true 时只由事件触发；不能用于定时的一次性任务（recurring=false 且 manual=false）。普通 Webhook / GitHub App 两轮至少间隔 5 分钟，插件事件来源两轮至少间隔 15 秒；可设 maxRuns 在累计派发满 N 轮后自动暂停熔断。GitHub App 用 source={preset:"github-app",repositories:["owner/repository"]}，复用目标电脑在 GitHub 插件中的账号连接与仓库授权，无需任务地址或密钥。其他发送方创建后用 schedule_get 读 webhookStatus 取接收地址；签名密钥只能由用户在任务详情设置，工具拿不到。支持已登录且有接收服务的目标电脑。'),
      preRunHook: z
        .object({
          command: z
            .string()
            .min(1)
            .describe('经系统 shell 执行的命令（cwd=任务工作目录）。exit 0 放行本轮；exit 2 跳过本轮（不启动 agent、零 token，run 记 skipped）；其它异常/超时阻止本轮并将 run 记 failed。Windows 写显式解释器（node x.mjs）。'),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('超时毫秒，可选；未配置则不限时（脚本卡死会阻塞该轮触发）；超时会阻止本轮并将 run 记 failed'),
        })
        .optional()
        .describe('前置检查脚本（Pre-run Hook）。轮询型任务用它把"要不要跑"判断放到脚本里，空转轮次直接跳过不烧 token。建议流程：先写脚本→自测 exit code→再挂到任务上。'),
      notify: z
        .object({
          desktop: z.boolean().optional().describe('是否发送桌面通知。仅在用户明确设置时填写；执行设备不支持时显式传 true 会拒绝创建'),
          feishu: z.boolean().optional().describe('完成时发飞书消息，省略默认关闭'),
        })
        .optional()
        .describe('通知开关。省略时由执行设备的能力决定默认值'),
      groupDelivery: z
        .strictObject({
          groupId: z.string().uuid().describe('目标 Cindy 群聊 ID（UUID，可先用 cindy_helper list_groups 查询）'),
          threadRootId: z.string().uuid().optional().describe('可选：目标群内话题根消息 ID（UUID）；省略则发到主群时间线'),
          sender: z
            .enum(['assistant', 'bot'])
            .optional()
            .describe('群内发送身份：assistant=群里 @Cindy，bot=已入群伙伴（伙伴会话里省略时默认 bot 并取当前伙伴，否则默认 assistant）'),
          botId: z.string().min(1).max(128).optional().describe('sender=bot 时的伙伴 ID；伙伴会话内省略时自动取当前伙伴'),
          groupName: z.string().min(1).max(128).optional().describe('可选：目标群名称（仅用于离线展示）'),
        })
        .nullable()
        .optional()
        .describe('可选：将自动化结果自动投递到指定 Cindy 群聊（以群 @Cindy 或已入群伙伴身份发，不借用人类账号）。绑定在群内会话上时即使省略也会自动识别回投原群。'),
      expireAt: z
        .number()
        .int()
        .optional()
        .describe('Unix ms 截止时间戳（可选）；到期后不再自动触发，已开始的运行继续完成'),
      device: z
        .string()
        .min(1)
        .optional()
        .describe('local（默认，本机）或要存放这条自动化的电脑 deviceId。闹钟保存在那台电脑上，对方关机则不会触发。workingDir 必须是那台电脑上已存在的目录，或省略。'),
    },
    handler: async (args) => {
      const { bindToCurrentSession, dedicatedSession, device, ...rest } = args as Omit<CreateScheduleInput, 'notify'> & {
        notify?: Partial<CreateScheduleInput['notify']>;
        bindToCurrentSession?: boolean;
        dedicatedSession?: Pick<DedicatedScheduleSessionRequest, 'title' | 'useWorktree' | 'workingDir' | 'baseRef'> & {
          sourceSessionId?: string;
        };
        device?: string;
      };
      if (rest.groupDelivery) {
        try {
          rest.groupDelivery = await resolveGroupDeliveryInput(rest.groupDelivery, deps, getSessionContext?.());
        } catch (err) {
          return buildJsonResult({ ok: false, ...classifySchedulerError(err) }, true);
        }
      }
      if (!isLocalDevice(device)) {
        try {
        if (bindToCurrentSession) {
          throw new Error('invalid request: 在其它电脑上创建不能绑定当前会话');
        }
        if (dedicatedSession) {
          throw new Error('invalid request: 在其它电脑上创建暂不支持 dedicatedSession');
        }
        let input = rest;
        if (input.agentDeviceId === LOCAL_SCHEDULE_AGENT_DEVICE) {
          const { agentDeviceId: _local, ...localInput } = input;
          input = localInput;
        }
        if (input.targetSessionId?.includes('::')) {
          const split = input.targetSessionId.indexOf('::');
          const owner = input.targetSessionId.slice(0, split);
          const localId = input.targetSessionId.slice(split + 2);
          if (owner !== device || !localId || localId.includes('::')) {
            throw new Error('invalid request: targetSessionId 必须是目标电脑上的任务');
          }
          input = { ...input, targetSessionId: localId };
        }
        if ((input.executionMode ?? 'agent') === 'script') {
          if (!input.scriptConfig?.command?.trim() || !(input.workingDir ?? '').trim()) {
            throw new Error('invalid request: executionMode="script" 需要 scriptConfig.command 和目标电脑上已存在的 workingDir');
          }
          input = { ...input, prompt: input.prompt ?? '', workspaceKind: 'project' };
        } else if (!input.prompt?.trim()) {
          throw new Error('invalid request: prompt 不能为空(agent 模式必填)');
        }
        {
          const admission = resolveResidentAdmission({
            lifecycle: input.lifecycle,
            residentConfig: input.residentConfig,
            executionMode: input.executionMode,
            workingDir: input.workingDir,
            preRunHook: input.preRunHook?.command,
            script: input.scriptConfig?.command,
          });
          input = {
            ...input,
            lifecycle: admission.lifecycle,
            residentConfig: admission.residentConfig,
          };
        }
        if (input.intervalMs !== undefined) assertCronAndTimezoneValid(input.cronExpr, input.timezone);
        return runOnDevice(deps, device, async () => {
          throw new Error('invalid device: remote create must not use the local scheduler');
        }, {
          op: 'create',
          args: [input],
          map: (data) => attachRemotePrWarnings(deps, device!, data),
        });
        } catch (err) {
          const classified = classifySchedulerError(err);
          return buildJsonResult({ ok: false, ...classified }, true);
        }
      }
      return withScheduler(deps, async (scheduler) => {
        let input: CreateScheduleInput = {
          ...rest,
          notify: {
            desktop: rest.notify?.desktop ?? (deps.supportsScheduleDesktopNotification !== false),
            feishu: rest.notify?.feishu ?? false,
          },
        };
        if (input.webhookTrigger) assertWebhookReceiverAvailable(deps, input.webhookTrigger);
        if (input.agentDeviceId === LOCAL_SCHEDULE_AGENT_DEVICE) {
          const { agentDeviceId: _local, ...localInput } = input;
          input = localInput;
        }
        if (input.agentDeviceId && (bindToCurrentSession || input.targetSessionId) && !input.persistentSession) {
          throw new Error('invalid request: 绑定已有任务时运行位置跟随该任务，不能设 agentDeviceId');
        }
        if (dedicatedSession) {
          if (bindToCurrentSession || input.targetSessionId) {
            throw new Error('invalid request: dedicatedSession 不能与 bindToCurrentSession / targetSessionId 同时使用');
          }
          if (input.persistentSession) {
            throw new Error('invalid request: dedicatedSession 不能与 persistentSession 同时使用');
          }
          if ((input.executionMode ?? 'agent') === 'script') {
            throw new Error('invalid request: script 模式不支持 dedicatedSession');
          }
          if (input.agentDeviceId) {
            throw new Error('invalid request: dedicatedSession 继承来源任务的运行位置，不能同时设 agentDeviceId');
          }
          if (input.useWorktree) {
            throw new Error('invalid request: dedicatedSession 已负责独立工作区，不能同时设顶层 useWorktree=true');
          }
          if (dedicatedSession.baseRef && dedicatedSession.useWorktree === false) {
            throw new Error('invalid request: dedicatedSession.baseRef 不能与 useWorktree=false 同时使用');
          }
        }
        if ((input.executionMode ?? 'agent') === 'script') {
          if (!input.scriptConfig?.command?.trim()) {
            throw new Error('invalid request: executionMode="script" 需要 scriptConfig.command');
          }
          if (!(input.workingDir ?? '').trim()) {
            throw new Error('invalid request: executionMode="script" 需要 workingDir(本地项目绝对路径)');
          }
          if (input.useWorktree || input.persistentSession) {
            throw new Error(
              'invalid request: script 模式不支持 useWorktree / persistentSession',
            );
          }
          input = { ...input, workspaceKind: 'project' };
        } else if (!input.prompt?.trim()) {
          throw new Error('invalid request: prompt 不能为空(agent 模式必填)');
        }
        {
          const admission = resolveResidentAdmission({
            lifecycle: input.lifecycle,
            residentConfig: input.residentConfig,
            executionMode: input.executionMode,
            workingDir: input.workingDir,
            preRunHook: input.preRunHook?.command,
            script: input.scriptConfig?.command,
          });
          input = {
            ...input,
            lifecycle: admission.lifecycle,
            residentConfig: admission.residentConfig,
          };
        }
        if (input.intervalMs !== undefined || dedicatedSession) {
          assertCronAndTimezoneValid(input.cronExpr, input.timezone);
        }
        if (input.preRunHook?.command?.trim() && !deps.hookScript?.stabilizeCommand) {
          throw new Error(
            'invalid request: 当前 host 未提供 pre-run hook 路径稳定化服务，拒绝持久化可能随 cwd 漂移的脚本命令',
          );
        }
        if (bindToCurrentSession) {
          const sessionId = getSessionContext?.().sessionId;
          if (!sessionId) {
            throw new Error(
              'invalid request: bindToCurrentSession 无法解析当前会话(没有可用的 session 上下文);如确需绑定,请改用显式 targetSessionId',
            );
          }
          input = { ...input, targetSessionId: sessionId };
        }
        let provisioned: ProvisionedDedicatedScheduleSession | undefined;
        if (dedicatedSession) {
          const callerSessionId = getSessionContext?.().sessionId;
          let sourceSessionId: string;
          if (callerSessionId) {
            if (dedicatedSession.sourceSessionId && dedicatedSession.sourceSessionId !== callerSessionId) {
              throw new Error(
                'invalid request: dedicatedSession.sourceSessionId 必须与当前会话一致或省略',
              );
            }
            sourceSessionId = callerSessionId;
          } else {
            const explicit = dedicatedSession.sourceSessionId?.trim();
            if (!explicit) {
              throw new Error(
                'invalid request: 无当前会话上下文时 dedicatedSession 必须提供 sourceSessionId',
              );
            }
            sourceSessionId = explicit;
          }
          if (!deps.provisionDedicatedSession) {
            throw new Error(
              '[UNSUPPORTED_CAPABILITY] 当前运行环境不支持 schedule_create 的 dedicatedSession',
            );
          }
          const scheduleModelGroup = input.modelGroup?.trim() || undefined;
          const scheduleModelRoute = scheduleModelGroup
            ? {
                ...(input.modelAgentKind
                  ? { agentKind: input.modelAgentKind }
                  : input.agentKind
                    ? { agentKind: input.agentKind }
                    : {}),
                ...(input.model?.trim() ? { model: input.model.trim() } : {}),
                ...(input.providerId?.trim() ? { providerId: input.providerId.trim() } : {}),
                ...(input.effort ? { effort: input.effort } : {}),
                ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
                ...(input.modelAgentDeviceId !== undefined ? { agentDeviceId: input.modelAgentDeviceId } : {}),
                ...(input.primaryHostKey?.trim() ? { localOnly: true } : {}),
              }
            : undefined;
          const expectedRepo = !dedicatedSession.workingDir
            ? extractGithubPrTriggerRepo(input.prTrigger?.url)
            : undefined;
          provisioned = await deps.provisionDedicatedSession({
            sourceSessionId,
            title: dedicatedSession.title?.trim() || input.name,
            useWorktree: dedicatedSession.useWorktree ?? 'auto',
            ...(dedicatedSession.workingDir ? { workingDir: dedicatedSession.workingDir } : {}),
            ...(dedicatedSession.baseRef ? { baseRef: dedicatedSession.baseRef } : {}),
            ...(expectedRepo ? { expectedRepo } : {}),
            ...(scheduleModelGroup ? { modelGroup: scheduleModelGroup, modelRoute: scheduleModelRoute } : {}),
          });
          const { workingDir: _ignoredDir, ...withoutDir } = input;
          input = { ...withoutDir, useWorktree: false, targetSessionId: provisioned.sessionId };
        }
        const authorizeDelivery = getSessionContext ? deps.captureFeishuDeliveryOwner?.(getSessionContext()) : undefined;
        const authorizeGroupDelivery = getSessionContext
          ? deps.captureCindyGroupDeliveryOwner?.(getSessionContext())
          : undefined;
        let created;
        try {
          if (input.preRunHook?.command?.trim()) {
            input = await stabilizePreRunHookForCreate(input, {
              resolveSessionWorkDir:
                deps.hookScript!.resolveSessionWorkDir ?? (async () => undefined),
              stabilizeCommand: deps.hookScript!.stabilizeCommand!,
            });
          }
          const caller = getSessionContext?.().sessionId;
          if (caller && deps.getSessionProject && !input.targetSessionId && input.workingDir && input.workspaceKind !== 'dialogue') {
            const source = await deps.getSessionProject(caller);
            if (!source.remoteHostId && source.projectDir) input = { ...input, inheritedProjectDir: source.projectDir };
          }
          created = await (caller && input.targetSessionId === caller && deps.withReplyOrigin
            ? deps.withReplyOrigin(caller, () => scheduler.create(input))
            : scheduler.create(input));
        } catch (err) {
          if (provisioned) {
            await provisioned.rollback().catch(() => undefined);
          }
          throw err;
        }
        if (provisioned?.commit) {
          await provisioned.commit();
        }
        await authorizeDelivery?.(created);
        const groupAuthorization = await authorizeGroupDelivery?.(created);
        const saved = await attachPrWarnings(scheduler, created);
        const withWarning = groupAuthorization === 'confirm' || (created.groupDelivery && !groupAuthorization)
          ? { ...saved, groupNeedsConfirmation: true, groupDeliveryNotice: '计划已创建，发到群聊前仍需确认。请在执行电脑的自动化列表打开此计划，核对群和发送身份。' }
          : saved;
        if (!provisioned) return withWarning;
        return {
          ...withWarning,
          dedicatedSession: {
            sessionId: provisioned.sessionId,
            title: provisioned.title,
            ...(provisioned.worktreeStatus ? { worktreeStatus: provisioned.worktreeStatus } : {}),
            ...(provisioned.worktreePath !== undefined ? { worktreePath: provisioned.worktreePath } : {}),
          },
        };
      });
    },
  });
}
