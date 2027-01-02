import {
  isOrcaWorkerVendorOptions, ORCA_WORKER_USER_QUESTION_HINT, ORCA_WORKER_USER_QUESTION_NOT_ALLOWED,
} from '@cindy/maker-shared/session-identity';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { taskModelOptions } from './xdt-helper/taskModelOptions.js';
import { InvalidArgsFeedback } from './shared/invalidArgs.js';
import { registerListAvailableModelsTool, type ListAvailableModelsDeps } from './xdt-helper/list_available_models.js';
import { registerPiRuntimeTools, type PiRuntimeCallbacks } from './xdt-helper/pi_runtime.js';
import {
  registerAiVirtualDisplayTools,
  type AiVirtualDisplayToolCallbacks,
} from './xdt-helper/ai_virtual_display.js';
import { registerSessionToolCatalogTools, type SessionToolCatalogCallbacks } from './xdt-helper/session_tool_catalog.js';
import { registerTerminalTools, type TerminalToolCallbacks } from './xdt-helper/terminal.js';
import { registerFileTools, type FileToolCallbacks } from './xdt-helper/files.js';
import { registerStorageTools, type StorageToolCallbacks } from './xdt-helper/storage.js';
import { registerHostServiceTools, type HostServicesToolCallbacks } from './xdt-helper/host_services.js';
import { registerHostDiagnosticsTools, type HostDiagnosticsToolCallbacks } from './xdt-helper/host_diagnostics.js';
import { createControlReader } from './xdt-helper/control-catalog.js';
import { registerAppModelsTools, type AppModelsCallbacks } from './xdt-helper/app_models.js';
import { registerProviderReadTools, type ProviderReadCallbacks } from './xdt-helper/provider_reads.js';
import { registerProviderSharingTools, type ProviderSharingCallbacks } from './xdt-helper/provider_sharing.js';
import { registerProviderSettingsTools, type ProviderSettingsCallbacks } from './xdt-helper/provider_settings.js';
import { registerSubscriptionUsageTools, type SubscriptionUsageCallbacks } from './xdt-helper/subscription_usage.js';
import { registerAppSettingsTools, type AppSettingsCallbacks } from './xdt-helper/app_settings.js';
import { registerThemePackageTool, type ThemePackageCallbacks } from './xdt-helper/theme_packages.js';
import { registerGithubTools, type GithubToolCallbacks } from './xdt-helper/github.js';
import { registerMcpSetupTool, type McpSetupCallback } from './xdt-helper/mcp_setup.js';
import { registerSharedTaskProgressTool, registerSharedTaskTools, type SharedTaskToolCallback } from './xdt-helper/shared_task.js';
import { registerSessionTagTools, type SessionTagsCallback } from './xdt-helper/session_tags.js';
import { GROUP_MESSAGE_GUIDE } from './xdt-helper/group-message-guidance.js';
import { registerGroupChatTools, type GroupChatToolCallbacks } from './xdt-helper/groups.js';

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { HostToolMcpServer, HostToolRuntime } from './host-tool-runtime.js';
import { registerListTeammatesTool } from './xdt-helper/list_teammates.js';
import { registerReadSessionAttachmentTool } from './xdt-helper/read_session_attachment.js';
import { registerDeleteSessionTool, type DeleteSessionCallback } from './xdt-helper/delete_session.js';
import { registerSessionHistoryTools, type SessionHistoryCallback } from './xdt-helper/session_history_control.js';
import { registerSessionShareTools, type SessionShareCallbacks } from './xdt-helper/session_share.js';
import { parseQualifiedSessionId, sessionDeliveryScope } from './xdt-helper/send_to_session.js';
import type { SendToSessionCreateDeduplicator } from './xdt-helper/sendToSessionCreateIdempotency.js';
import type { SendToSessionCreateBreaker } from './xdt-helper/sendToSessionCreateBreaker.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { registerGrokLoginTools, type GrokLoginCallbacks } from './xdt-helper/grok_login.js';
import { registerPhoneDiagnosticsTool, type PhoneDiagnosticsCallback } from './xdt-helper/phone_diagnostics.js';
import { INPUT_HANDOFF_TOOL_NAME, registerInputHandoffTool, type InputHandoffCallbacks } from './xdt-helper/input_handoff.js';
import { jsonObjectArg } from './json-object-arg.js';
import {
  registerAsyncQuestionTool,
  registerManageUserQuestionsTool,
  type ManageUserQuestionsCallback,
  supportsAsyncQuestionTool,
  type AskUserQuestionAsyncCallback,
} from './xdt-helper/ask_user_question_async.js';
import { stringArrayParam } from './xdt-helper/_array-param.js';

import { XdtHelperToolRegistry } from './lizi_xdtHelperToolRegistry.js';
import { registerCreateProjectTool, type CreateProjectCallback } from './xdt-helper/create_project.js';
import { registerMoveSessionTool, type MoveSessionCallback } from './xdt-helper/move_session.js';
import {
  registerListWorktreeSparseProfilesTool,
  type ListWorktreeSparseProfilesCallback,
} from './xdt-helper/list_worktree_sparse_profiles.js';
import {
  registerCreateTaskWorktreeTool,
  type CreateTaskWorktreeCallback,
} from './xdt-helper/create_task_worktree.js';
import {
  registerHibernateTaskWorktreeTool,
  type HibernateTaskWorktreeCallback,
} from './xdt-helper/hibernate_task_worktree.js';
import { registerProjectManagementTools, type ProjectManagementCallbacks } from './xdt-helper/project_management.js';
import {
  registerGetCapabilitiesTool,
  registerAppUpdateTools,
  registerGetCurrentSessionIdTool,
  registerSetCurrentSessionTitleTool,
  registerTurnNotificationTools,
  registerRenameSessionsTool,
  registerArchiveSessionsTool,
  registerUnarchiveSessionsTool,
  registerPinSessionsTools,
  registerSnoozeSessionsTool,
  registerSendToSessionTool,
  registerListWorkdirsTool,
  registerHistoryDevicesTool,
  registerListSessionsTool,
  registerListTasksTool,
  registerCompleteSessionsTool,
  registerOpenSessionTool,
  registerListSessionQueueTool,
  registerUpdateSessionQueuedMessageTool,
  registerSteerSessionQueuedMessageTool,
  registerMoveSessionQueuedMessageTool,
  registerHoldSessionQueuedMessageTool,
  registerReleaseSessionQueueHoldTool,
  registerCancelSessionQueuedMessageTool,
  registerSteerSessionTool,
  registerStopSessionTurnTool,
  registerGetSessionRuntimeTool,
  registerSetSessionRuntimeTool,
  registerGetSessionContextWindowTool,
  registerSetSessionContextWindowTool,
  registerGetChatHistoryTool,
  registerGetTaskDigestTool,
  registerListDispatchedTasksTool,
  registerSearchChatHistoryTool,
  registerSubmitGithubIssueTool,
  registerStartSkillLearningTool,
  registerSkillhubTools,
} from './xdt-helper/index.js';
import type { SubmitGithubIssueDeps } from './xdt-helper/submit_github_issue.js';
import type { AppUpdateCallbacks } from './xdt-helper/app_update.js';
import type { SkillhubAgentCallback } from './xdt-helper/skillhub.js';
import type { SetCurrentSessionTitleDeps } from './xdt-helper/set_current_session_title.js';
import type { TurnNotificationCallbacks } from './xdt-helper/turn_notification.js';
import type { RenameSessionsDeps } from './xdt-helper/rename_sessions.js';
import type { ArchiveSessionsDeps, PinSessionsDeps, SnoozeSessionsDeps } from './xdt-helper/archive_sessions.js';
import type { CompleteSessionsDeps } from './xdt-helper/complete_sessions.js';
import type { OpenSessionDeps } from './xdt-helper/open_session.js';
import { registerSessionImportTools, type SessionImportCallbacks } from './xdt-helper/session_import.js';
import { projectMembershipNote, type SendToRemoteSessionCallback, type SendToSessionCallback, type SendToSessionDeps } from './xdt-helper/send_to_session.js';
import type {
  AuthorizeSkillLearningCallback,
  StartSkillLearningCallback,
} from './xdt-helper/start_skill_learning.js';
import {
  registerBotSkillTools,
  type BotSkillCallbacks,
} from './xdt-helper/bot_skills.js';
import {
  registerTeammateProjectTools,
  type TeammateProjectsCallback,
} from './xdt-helper/teammate_projects.js';
import { BOT_DM_THREAD_TOOLS, registerBotDmThreadTools, type BotDmThreadCallbacks } from './xdt-helper/bot_dm_threads.js';
import { registerRemoteControlRequestTool, registerListMachinesTool, registerWakeMachineTool, type ListMachinesCallbacks } from './xdt-helper/list_machines.js';
import { registerTeammateHomeTools, type TeammateHomeCallbacks } from './xdt-helper/teammate_home.js';
import { registerWorkspaceMigrationTool, type WorkspaceMigrationCallbacks } from './xdt-helper/workspace_migration.js';
import {
  registerBotCapabilityTools,
  registerAppDefaultModelTools,
  withCindyGatedBotToolDescriptions,
  type BotCapabilityCallbacks,
} from './xdt-helper/bot_capabilities.js';
import { registerTeammateSkillReader } from './xdt-helper/teammate_skills.js';
import { resolveHistoryScope } from './xdt-helper/_history_scope.js';
import type { XdtHelperHistoryDeps } from './xdt-helper/_history_types.js';
import type { SessionQueueDeps } from './xdt-helper/list_session_queue.js';
import type { SessionControlDeps } from './xdt-helper/session_control.js';
import { registerControlSessionTool } from './xdt-helper/session_control.js';
import type { ControlResult, LiziMcpLogger } from './types.js';
import { createScopedSessionContextProxy, resolveLiziMcpSessionContext } from './session-context.js';
import { logToolResultErrorCode } from './tool-error-telemetry.js';
import { withToolCallAuthority, type ToolCallAuthorizer } from './tool-call-authority.js';
import { errorPayload, okPayload } from './xdt-helper/_payload.js';
import {
  registerCreateTeammateTool,
  type CreateTeammateCallbacks,
} from './xdt-helper/create_teammate.js';
import {
  registerTeammateManagementTools,
  TEAMMATE_MANAGEMENT_TOOL_NAMES,
  type TeammateManagementCallbacks,
} from './xdt-helper/teammate_management.js';

export type {
  ControlOkResult,
  ControlErrResult,
  ControlResult,
  ControlWorkerAgent,
  ControlWorkerEngine,
} from './types.js';

const HANDOFF_HINT = '登录、保密输入或扫码用 request_input_handoff；';
const GITHUB_HINT = 'github 类目用于定时追踪 PR/CI/评审变化、按 PR 查找任务及管理关联；查询不会建立任务关联。';

const listToolsDescription = (registry: Pick<XdtHelperToolRegistry, 'get' | 'list'>): string =>
  'Cindy 设置/控制入口：query 搜索壁纸、模型、伙伴、自动化、设备等；key 读单项说明；name 读已发现工具的参数。例：list_tools({query:"伙伴模型"})。' +
  `探索当前任务获准的 ${BRAND_NAME} 能力。` +
  (registry.get(INPUT_HANDOFF_TOOL_NAME) ? HANDOFF_HINT : '') +
  '提问用各自的提问工具；连接 Grok 在 auth 类目，插件账号用 cindy 的 connect_account；' +
  (registry.list().some(tool => tool.category === 'github') ? GITHUB_HINT : '') +
  '其它先不传 category 查看用途与本机/跨电脑范围，再按类目发现工具，用 call_tool 执行。';

const D_CALL_TOOL =
  '调用 list_tools 或 get_capabilities 为当前任务返回的具体工具；args 为 JSON 对象。查设置可先 list_tools({query:需求})。';

const taskDiscovery = (supportsRemote: boolean) =>
  `新建普通任务可用 list_tools({name:"send_to_session"})（${supportsRemote ? '可带 device 和 provider_device_id' : '仅本机新建，可带 provider_device_id'}）查看 create_options，每个 select 可与 message 合入 args。`;
const LIST_TOOLS_INPUT = {
  provider_device_id: z.string().trim().min(1).max(128).optional().describe('新建普通任务的供应商位置，省略为任务电脑本机。'),
  device: z.string().trim().min(1).max(128).optional().describe('查询新建普通任务的模型时指定目标电脑，省略为本机。仅支持跨电脑新建的宿主可指定其它电脑。'),
  query: z.string().trim().min(1).max(200).optional().describe('自然语言查 Cindy 控制能力，直接返回下一步调用。'),
  key: z.string().min(1).max(160).optional().describe('搜索返回的能力 key，读取具体说明。'),
  name: z.string().min(1).max(160).optional().describe('已发现工具名，只读返回完整参数 schema。'),
  category: z.string().optional().describe('要查看的类目；不传则取当前任务的可用类目概览。'),
};
const CALL_TOOL_INPUT = {
  name: z.string().describe('工具名,从 list_tools 获取(如 get_capabilities)'),
  args: jsonObjectArg('工具参数(JSON 对象)。不确定 schema 时可先传 {} 触发错误反馈。'),
};
const LIST_TOOLS_SCHEMA = z.object(LIST_TOOLS_INPUT);
const CALL_TOOL_SCHEMA = z.object(CALL_TOOL_INPUT);
const LIST_TOOLS_STRICT_JSON_SCHEMA = z.toJSONSchema(z.strictObject(LIST_TOOLS_INPUT)) as Tool['inputSchema'];
const CALL_TOOL_STRICT_JSON_SCHEMA = z.toJSONSchema(z.strictObject(CALL_TOOL_INPUT)) as Tool['inputSchema'];
const PI_LIST_TOOLS_JSON_SCHEMA = z.toJSONSchema(LIST_TOOLS_SCHEMA, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'];
const PI_CALL_TOOL_JSON_SCHEMA = z.toJSONSchema(CALL_TOOL_SCHEMA, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'];
const defaultEntryTools = (listToolsText: string): readonly Tool[] => [
  { name: 'list_tools', description: listToolsText, inputSchema: LIST_TOOLS_STRICT_JSON_SCHEMA },
  { name: 'call_tool', description: D_CALL_TOOL, inputSchema: CALL_TOOL_STRICT_JSON_SCHEMA },
];

const CATEGORY_ENUM = ['cindy', 'auth', 'control', 'history', 'feedback', 'handoff', 'skills', 'app_update', 'bots', 'github', 'settings', 'terminal', 'files', 'storage', 'discovery', 'usage', 'groups'] as const;

const describeHistoryCategory = (supportsRemote: boolean) => [
  '按话题查找跨渠道聊天，支持伙伴归属（teammate_id）、最近活动时间与真实来源；',
  '不要默认限制当前工作目录或创建日期。',
  'list_tasks 查看收件箱待处理 / 进行中 / 需关注 / 稍后处理视图及实时状态（可按 teammate_id 查指定伙伴' + (supportsRemote ? '，可跨电脑 device=all' : '') + '）；',
  'list_teammates 枚举伙伴及已保存的任务关系（含隐藏与暂停），list_sessions 包含隐藏任务并返回 hiddenAt。',
  '查询任务、工作目录、聊天记录、任务摘要与输入队列；',
  '任务结果附带可直接引用的 sessionUrl，已知 id 要链接用 get_task_digest。',
  '分析或跟进同事共享给你的任务，用 get_shared_task_progress 传入复制的完整任务链接，每次查询最新进展。',
  ...(supportsRemote ? ['伙伴目录、任务列表、搜索、读取聊天记录、任务摘要（get_task_digest）与输入队列（list_session_queue）可跨电脑（device 参数 / deviceId::sessionId）；'] : []),
  '任务附件（read_session_attachment）仅支持已有宿主授权的本机媒体和交接引用，历史文件路径与跨电脑附件返回 UNSUPPORTED_CAPABILITY，只返回分块字节和引用，不返回宿主路径。',
  '原生任务包导出（export_session）仅本机；插件按安装授权调用，Agent 运行时遵循自身权限流程；Agent 导出存到用户在设置 → 存储空间中设定的导出位置（不覆盖同名文件），未设定时由用户在原生保存对话框中选择位置，再返回最终路径，不接受 output_path。插件只收到本实例 attachment_ref。',
  '搜索还能查到主力电脑离线的伙伴的云端对话；',
  '其余本机。',
].join('');

const AUTH_HANDOFF_SENTENCE = '本机窗口登录、保密输入与截图扫码（request_input_handoff）；';

export const HELPER_CATEGORY_DESCRIPTIONS: Record<(typeof CATEGORY_ENUM)[number], string> = {
  cindy: [
    `${BRAND_NAME} 能力说明、界面操作帮助（get_capabilities scope=help）与当前任务信息；`,
    `get_capabilities({key:"self-management"}) 是管理自己的任务、定时任务、项目、伙伴的工具索引；`,
    `get_capabilities({key:"computer-use"}) 说明如何核实任务的桌面工具状态并定位自动操作电脑设置；`,
    `只读宿主诊断（get_plugin_runtime_status / read_host_logs）默认查本机，可传 device 查同账号在线电脑（插件运行态与脱敏主日志）。`,
  ].join(''),
  settings: [
    '管理 Cindy 的全局设置、默认模型与 API 供应商连接（添加、安全填写密钥、发现型号、测试连接），普通任务和伙伴共用。',
    '供应商分享成员管理可用 device 指定同账号已授权电脑；其它操作按工具说明作用于运行任务的本机。',
    '先查询当前值和可选项，再修改或恢复默认。',
    '密钥通过电脑或手机的加密代输入卡交给宿主。',
    'SSH 主机编辑使用 cindy_ssh。',
  ].join(''),
  auth: [
    AUTH_HANDOFF_SENTENCE,
    'MCP 设置表单（request_mcp_setup）；',
    'Grok 设备码登录、状态查询与取消（支持远程任务）。',
  ].join(''),
  control: [
    'request_phone_diagnostic_logs：向正在查看本任务、发来当前消息的同账号手机请求脱敏诊断日志，由手机用户确认。',
    'list_projects(device)、create_project、get_project_info、update_project_info 支持本机及同账号跨电脑：按名称分配目录、导入 GitHub/GitLab 仓库、读写名称/图标/多个项目目录/消息免打扰（目标 v9 起）；创建与目录授权走任务权限流程。',
    '管理任务与项目：当前任务的原生共享邀请/状态（create_shared_task_invitation / get_shared_task_state）在任务宿主执行，支持手机或同账号另一台电脑控制当前任务，不接受其他任务目标；',
    '置顶/取消置顶（pin_sessions / unpin_sessions）、归档/取消归档、收件箱完成（complete_sessions：普通任务归档，置顶或绑定自动化任务记已处理不归档）、稍后处理与取回（snooze_sessions：指定时间、无限期或立即取回）、在桌面窗口打开任务（open_session，支持本机及跨电脑任务）、删除（delete_session）、按消息分叉（fork_session）与检查点回退（rewind_session）支持本机与跨电脑（deviceId::sessionId），删除和回退逐次确认；',
    '排队消息控制（update/cancel/steer/move_session_queued_message）、插话（steer_session）、优雅停止（stop_session_turn）、运行控制（control_session：暂停/恢复/重试/压缩）、运行探针与运行设置（get_session_runtime / set_session_runtime，含权限档）支持本机与同账号跨电脑（deviceId::sessionId）；',
    '原生任务包导入（import_session）仅本机；插件按安装授权调用，Agent 运行时遵循自身权限流程；加密包与未指定目录的项目包交原生向导完成；',
    '大型 Git 仓库先用 list_worktree_sparse_profiles(repo_dir, device) 查询稀疏检出档位，按目录选择 sparse_profile。',
    '改名、移动、标签、当前轮次静默/恢复提醒（silence_current_turn / notify_current_turn）、给当前任务新建托管 worktree（create_task_worktree，可指定基线分支）与休眠空闲任务托管 worktree 检出目录（hibernate_task_worktree）、项目移除（remove_project）、从其他 AI 编程工具导入任务（scan_importable_sessions / import_sessions）仅本机。',
  ].join(''),
  github: [
    '读取 PR、CI、评审变化与详情，按 PR 查找关联任务，明确管理任务关联。',
    '本机与同账号跨电脑；',
    '查询不会关联任务或启动跟进。',
  ].join(''),
  history: describeHistoryCategory(true),
  terminal: '启动、列举、输入、续读和停止当前调用方的宿主终端与后台作业。仅执行电脑本机，作业独立于读取连接；SSH 工作区不在本机代跑远程命令。',
  files: '通过同一宿主文件服务访问真实任务工作目录或用户亲选的插件目录；读、写、列举、删除与有界监听。',
  storage: '插件自身 KV、私有文件、作品库、媒体与交接文件的统一调用接口；跨插件快照分享每次经宿主确认，仅同账号本机和同一组织范围。',
  discovery: '只读发现执行宿主实际提供的服务、本插件的批准事实与当前账号下的 Cindy 电脑列表（host_services、host_devices）；不开启远程控制，不安装、启停或撤销其他插件。',
  usage: '只读查询订阅额度、任务额度、已记录供应商用量与供应组状态。get_subscription_usage、供应商历史与组状态均可用 device 指定同账号已授权电脑，缺省本机；get_session_quota 按任务读取实际执行来源的额度，包含已授权的同账号电脑和供应商分享。插件需声明 usage 组。',
  feedback: `向 ${BRAND_NAME} 官方提交反馈。`,
  handoff: [
    '新任务使用 worktree 时，可先用 control/list_worktree_sparse_profiles 查询目标仓库，再按需指定 sparse_profile。',
    '用于跨任务发消息，或为独立业务工作流新建用户侧边栏可见的普通任务（只服务当前任务的临时检查、复核或子步骤优先用引擎原生 subagent，多 worker 协同用 cindy_orca）。',
    '发给已有任务前拿不准它在做什么或有没有排队时，先用 history/get_task_digest（有排队时再看 history/list_session_queue）；支持 delivery="queue"（默认，空闲立即执行、忙碌排队，入队回执可读时附带排队位置与其它排队消息）或 delivery="steer"（纠偏、改方向或补充当前依赖的关键信息时优先同轮插话，空闲自动启动、不支持或边界忙时安全回退排队）。',
    '新建普通任务默认在本机；宿主支持跨电脑新建时，可用 device 指定任务和文件所在电脑。',
    '新建可指定 title；',
    '本机省略 project_path 继承来源归属（来源不绑项目时按执行目录所在的已登记可见项目归属），传已有项目路径切换项目，传 null 创建不绑项目的任务。',
    '执行目录不隐式创建项目。',
    'provider_device_id 单独选择模型供应商位置（兼容 agent_device_id）；',
    '项目和模型先用同一 device 查询。',
  ].join(''),
  skills: [
    'Skill 的搜索、发布与学习。',
    '本机与 SkillHub。',
  ].join(''),
  app_update: [
    `检查与安装本机的 ${BRAND_NAME} 更新。`,
    `本机。`,
  ].join(''),
  bots: [
    '伙伴：发现伙伴（list_agents，返回主对话 session_id，发消息用 handoff 类的 send_to_session）与主力电脑（get_teammate_home / move_teammate_home）可跨电脑；',
    '创建（create_teammate）、删除（delete_teammate，支持本机与云端离线伙伴）、生命周期与云同步（control_teammate：暂停/恢复/重启/重试邀请/云同步开关/项目仓库）、',
    '本机工作区迁移（teammate_workspace_migration）、资料与模型/壁纸（manage_teammate_profile）、能力/技能/关联项目（manage_teammate_capabilities）、',
    '记忆（manage_teammate_memory）、音色（manage_teammate_voice）与消息平台渠道（manage_teammate_channels）。写删与高风险操作逐次确认。',
  ].join(''),
  groups: [
    GROUP_MESSAGE_GUIDE,
    '共用宿主云端群聊连接（群内任务可省略 group_id）。查普通任务、老对话或伙伴私聊记录请用 history。',
  ].join(''),
};

function helperLocalOnlyNotes(deps: XdtHelperMcpDeps): Partial<Record<(typeof CATEGORY_ENUM)[number], string>> {
  const note = (scope: string) => `【仅本机】当前宿主尚不支持作为发起端${scope}（其它电脑在线也一样）；重连或升级其它电脑均无效。`;
  return {
    ...(deps.hostDiagnostics?.crossDeviceAvailable === false ? { cindy: note('跨电脑查询宿主诊断') } : {}),
    ...(deps.projectManagement?.crossDeviceAvailable === false ? { control: note('跨电脑操作项目') } : {}),
    ...(!deps.sendToRemoteSession && !deps.sendToSharedTask ? { handoff: note('在其它电脑上新建任务或向其已有任务发消息') } : {}),
    ...(deps.history && !deps.history.remote ? { history: note('跨设备查询历史') } : {}),
    ...(deps.hostServices?.crossDeviceAvailable === false ? { discovery: note('发现其它电脑') } : {}),
  };
}

interface BotMessagingCallbacks {
  sendToUser?(params: { callerSessionId: string; message: string; idempotencyKey: string }): Promise<
    { ok: true; messageId: string; targetSessionId: string; delivered: boolean }
    | { ok: false; errorCode: string; message: string }>;
  listAgents?(params: { callerSessionId: string;
  }): Promise<
    | { ok: true; agents: unknown[]; unavailableDevices: unknown[] }
    | { ok: false; errorCode: string; message: string }>;
}

function cindyAvailableForSession(sessionCtx: XdtHelperMcpSessionCtx): boolean {
  const ctx = resolveLiziMcpSessionContext(sessionCtx);
  return !ctx.remoteHostId || ctx.agentKind === 'pi';
}

interface HelperSurfaceAllow {
  categories: ReadonlySet<string> | null;
  tools?: ReadonlySet<string>;
  excludedTools?: ReadonlySet<string>;
}

function toolAllowed(
  allow: HelperSurfaceAllow,
  tool: { name: string; category: string },
): boolean {
  if (allow.excludedTools?.has(tool.name)) return false;
  if (!allow.categories) return true;
  return allow.categories.has(tool.category) || allow.tools?.has(tool.name) === true;
}

function registerListToolsEntry(
  server: McpServer,
  shared: SharedXdtHelperBundle,
  sessionCtx: XdtHelperMcpSessionCtx,
  sendToSessionScope: string,
  localOnlyNotes: Partial<Record<string, string>>,
): void {
  const { registry, discoverySurface: allowedSurface, taskOptions } = shared.core;
  server.registerTool(
    'list_tools',
    {
      description: listToolsDescription(registry),
      inputSchema: LIST_TOOLS_SCHEMA,
    },
    async ({ category, query, key, name, device, provider_device_id }) => runWithXdtHelperSessionContext(sessionCtx, async () => {
      if ((device || provider_device_id) && name !== 'send_to_session' && category !== 'handoff')
        return errorPayload('INVALID_ARGS', 'device 和 provider_device_id 适用于 name=send_to_session 或 category=handoff。');
      const allowed = await allowedSurface();
      if ([query, key, name, category].filter(value => value !== undefined).length > 1)
        return errorPayload('INVALID_ARGS', 'query、key、name、category 只能选一种查询。');
      if (query || key) {
        const tool = registry.get('get_capabilities');
        if (!tool || !toolAllowed(allowed, tool)) return errorPayload('CAPABILITY_NOT_AVAILABLE', '当前任务不可查询控制目录。');
        return registry.call('get_capabilities', { scope: 'control', ...(category ? { category } : {}), ...(query ? { toolQuery: query } : { key }) });
      }
      if (name) {
        const tool = registry.get(name);
        if (!tool || tool.hidden || !toolAllowed(allowed, tool)) return errorPayload('CAPABILITY_NOT_AVAILABLE', '工具未注册或不属于当前任务。');
        return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, tool: {
          name: tool.name, ...(name === 'send_to_session' ? await taskOptions(device, provider_device_id) : {}),
          description: tool.description, inputSchema: shared.jsonSchemaFor(tool.name, tool.inputShape, false),
        } }) }] };
      }
      if (category) {
        const tools = withCindyGatedBotToolDescriptions(
          registry
            .list(category as (typeof CATEGORY_ENUM)[number])
            .filter((tool) => toolAllowed(allowed, tool)),
          cindyAvailableForSession(sessionCtx),
        );
        const options = tools.some(t => t.name === 'send_to_session') ? await taskOptions(device, provider_device_id) : {};
        if (tools.length === 0 && allowed.categories && !allowed.categories.has(category)) {
          return errorPayload('CAPABILITY_NOT_AVAILABLE', '这个类目不属于当前任务的能力面。');
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ok: true,
                category,
                tools: tools.map((t) => ({
                  name: t.name,
                  ...(t.name === 'send_to_session' ? options : {}),
                  description: t.description,
                  ...(t.category === 'settings' || t.category === 'bots' || t.category === 'skills' || t.category === 'auth' ? {
                    inputSchema: shared.jsonSchemaFor(t.name, registry.get(t.name)!.inputShape, false),
                  } : {}),
                })),
                hint: '调用具体工具用 call_tool({name, args})。',
              }),
            },
          ],
        };
      }
      const counts: Record<string, number> = {};
      const visibleTools = registry.list().filter((tool) => toolAllowed(allowed, tool));
      for (const t of visibleTools) {
        counts[t.category] = (counts[t.category] ?? 0) + 1;
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              ok: true,
              categories: registry.listCategories().filter((c) => (counts[c] ?? 0) > 0).map((c) => ({
                name: c,
                tool_count: counts[c] ?? 0,
                description: (c === 'handoff' ? `给已有任务发消息（含伙伴主对话，${sendToSessionScope}）。` : '') + (localOnlyNotes[c] ?? '') +
                  (c === 'history' && localOnlyNotes.history ? describeHistoryCategory(false)
                    : c === 'auth' && !registry.get(INPUT_HANDOFF_TOOL_NAME) ? HELPER_CATEGORY_DESCRIPTIONS.auth.replace(AUTH_HANDOFF_SENTENCE, '')
                    : HELPER_CATEGORY_DESCRIPTIONS[c]),
              })),
              hint: '用 list_tools({category}) 查看某类目下的工具列表',
            }),
          },
        ],
      };
    }),
  );
}

const EMPTY_CATEGORIES: ReadonlySet<string> = new Set();
const REMOTE_BOT_ONLY_CATEGORIES: ReadonlySet<string> = new Set(['auth', 'cindy', 'groups']);
const DEFAULT_LOCAL_CATEGORIES: ReadonlySet<string> = new Set(
  CATEGORY_ENUM.filter((category) => category !== 'bots'),
);
const DEFAULT_REMOTE_CATEGORIES: ReadonlySet<string> = new Set(
  CATEGORY_ENUM.filter((category) => category !== 'bots' && category !== 'terminal' && category !== 'app_update' && category !== 'settings' && category !== 'usage'),
);
const DEFAULT_LOCAL_NO_SESSION_ALLOW: HelperSurfaceAllow = { categories: DEFAULT_LOCAL_CATEGORIES };
const NONE_ALLOW: HelperSurfaceAllow = { categories: EMPTY_CATEGORIES };

function createXdtHelperCallHandler(
  registry: XdtHelperToolRegistry,
  telemetry: {
    logger?: LiziMcpLogger;
    getSessionId: () => string | undefined;
    getHostCaller: () => import('./types.js').LiziMcpSessionContext['hostCaller'];
    authorizeCall?: ToolCallAuthorizer;
  },
  allowedSurface: () => Promise<HelperSurfaceAllow>,
): HostToolRuntime['call'] {
  return async (name, args, signal) => {
    const allowed = await allowedSurface();
    const definition = registry.get(name);
    if (definition && !toolAllowed(allowed, definition)) {
      return errorPayload(
        'CAPABILITY_NOT_AVAILABLE',
        '这个工具不属于当前任务的能力面；请重新调用 list_tools。',
      );
    }
    const result = definition
      ? await withToolCallAuthority(
        telemetry.authorizeCall,
        { sessionId: telemetry.getSessionId(), server: 'cindy_helper', tool: name, args,
          ...(telemetry.getHostCaller() ? { caller: telemetry.getHostCaller() } : {}) },
        () => registry.call(name, args, signal),
      )
      : errorPayload('UNKNOWN_TOOL', 'Unknown helper tool.', {
          available: registry.list().filter((tool) => toolAllowed(allowed, tool)).map((tool) => tool.name),
        });
    logToolResultErrorCode({
      logger: telemetry.logger,
      server: 'cindy_helper',
      tool: name,
      result,
      sessionId: telemetry.getSessionId(),
    });
    return result;
  };
}

function registerCallToolEntry(
  server: McpServer,
  call: HostToolRuntime['call'],
): void {
  server.registerTool('call_tool', {
    description: D_CALL_TOOL,
    inputSchema: CALL_TOOL_SCHEMA,
  }, ({ name, args }, extra) => call(name, args, extra?.signal));
}

function registerBotMessagingEntries(
  registry: XdtHelperToolRegistry,
  deps: XdtHelperMcpDeps,
  sessionCtx: XdtHelperMcpSessionCtx,
): void {
  if (!deps.botMessaging) return;
  if (deps.botMessaging.sendToUser) registry.register({
    name: 'send_to_user', category: 'bots',
    description: 'From a group, send a private message to the account user in this same buddy’s main chat. Use when that user explicitly asks for a private reply. The host resolves the recipient; this does not call yourself, wake another model, or message an arbitrary group member. Other members’ group tool grants do not authorize this action. In the main private chat, reply normally. Reuse idempotency_key when retrying the same message. A saved receipt does not mean the user has read it.',
    inputShape: { message: z.string().trim().min(1).max(16000), idempotency_key: z.string().regex(/^[\w-]{8,100}$/) },
    handler: async ({ message, idempotency_key }) => {
      const callerSessionId = resolveLiziMcpSessionContext(sessionCtx).sessionId;
      if (!callerSessionId) return errorPayload('NOT_A_BOT_SESSION', '当前调用未绑定伙伴任务。');
      const result = await deps.botMessaging!.sendToUser!({ callerSessionId, message, idempotencyKey: idempotency_key });
      return result.ok ? okPayload({ action: 'send_to_user', message_id: result.messageId, session_id: result.targetSessionId,
        delivered: result.delivered, read: null }) : errorPayload(result.errorCode, result.message);
    },
  });
  if (deps.botMessaging.listAgents) registry.register({
    name: 'list_agents', category: 'bots',
    description: 'Discover buddies on this device and other authorized devices. To talk to one, pass its session_id (its main chat; deviceId::sessionId on another computer) to send_to_session. Device names distinguish namesakes; unavailableDevices explains incomplete discovery. Do not guess IDs or poll.',
    inputShape: {},
    handler: async () => {
      const callerSessionId = resolveLiziMcpSessionContext(sessionCtx).sessionId;
      if (!callerSessionId) return errorPayload('NOT_A_BOT_SESSION', 'An active Cindy task is required');
      const result = await deps.botMessaging!.listAgents!({ callerSessionId });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      return okPayload({
        ...result,
        hint: '若当前任务可用 send_to_session，将所选行的完整 session_id 原样传给 target_session_id（保留远端设备前缀），消息填入 message。' +
          '缺少 session_id 或工具不可用时停止投递，省略 target_session_id 会新建任务。' +
          '原生 SendMessage 的收件人请查原生 ListAgents，勿用本名单的 name 或 id 猜地址。',
      });
    },
  });
}

export type ControlDispatchOutcome =
  | {
      kind: 'session-dispatch';
      source: string;
      dispatched: true;
      wakeKind?: 'queued';
    }
  | {
      kind: 'session-dispatch';
      source: string;
      dispatched: false;
      reason: string;
      message: string;
      context: string;
    }
  | {
      kind: 'host-send';
      source: string;
      context: string;
      accepted: false;
      code: string;
      message: string;
    };

export interface XdtHelperMcpDeps {
  withInputAttempt?<T>(run: () => Promise<T>): Promise<T>;
  terminal?: TerminalToolCallbacks;
  files?: FileToolCallbacks;
  storage?: StorageToolCallbacks;
  hostServices?: HostServicesToolCallbacks;
  hostDiagnostics?: HostDiagnosticsToolCallbacks;
  subscriptionUsage?: SubscriptionUsageCallbacks;
  github?: GithubToolCallbacks;
  getSessionProject?: import('./xdt-helper/get_current_session_id.js').GetCurrentSessionIdDeps['getSessionProject'];
  logger?: LiziMcpLogger;
  appUpdate?: AppUpdateCallbacks;
  grokLogin?: GrokLoginCallbacks;
  inputHandoff?: InputHandoffCallbacks;
  phoneDiagnostics?: PhoneDiagnosticsCallback;
  resolveSurface?: (input: {
    sessionId: string;
  }) => Promise<'default' | 'bot' | 'bot-main' | 'restricted'>;
  authorizeCall?: ToolCallAuthorizer;
  runtimeCapabilities?: (
    context: import('./types.js').LiziMcpSessionContext,
    query: import('./xdt-helper/get_capabilities.js').RuntimeCapabilityQuery,
  ) => Promise<unknown>;
  productHelpDocs?: readonly import('./xdt-helper/get_capabilities.js').ProductHelpDoc[];
  history?: XdtHelperHistoryDeps;
  sessionQueue?: SessionQueueDeps;
  sessionControl?: Omit<SessionControlDeps, 'getSessionContext'>;
  turnNotification?: TurnNotificationCallbacks;
  sessionToolCatalog?: SessionToolCatalogCallbacks;
  sendToSession?: SendToSessionCallback;
  sendToSessionCreateDeduplicator?: SendToSessionCreateDeduplicator;
  sendToSessionCreateBreaker?: SendToSessionCreateBreaker;
  supportsFileHandoff?: boolean;
  sessionUrl?: (sessionId: string) => string;
  isLocalTaskDevice?: (device: string) => boolean;
  taskModelSnapshot?: (context: import('./types.js').LiziMcpSessionContext, device: string, provider: string) =>
    Promise<ControlResult<
      Extract<Awaited<ReturnType<ListAvailableModelsDeps['listAvailableModels']>>, { ok: true }> & {
        callerPluginProviderId?: string | null;
      },
      string
    >>;
  listAvailableModels?: ListAvailableModelsDeps['listAvailableModels'];
  sendToRemoteSession?: SendToRemoteSessionCallback;
  sendToSharedTask?: SendToSessionDeps['sendToSharedTask'];
  skillLearning?: StartSkillLearningCallback;
  skillhub?: SkillhubAgentCallback;
  authorizeSkillLearning?: AuthorizeSkillLearningCallback;
  createProject?: CreateProjectCallback;
  moveSession?: MoveSessionCallback;
  listWorktreeSparseProfiles?: ListWorktreeSparseProfilesCallback;
  createTaskWorktree?: CreateTaskWorktreeCallback;
  hibernateTaskWorktree?: HibernateTaskWorktreeCallback;
  sessionTags?: SessionTagsCallback;
  projectManagement?: ProjectManagementCallbacks;
  botMessaging?: BotMessagingCallbacks;
  botDmThreads?: BotDmThreadCallbacks;
  botProfiles?: CreateTeammateCallbacks;
  teammateManagement?: TeammateManagementCallbacks;
  botSkills?: BotSkillCallbacks;
  teammateProjects?: TeammateProjectsCallback;
  appSettings?: AppSettingsCallbacks;
  themePackages?: ThemePackageCallbacks;
  piRuntime?: PiRuntimeCallbacks;
  modelSettings?: AppModelsCallbacks;
  providerReads?: ProviderReadCallbacks;
  providerSharing?: ProviderSharingCallbacks;
  providerSettings?: ProviderSettingsCallbacks;
  appModels?: Pick<BotCapabilityCallbacks, 'models' | 'setDefaultModel'>;
  botCapabilities?: BotCapabilityCallbacks;
  teammateHome?: TeammateHomeCallbacks;
  workspaceMigration?: WorkspaceMigrationCallbacks;
  machines?: ListMachinesCallbacks;
  aiVirtualDisplay?: AiVirtualDisplayToolCallbacks;
  githubIssue?: SubmitGithubIssueDeps['submit'];
  mcpSetup?: McpSetupCallback;
  sharedTask?: SharedTaskToolCallback;
  setCurrentSessionTitle?: SetCurrentSessionTitleDeps['setCurrentSessionTitle'];
  askUserQuestionAsync?: AskUserQuestionAsyncCallback;
  manageUserQuestions?: ManageUserQuestionsCallback;
  renameSessions?: RenameSessionsDeps['renameSessions'];
  setSessionsStatus?: ArchiveSessionsDeps['setSessionsStatus'];
  deleteSession?: DeleteSessionCallback;
  sessionHistory?: SessionHistoryCallback;
  sessionShare?: SessionShareCallbacks;
  setRemoteSessionsStatus?: ArchiveSessionsDeps['setRemoteSessionsStatus'];
  setSessionsPinned?: PinSessionsDeps['setSessionsPinned'];
  setSessionsSnooze?: SnoozeSessionsDeps['setSessionsSnooze'];
  setRemoteSessionsSnooze?: SnoozeSessionsDeps['setRemoteSessionsSnooze'];
  completeSessions?: CompleteSessionsDeps['completeSessions'];
  openSession?: OpenSessionDeps['openSession'];
  sessionImport?: SessionImportCallbacks;
  groupChat?: GroupChatToolCallbacks;
}

export interface XdtHelperMcpSessionCtx {
  sessionInstanceId?: string;
  agentKind: 'claude-code' | 'codex' | 'pi';
  providerId?: string;
  workingDir: string;
  remoteHostId?: string;
  getSessionContext?: () => import('./types.js').LiziMcpSessionContext | undefined;
  sessionId?: string;
  vendorOptions?: Record<string, unknown>;
  hostCaller?: import('./types.js').LiziMcpSessionContext['hostCaller'];
}

const OWNER_INTERACTION_TOOL_NAMES: ReadonlySet<string> = new Set([INPUT_HANDOFF_TOOL_NAME, 'request_phone_diagnostic_logs']);

function createXdtHelperCore(
  deps: XdtHelperMcpDeps,
  sessionCtx: XdtHelperMcpSessionCtx,
): {
  registry: XdtHelperToolRegistry;
  allowedSurface: () => Promise<HelperSurfaceAllow>;
  discoverySurface: () => Promise<HelperSurfaceAllow>;
  taskOptions: (device?: string, provider?: string) => Promise<Record<string, unknown>>;
  call: HostToolRuntime['call'];
} {
  const registry = new XdtHelperToolRegistry(new InvalidArgsFeedback(() => resolveLiziMcpSessionContext(sessionCtx)));
  const allowedSurface = async (): Promise<HelperSurfaceAllow> => {
    const context = resolveLiziMcpSessionContext(sessionCtx);
    const sessionId = context.sessionId;
    if (!sessionId && !context.remoteHostId) return DEFAULT_LOCAL_NO_SESSION_ALLOW;
    const remoteBotOnly = !!context.remoteHostId && context.agentKind !== 'pi';
    const defaultCategories = context.remoteHostId ? DEFAULT_REMOTE_CATEGORIES : DEFAULT_LOCAL_CATEGORIES;
    const allow = (categories: ReadonlySet<string>): HelperSurfaceAllow => ({
      categories,
      ...(sessionId && !remoteBotOnly
        ? {
            tools: new Set([
              'list_agents',
              ...(!context.remoteHostId
                ? [
                    'create_teammate',
                    'get_teammate_home',
                    'move_teammate_home',
                    'teammate_workspace_migration',
                    ...TEAMMATE_MANAGEMENT_TOOL_NAMES,
                  ]
                : []),
            ]),
          }
        : {}),
    });
    if (!sessionId) return allow(remoteBotOnly ? EMPTY_CATEGORIES : defaultCategories);
    if (!deps.resolveSurface) return allow(remoteBotOnly ? REMOTE_BOT_ONLY_CATEGORIES : defaultCategories);
    const surface = await deps.resolveSurface({ sessionId }).catch(() => 'restricted' as const);
    if (surface === 'bot' || surface === 'bot-main') {
      const categories = remoteBotOnly ? REMOTE_BOT_ONLY_CATEGORIES : defaultCategories;
      const botAllow = allow(new Set([...categories, 'bots']));
      const topicsAllowed = surface === 'bot-main' && !context.hostCaller && !context.remoteHostId &&
        await deps.botDmThreads?.canUse(context).catch(() => false);
      return topicsAllowed ? botAllow : { ...botAllow, excludedTools: BOT_DM_THREAD_TOOLS };
    }
    if (surface === 'restricted') return NONE_ALLOW;
    return allow(remoteBotOnly ? REMOTE_BOT_ONLY_CATEGORIES : defaultCategories);
  };

  const discoverySurface = async (): Promise<HelperSurfaceAllow> => {
    const allowed = await allowedSurface();
    return resolveLiziMcpSessionContext(sessionCtx).remoteHostId
      ? { ...allowed, excludedTools: new Set([...OWNER_INTERACTION_TOOL_NAMES, ...allowed.excludedTools ?? []]) }
      : allowed;
  };

  const taskOptions = async (requestedDevice = 'local', requestedProvider = 'local'): Promise<Record<string, unknown>> => {
    const device = deps.isLocalTaskDevice?.(requestedDevice) ? 'local' : requestedDevice;
    const provider = device === 'local' && deps.isLocalTaskDevice?.(requestedProvider) ? 'local' : requestedProvider;
    const read = deps.taskModelSnapshot;
    const context = resolveLiziMcpSessionContext(sessionCtx);
    const { sessionId } = context;
    if (!read || !sessionId || context.hostCaller || context.remoteHostId || (device !== 'local' && !deps.sendToRemoteSession)) return {};
    const visible = async () => {
      const allowed = await discoverySurface();
      const current = resolveLiziMcpSessionContext(sessionCtx);
      return current.sessionId === sessionId && current.sessionInstanceId === context.sessionInstanceId && current.providerId === context.providerId && !current.hostCaller && !current.remoteHostId &&
        ['send_to_session', 'list_available_models'].every(name => {
          const tool = registry.get(name);
          return tool && !tool.hidden && toolAllowed(allowed, tool);
        });
    };
    const activePluginProviderId = (value: unknown) => {
      if (typeof value !== 'string') return undefined;
      const trimmed = value.trim();
      return trimmed.startsWith('acp-plugin:') ? trimmed : undefined;
    };
    const timeout = new AbortController();
    try {
      if (!await visible()) return {};
      const result = await Promise.race([
        withToolCallAuthority(deps.authorizeCall, { sessionId, server: 'cindy_helper', tool: 'list_available_models', args: { device, provider_device_id: provider } },
          () => read(context, device, provider)),
        delay(device === 'local' && provider === 'local' ? 800 : 3000, undefined, { signal: timeout.signal }),
      ]);
      if (result && !('content' in result) && result.ok && await visible()) {
        const preferredPluginProviderId =
          activePluginProviderId(context.providerId) ?? activePluginProviderId(result.callerPluginProviderId);
        return taskModelOptions(result, device, provider, preferredPluginProviderId);
      }
    } catch {
      return {};
    } finally {
      timeout.abort();
    }
    return {};
  };

  if (deps.terminal && !sessionCtx.remoteHostId) registerTerminalTools(registry, deps.terminal, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.files) registerFileTools(registry, deps.files, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.storage) registerStorageTools(registry, deps.storage, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.hostServices) registerHostServiceTools(registry, deps.hostServices, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.hostDiagnostics) registerHostDiagnosticsTools(registry, deps.hostDiagnostics, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.subscriptionUsage) registerSubscriptionUsageTools(registry, deps.subscriptionUsage, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.github) registerGithubTools(registry, deps.github, () => resolveLiziMcpSessionContext(sessionCtx));

  registerGetCapabilitiesTool(registry, deps.runtimeCapabilities
    ? (query) => deps.runtimeCapabilities!(resolveLiziMcpSessionContext(sessionCtx), query)
    : undefined, deps.productHelpDocs, createControlReader({
      registry, taskOptions,
      allowedNames: async () => { const allow = await discoverySurface(); return new Set(registry.list().filter(tool => toolAllowed(allow, tool)).map(tool => tool.name)); },
      local: () => !resolveLiziMcpSessionContext(sessionCtx).remoteHostId,
      scopeKey: () => { const ctx = resolveLiziMcpSessionContext(sessionCtx); return `${ctx.sessionId ?? ''}:${ctx.sessionInstanceId ?? ctx.getSessionContext?.()?.sessionInstanceId ?? ''}:${ctx.agentKind ?? ''}`; },
      readRuntime: deps.runtimeCapabilities ? query => deps.runtimeCapabilities!(resolveLiziMcpSessionContext(sessionCtx), query) : undefined,
    }));
  if (deps.appUpdate) {
    registerAppUpdateTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.appUpdate,
    });
  }
  if (deps.grokLogin)
    registerGrokLoginTools(registry, () => resolveLiziMcpSessionContext(sessionCtx), deps.grokLogin);
  if (deps.phoneDiagnostics) registerPhoneDiagnosticsTool(registry, () => resolveLiziMcpSessionContext(sessionCtx), deps.phoneDiagnostics);
  if (deps.inputHandoff)
    registerInputHandoffTool(registry, () => resolveLiziMcpSessionContext(sessionCtx), deps.inputHandoff);
  registerGetCurrentSessionIdTool(registry, {
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
    getSessionProject: deps.getSessionProject,
  });

  if (deps.sessionTags)
    registerSessionTagTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      execute: deps.sessionTags,
    });
  if (deps.setCurrentSessionTitle) {
    registerSetCurrentSessionTitleTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      setCurrentSessionTitle: deps.setCurrentSessionTitle,
    });
  }
  if (deps.turnNotification) {
    registerTurnNotificationTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      setCurrentTurnNotification: deps.turnNotification.setCurrentTurnNotification,
    });
  }
  if (deps.createProject) {
    registerCreateProjectTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      createProject: deps.createProject,
      crossDeviceAvailable: deps.projectManagement?.crossDeviceAvailable,
    });
  }
  if (deps.projectManagement) {
    registerProjectManagementTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.projectManagement,
    });
  }
  if (deps.moveSession) {
    registerMoveSessionTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      moveSession: deps.moveSession,
    });
  }
  if (deps.listWorktreeSparseProfiles) {
    registerListWorktreeSparseProfilesTool(registry, () => resolveLiziMcpSessionContext(sessionCtx), deps.listWorktreeSparseProfiles);
  }
  if (deps.createTaskWorktree) {
    registerCreateTaskWorktreeTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      createTaskWorktree: deps.createTaskWorktree,
    });
  }
  if (deps.hibernateTaskWorktree) {
    registerHibernateTaskWorktreeTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      hibernateTaskWorktree: deps.hibernateTaskWorktree,
    });
  }
  if (deps.renameSessions) {
    registerRenameSessionsTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      renameSessions: deps.renameSessions,
    });
  }
  if (deps.setSessionsStatus) {
    const archiveDeps = {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      setSessionsStatus: deps.setSessionsStatus,
      setRemoteSessionsStatus: deps.setRemoteSessionsStatus,
    };
    registerArchiveSessionsTool(registry, archiveDeps);
    registerUnarchiveSessionsTool(registry, archiveDeps);
  }
  if (deps.setSessionsPinned) {
    registerPinSessionsTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      setSessionsPinned: deps.setSessionsPinned,
    });
  }
  if (deps.setSessionsSnooze) {
    registerSnoozeSessionsTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      setSessionsSnooze: deps.setSessionsSnooze,
      setRemoteSessionsSnooze: deps.setRemoteSessionsSnooze,
    });
  }
  if (deps.completeSessions) {
    registerCompleteSessionsTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      completeSessions: deps.completeSessions,
    });
  }
  if (deps.openSession) {
    registerOpenSessionTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      history: deps.history,
      openSession: deps.openSession,
    });
  }
  if (deps.deleteSession) registerDeleteSessionTool(registry, {
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx), deleteSession: deps.deleteSession,
  });
  if (deps.sessionHistory) registerSessionHistoryTools(registry, {
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx), call: deps.sessionHistory,
  });
  if (deps.sessionImport) {
    registerSessionImportTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.sessionImport,
    });
  }

  if (deps.sessionShare) registerSessionShareTools(registry, {
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx), callbacks: deps.sessionShare, history: deps.history,
  });

  const sessionUrl = deps.sessionUrl ?? deps.history?.sessionUrl;

  if (deps.history) {
    const history = sessionUrl && !deps.history.sessionUrl
      ? { ...deps.history, sessionUrl }
      : deps.history;
    registerReadSessionAttachmentTool(registry, { history, getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx) });
    registerListTeammatesTool(registry, { history, getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx) });
    const historyDeps = {
      history,
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
    };
    registerHistoryDevicesTool(registry, historyDeps);
    registerListWorkdirsTool(registry, historyDeps);
    registerListSessionsTool(registry, {
      ...historyDeps,
      ...(deps.sessionQueue ? { sessionQueue: deps.sessionQueue } : {}),
    });
    registerListTasksTool(registry, historyDeps);
    registerGetChatHistoryTool(registry, historyDeps);
    registerSharedTaskProgressTool(registry, historyDeps);
    registerSearchChatHistoryTool(registry, historyDeps);
    registerGetTaskDigestTool(registry, historyDeps);
    registerListDispatchedTasksTool(registry, historyDeps);
  }
  if (deps.sessionQueue) {
    const readRuntime = deps.sessionControl?.getSessionRuntime;
    const queueDeps: SessionQueueDeps = readRuntime && !deps.sessionQueue.getSessionRuntime
      ? {
          ...deps.sessionQueue,
          getSessionRuntime: async (params) => {
            const runtimeTool = registry.get('get_session_runtime');
            if (runtimeTool && !toolAllowed(await allowedSurface(), runtimeTool)) {
              return { ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'unavailable' };
            }
            return readRuntime(params);
          },
        }
      : deps.sessionQueue;
    registerListSessionQueueTool(registry, queueDeps, () => resolveLiziMcpSessionContext(sessionCtx));
  }
  if (deps.sessionControl) {
    const controlDeps: SessionControlDeps = {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      ...deps.sessionControl,
    };
    registerUpdateSessionQueuedMessageTool(registry, controlDeps);
    registerCancelSessionQueuedMessageTool(registry, controlDeps);
    registerSteerSessionQueuedMessageTool(registry, controlDeps);
    registerMoveSessionQueuedMessageTool(registry, controlDeps);
    registerHoldSessionQueuedMessageTool(registry, controlDeps);
    registerReleaseSessionQueueHoldTool(registry, controlDeps);
    registerSteerSessionTool(registry, controlDeps);
    registerStopSessionTurnTool(registry, controlDeps);
    registerGetSessionRuntimeTool(registry, controlDeps);
    registerSetSessionRuntimeTool(registry, controlDeps);
    registerGetSessionContextWindowTool(registry, controlDeps);
    registerSetSessionContextWindowTool(registry, controlDeps);
    registerControlSessionTool(registry, controlDeps);
  }

  if (deps.mcpSetup) registerMcpSetupTool(registry, () => resolveLiziMcpSessionContext(sessionCtx), deps.mcpSetup);
  if (deps.sharedTask) registerSharedTaskTools(registry, () => resolveLiziMcpSessionContext(sessionCtx), deps.sharedTask);

  if (deps.githubIssue) {
    registerSubmitGithubIssueTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      submit: deps.githubIssue,
    });
  }

  if (deps.listAvailableModels) registerListAvailableModelsTool(registry, {
    listAvailableModels: deps.listAvailableModels,
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
  });

  if (deps.sendToSession) {
    const listQueueTool = registry.get('list_session_queue');
    registerSendToSessionTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      sendToSession: deps.sendToSession,
      ...(deps.sendToSessionCreateDeduplicator ? { createDeduplicator: deps.sendToSessionCreateDeduplicator } : {}),
      ...(deps.sendToSessionCreateBreaker ? { createBreaker: deps.sendToSessionCreateBreaker } : {}),
      ...(deps.isLocalTaskDevice ? { isLocalDevice: deps.isLocalTaskDevice } : {}),
      supportsFileHandoff: deps.supportsFileHandoff,
      supportsExpiry: !!deps.sessionQueue?.readExpiredSessionInput,
      ...(deps.sendToRemoteSession ? { sendToRemoteSession: deps.sendToRemoteSession } : {}),
      ...(deps.sendToSharedTask ? { sendToSharedTask: deps.sendToSharedTask } : {}),
      ...(deps.sessionQueue
        ? {
            listSessionQueue: deps.sessionQueue.listSessionQueue,
            canInspectQueue: async (targetSessionId: string) => {
              if (listQueueTool && !toolAllowed(await allowedSurface(), listQueueTool)) return false;
              if (!deps.history?.resolveSessionScope) return true;
              const scope = await resolveHistoryScope(
                deps.history,
                () => resolveLiziMcpSessionContext(sessionCtx),
                [targetSessionId],
              );
              return scope.ok && scope.deniedSessionIds.length === 0;
            },
          }
        : {}),
      ...(sessionUrl ? { sessionUrl } : {}),
    });
  }
  if (deps.skillLearning && deps.authorizeSkillLearning) {
    registerStartSkillLearningTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      authorizeSkillLearning: deps.authorizeSkillLearning,
      startSkillLearning: deps.skillLearning,
    });
  }
  if (deps.skillhub) {
    registerSkillhubTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      execute: deps.skillhub,
    });
  }
  if (deps.botSkills) {
    registerBotSkillTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.botSkills,
    });
  }
  if (deps.teammateProjects) {
    registerTeammateProjectTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      projects: deps.teammateProjects,
    });
  }
  if (deps.botDmThreads) registerBotDmThreadTools(registry, deps.botDmThreads,
    () => resolveLiziMcpSessionContext(sessionCtx),
    deps.botDmThreads.sessionUrl ?? deps.sessionUrl ?? (id => `cindy://session/${encodeURIComponent(id)}`));

  if (deps.teammateHome) {
    registerTeammateHomeTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.teammateHome,
    });
  }
  if (deps.workspaceMigration) registerWorkspaceMigrationTool(registry, {
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx), callbacks: deps.workspaceMigration,
  });
  if (deps.modelSettings) registerAppModelsTools(registry, deps.modelSettings, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.providerReads) registerProviderReadTools(registry, deps.providerReads, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.providerSharing) registerProviderSharingTools(registry, deps.providerSharing, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.providerSettings) registerProviderSettingsTools(registry, deps.providerSettings, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.piRuntime) registerPiRuntimeTools(registry, deps.piRuntime, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.aiVirtualDisplay) {
    registerAiVirtualDisplayTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.aiVirtualDisplay,
    });
  }
  if (deps.sessionToolCatalog) registerSessionToolCatalogTools(registry, deps.sessionToolCatalog, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.appSettings) registerAppSettingsTools(registry, deps.appSettings, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.themePackages) registerThemePackageTool(registry, deps.themePackages, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.appModels && !sessionCtx.remoteHostId) registerAppDefaultModelTools(registry, {
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
    callbacks: deps.appModels, category: 'settings',
  });
  if (deps.botCapabilities) {
    registerBotCapabilityTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.appModels && !sessionCtx.remoteHostId ? { ...deps.botCapabilities, models: undefined, setDefaultModel: undefined } : deps.botCapabilities,
    });
    registerTeammateSkillReader(registry);
  }

  registerBotMessagingEntries(registry, deps, sessionCtx);
  if (deps.botProfiles) {
    registerCreateTeammateTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.botProfiles,
    });
  }
  if (deps.teammateManagement) {
    registerTeammateManagementTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      callbacks: deps.teammateManagement,
    });
  }
  if (deps.groupChat) registerGroupChatTools(registry, deps.groupChat, () => resolveLiziMcpSessionContext(sessionCtx));
  if (deps.machines) {
    registerRemoteControlRequestTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx), callbacks: deps.machines,
    });
    registerWakeMachineTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx), callbacks: deps.machines,
    });
  }
  const call = createXdtHelperCallHandler(registry, {
    logger: deps.logger,
    getSessionId: () => resolveLiziMcpSessionContext(sessionCtx).sessionId,
    getHostCaller: () => resolveLiziMcpSessionContext(sessionCtx).hostCaller,
    ...(deps.authorizeCall ? { authorizeCall: deps.authorizeCall } : {}),
  }, allowedSurface);
  const invoke: typeof call = (name, args, signal) => {
    if (name !== 'send_to_session') return call(name, args, signal);
    const target = args?.target_session_id;
    const qualified = typeof target === 'string' ? parseQualifiedSessionId(target) : null;
    const normalizedArgs = qualified && qualified.deviceId !== 'local' && deps.isLocalTaskDevice?.(qualified.deviceId)
      ? { ...args, target_session_id: `local::${qualified.sessionId}` }
      : args;
    const send = () => call(name, normalizedArgs, signal);
    return deps.withInputAttempt ? deps.withInputAttempt(send) : send();
  };
  return { registry, allowedSurface, discoverySurface, taskOptions, call: invoke };
}

function buildXdtHelperHostTools(
  registry: XdtHelperToolRegistry,
  call: HostToolRuntime['call'],
  close: () => Promise<void>,
): HostToolRuntime {
  return {
    list: () => registry.list().map(({ name, category }) => ({ name, category })),
    describe: (name: string) => {
      const tool = registry.get(name);
      return tool ? { name: tool.name, category: tool.category } : undefined;
    },
    call,
    close,
  };
}

const helperSessionCtxStorage = new AsyncLocalStorage<XdtHelperMcpSessionCtx>();

function createHelperAlsSessionCtx(remoteHostId?: string): XdtHelperMcpSessionCtx {
  return createScopedSessionContextProxy(helperSessionCtxStorage, {
    agentKind: 'claude-code',
    workingDir: '',
    ...(remoteHostId ? { remoteHostId } : {}),
  });
}

function runWithXdtHelperSessionContext<T>(
  sessionCtx: XdtHelperMcpSessionCtx,
  fn: () => T,
): T {
  return helperSessionCtxStorage.run(sessionCtx, fn);
}

type XdtHelperToolDef = NonNullable<ReturnType<XdtHelperToolRegistry['get']>>;

interface SharedXdtHelperBundle {
  core: ReturnType<typeof createXdtHelperCore>;
  sendToSession: XdtHelperToolDef | undefined;
  ownerInteractionDefinitions: XdtHelperToolDef[];
  questions: XdtHelperToolRegistry;
  questionDefinitions: XdtHelperToolDef[];
  machineTools: XdtHelperToolRegistry;
  machineDefinitions: XdtHelperToolDef[];
  directTools: XdtHelperToolDef[];
  botTools: Tool[];
  strictSchemaFor(name: string, shape: z.ZodRawShape): z.ZodObject<z.ZodRawShape>;
  jsonSchemaFor(name: string, shape: z.ZodRawShape, pi: boolean): Tool['inputSchema'];
}

const sharedHelperBundles = new WeakMap<
  XdtHelperMcpDeps,
  { local?: SharedXdtHelperBundle; remote?: SharedXdtHelperBundle }
>();

function getSharedXdtHelperBundle(
  deps: XdtHelperMcpDeps,
  remote: boolean,
): SharedXdtHelperBundle {
  let pair = sharedHelperBundles.get(deps);
  if (!pair) {
    pair = {};
    sharedHelperBundles.set(deps, pair);
  }
  const existing = remote ? pair.remote : pair.local;
  if (existing) return existing;

  const alsCtx = createHelperAlsSessionCtx(remote ? '__remote__' : undefined);
  const core = createXdtHelperCore(deps, alsCtx);
  const { registry, allowedSurface } = core;
  const strictSchemas = new Map<string, z.ZodObject<z.ZodRawShape>>();
  const jsonSchemas = new Map<string, Tool['inputSchema']>();
  const strictSchemaFor = (name: string, shape: z.ZodRawShape): z.ZodObject<z.ZodRawShape> => {
    let compiled = strictSchemas.get(name);
    if (!compiled) {
      compiled = z.strictObject(shape);
      strictSchemas.set(name, compiled);
    }
    return compiled;
  };
  const jsonSchemaFor = (name: string, shape: z.ZodRawShape, pi: boolean): Tool['inputSchema'] => {
    const key = `${pi ? 'pi:' : 'std:'}${name}`;
    let cached = jsonSchemas.get(key);
    if (!cached) {
      const compiled = strictSchemaFor(name, shape);
      cached = (pi
        ? z.toJSONSchema(compiled, { target: 'draft-7', io: 'input' })
        : z.toJSONSchema(compiled)) as Tool['inputSchema'];
      jsonSchemas.set(key, cached);
    }
    return cached;
  };

  const ownerInteractionDefinitions = [...OWNER_INTERACTION_TOOL_NAMES]
    .map(name => registry.get(name)).filter((definition): definition is XdtHelperToolDef => definition !== undefined);

  const questions = new XdtHelperToolRegistry();
  const questionDefinitions: XdtHelperToolDef[] = [];
  if (deps.askUserQuestionAsync) {
    registerAsyncQuestionTool(questions, () => resolveLiziMcpSessionContext(alsCtx),
      deps.askUserQuestionAsync, async () => (await allowedSurface()).categories);
    questionDefinitions.push(questions.get('ask_user_question_async')!);
  }
  if (deps.manageUserQuestions) {
    registerManageUserQuestionsTool(questions, () => resolveLiziMcpSessionContext(alsCtx),
      deps.manageUserQuestions, async () => (await allowedSurface()).categories);
    questionDefinitions.push(questions.get('manage_user_questions')!);
  }

  const machineTools = new XdtHelperToolRegistry();
  const machineDefinitions: XdtHelperToolDef[] = [];
  if (deps.machines) {
    registerListMachinesTool(machineTools, {
      getSessionContext: () => resolveLiziMcpSessionContext(alsCtx),
      callbacks: deps.machines,
    });
    registerRemoteControlRequestTool(machineTools, {
      getSessionContext: () => resolveLiziMcpSessionContext(alsCtx), callbacks: deps.machines,
    });
    registerWakeMachineTool(machineTools, {
      getSessionContext: () => resolveLiziMcpSessionContext(alsCtx), callbacks: deps.machines,
    });
    for (const summary of machineTools.list('cindy')) {
      const def = machineTools.get(summary.name);
      if (def) machineDefinitions.push(def);
    }
  }

  const directTools = registry.list('bots').map((summary) => registry.get(summary.name)!);
  const botTools: Tool[] = directTools.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: jsonSchemaFor(`bot:${definition.name}`, definition.inputShape, false),
  }));

  const bundle: SharedXdtHelperBundle = {
    core,
    sendToSession: registry.get('send_to_session'),
    ownerInteractionDefinitions,
    questions,
    questionDefinitions,
    machineTools,
    machineDefinitions,
    directTools,
    botTools,
    strictSchemaFor,
    jsonSchemaFor,
  };
  if (remote) pair.remote = bundle;
  else pair.local = bundle;
  return bundle;
}

export function createXdtHelperHostTools(
  deps: XdtHelperMcpDeps,
  sessionCtx: XdtHelperMcpSessionCtx,
): HostToolRuntime {
  const shared = getSharedXdtHelperBundle(deps, Boolean(sessionCtx.remoteHostId));
  return buildXdtHelperHostTools(
    shared.core.registry,
    (name, args, signal) => runWithXdtHelperSessionContext(sessionCtx, () => shared.core.call(name, args, signal)),
    async () => {},
  );
}

export function createXdtHelperMcpServer(
  deps: XdtHelperMcpDeps,
  sessionCtx: XdtHelperMcpSessionCtx,
): HostToolMcpServer {
  const server = new McpServer({
    name: 'cindy_helper',
    version: '1.0.0',
  });
  const shared = getSharedXdtHelperBundle(deps, Boolean(sessionCtx.remoteHostId));
  const { registry, allowedSurface, discoverySurface, call } = shared.core;
  const listToolsText = listToolsDescription(registry);
  const entryTools = defaultEntryTools(listToolsText);
  const scopedCall: HostToolRuntime['call'] = (name, args, signal) =>
    runWithXdtHelperSessionContext(sessionCtx, async () => {
      if (shared.questionDefinitions.some(tool => tool.name === name)) {
        const context = resolveLiziMcpSessionContext(sessionCtx);
        if (context.sessionId && context.sessionInstanceId && isOrcaWorkerVendorOptions(context.vendorOptions)) {
          return errorPayload(ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, ORCA_WORKER_USER_QUESTION_HINT);
        }
      }
      return call(name, args, signal);
    });
  const sendToSessionScope = sessionDeliveryScope(!!deps.sendToRemoteSession, !!deps.sendToSharedTask);
  const sendToSession = shared.sendToSession;
  registerListToolsEntry(server, shared, sessionCtx, sendToSessionScope, helperLocalOnlyNotes(deps));
  registerCallToolEntry(server, scopedCall);

  const pi = sessionCtx.agentKind === 'pi';
  const directListing = (cacheKey: string, name: string, description: string, shape: z.ZodRawShape): Tool => ({
    name, description, inputSchema: shared.jsonSchemaFor(cacheKey, shape, pi),
    ...(pi ? { execution: { taskSupport: 'forbidden' as const } } : {}),
  });

  const ownerInteractionAvailable = async (definition: XdtHelperToolDef) =>
    toolAllowed(await discoverySurface(), definition);
  for (const definition of shared.ownerInteractionDefinitions) {
    server.registerTool(definition.name, {
      description: definition.description,
      inputSchema: shared.strictSchemaFor(`owner:${definition.name}`, definition.inputShape),
    }, async (args) => runWithXdtHelperSessionContext(sessionCtx, async () => {
      if (!await ownerInteractionAvailable(definition))
        return errorPayload('CAPABILITY_NOT_AVAILABLE', definition.name === INPUT_HANDOFF_TOOL_NAME
          ? 'Input handoff is not available in this task.' : 'Phone diagnostic requests are not available in this task.');
      return withToolCallAuthority(deps.authorizeCall, {
        sessionId: resolveLiziMcpSessionContext(sessionCtx).sessionId,
        server: 'cindy_helper', tool: definition.name, args,
      }, () => registry.call(definition.name, args));
    }));
  }
  const ownerInteractionListing = async (): Promise<Tool[]> => {
    const tools: Tool[] = [];
    for (const definition of shared.ownerInteractionDefinitions)
      if (await ownerInteractionAvailable(definition))
        tools.push(directListing(`owner:${definition.name}`, definition.name, definition.description, definition.inputShape));
    return tools;
  };

  for (const definition of shared.questionDefinitions) {
    server.registerTool(definition.name, {
      description: definition.description,
      inputSchema: shared.strictSchemaFor(`q:${definition.name}`, definition.inputShape),
    }, async (args) => runWithXdtHelperSessionContext(sessionCtx, () => shared.questions.call(definition.name, args)));
  }
  const asyncQuestionListing = async (): Promise<Tool[]> => {
    const allowed = pi ? undefined : await allowedSurface();
    const context = resolveLiziMcpSessionContext(sessionCtx);
    if (allowed?.categories && !allowed.categories.has('cindy')) return [];
    if (context.agentKind === 'claude-code' && isOrcaWorkerVendorOptions(context.vendorOptions)) return [];
    return shared.questionDefinitions.flatMap((definition) => {
      const { name } = definition;
      if (!pi && (name === 'ask_user_question_async' ? !supportsAsyncQuestionTool(context)
        : !['codex', 'claude-code', 'pi'].includes(context.agentKind ?? ''))) return [];
      return [{
        ...directListing(`q:${name}`, name, definition.description, definition.inputShape),
        ...(name === 'ask_user_question_async' && context.agentKind === 'claude-code'
          ? { _meta: { 'anthropic/alwaysLoad': true } } : {}),
      }];
    });
  };

  for (const definition of shared.machineDefinitions) {
    server.registerTool(definition.name, {
      description: definition.description,
      inputSchema: shared.strictSchemaFor(`m:${definition.name}`, definition.inputShape),
    }, async (args) => runWithXdtHelperSessionContext(sessionCtx, async () => {
      const allowed = await allowedSurface();
      if (!allowed.categories?.has('cindy')) {
        return errorPayload('CAPABILITY_NOT_AVAILABLE', '这个工具不属于当前任务的能力面。');
      }
      return withToolCallAuthority(
        deps.authorizeCall,
        { sessionId: resolveLiziMcpSessionContext(sessionCtx).sessionId, server: 'cindy_helper', tool: definition.name, args },
        () => shared.machineTools.call(definition.name, args),
      );
    }));
  }
  const machineListing = async (): Promise<Tool[]> => {
    if (!pi && !(await allowedSurface()).categories?.has('cindy')) return [];
    return shared.machineDefinitions.map(definition =>
      directListing(`m:${definition.name}`, definition.name, definition.description, definition.inputShape),
    );
  };

  const terminal = deps.terminal?.supportsJobs && registry.get('terminal_start');
  const jobDiscoveryText = '本机后台命令、后台执行、后台运行和后台作业见 terminal 类目。';
  const jobDiscovery = (allowed: HelperSurfaceAllow) => terminal && toolAllowed(allowed, terminal)
    ? jobDiscoveryText : '';

  const callListing = (allowed: HelperSurfaceAllow): Tool => ({
    name: 'call_tool',
    description: sendToSession && toolAllowed(allowed, sendToSession) ? taskDiscovery(!!deps.sendToRemoteSession) + D_CALL_TOOL : D_CALL_TOOL,
    inputSchema: pi ? PI_CALL_TOOL_JSON_SCHEMA : CALL_TOOL_STRICT_JSON_SCHEMA,
    ...(pi ? { execution: { taskSupport: 'forbidden' as const } } : {}),
  });
  if (!pi) {
    const listToolsWithSendDiscovery = `发消息给另一个任务会话（含伙伴主对话，${sendToSessionScope}）时，` +
      '可用 list_tools({name:"send_to_session"}) 查参数和新建模型选项，再用 call_tool 传 target_session_id 和 message。' +
      listToolsText;
    for (const definition of shared.directTools) {
      server.registerTool(definition.name, {
        description: definition.description,
        inputSchema: shared.strictSchemaFor(`bot:${definition.name}`, definition.inputShape),
      }, async (args) => runWithXdtHelperSessionContext(sessionCtx, async () => {
        const allowed = await allowedSurface();
        if (!allowed.categories?.has('bots') || !toolAllowed(allowed, definition)) {
          return errorPayload('CAPABILITY_NOT_AVAILABLE', '这个工具不属于当前任务的能力面。');
        }
        const sessionId = resolveLiziMcpSessionContext(sessionCtx).sessionId;
        const result = await withToolCallAuthority(
          deps.authorizeCall,
          { sessionId, server: 'cindy_helper', tool: definition.name, args },
          () => registry.call(definition.name, args),
        );
        logToolResultErrorCode({
          logger: deps.logger, server: 'cindy_helper', tool: definition.name, result,
          sessionId: resolveLiziMcpSessionContext(sessionCtx).sessionId,
        });
        return result;
      }));
    }
    server.server.setRequestHandler(ListToolsRequestSchema, async () => runWithXdtHelperSessionContext(sessionCtx, async () => {
      const allowed = await allowedSurface();
      const entries = sendToSession && toolAllowed(allowed, sendToSession)
        ? [{ ...entryTools[0]!, description: jobDiscovery(allowed) + listToolsWithSendDiscovery }, callListing(allowed)]
        : [{ ...entryTools[0]!, description: jobDiscovery(allowed) + entryTools[0]!.description }, entryTools[1]!];
      const questionTools = await asyncQuestionListing();
      const context = resolveLiziMcpSessionContext(sessionCtx);
      if (context.agentKind === 'codex' && !isOrcaWorkerVendorOptions(context.vendorOptions)
        && questionTools.some(tool => tool.name === 'manage_user_questions')) {
        const listing = entries[0]!;
        entries[0] = { ...listing, description: listing.description
          + ' After using native request_user_input_async, call manage_user_questions directly to review pending questions and withdraw obsolete ones, including questions clearly answered in ordinary chat.' };
      }
      return { tools: [
        ...entries,
        ...questionTools,
        ...(await ownerInteractionListing()),
        ...(await machineListing()),
        ...(allowed.categories?.has('bots')
          ? withCindyGatedBotToolDescriptions(shared.botTools, cindyAvailableForSession(sessionCtx)) : []),
      ] };
    }));
  } else {
    const piEntries: Tool[] = [
      { name: 'list_tools', description: listToolsText, inputSchema: PI_LIST_TOOLS_JSON_SCHEMA, execution: { taskSupport: 'forbidden' } },
      { name: 'call_tool', description: '新建普通任务时，list_tools 按工具名或 handoff 类目返回当前可用的 create_options。' + D_CALL_TOOL, inputSchema: PI_CALL_TOOL_JSON_SCHEMA, execution: { taskSupport: 'forbidden' } },
    ];
    server.server.setRequestHandler(ListToolsRequestSchema, async () => runWithXdtHelperSessionContext(sessionCtx, async () => {
      return { tools: [
        { ...piEntries[0]!, description: (terminal ? jobDiscovery(await allowedSurface()) : '') + listToolsText },
        ...piEntries.slice(1),
        ...(await ownerInteractionListing()),
        ...(await asyncQuestionListing()),
        ...(await machineListing()),
      ] };
    }));
  }
  return Object.assign(server, { hostTools: buildXdtHelperHostTools(registry, scopedCall, () => server.close()) });
}
