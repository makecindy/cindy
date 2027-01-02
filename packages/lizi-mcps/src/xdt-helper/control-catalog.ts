import { GROUP_MESSAGE_GUIDE } from './group-message-guidance.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { RuntimeCapabilityReader } from './get_capabilities.js';

interface Control {
  key: string; domain: string; title: string; summary: string; aliases: string[];
  server?: string; tools?: string[]; section?: string; notes?: string;
  delegate?: { server: string; tool: string; args: Record<string, unknown> };
}
const domains = [
  ['application', '应用设置', '语言、通知、窗口、快捷键、日志和更新偏好'],
  ['appearance', '外观', '主题、字体、布局、壁纸和导入资源'],
  ['models', '模型', '供应商、供应组、默认模型、型号参数、智能路由、辅助与视觉模型'],
  ['teammates', '伙伴', '资料、人设、模型、能力、记忆、渠道和生命周期'],
  ['automations', '自动化', '时间、时区、模型、脚本、投递与暂停恢复'],
  ['projects', '项目', '项目归属、工作目录、环境和默认配置'],
  ['tasks', '任务', '单任务运行设置、权限、模型和上下文窗口'],
  ['groups-and-sharing', '群与共享', '群设置、成员、通知、分工与共享权限'],
  ['devices', '设备', '电脑、远控、中转与 SSH 连接'],
  ['tools-and-extensions', '工具与扩展', '内建工具、MCP、Skill、插件与 Pi 扩展'],
  ['media-and-input', '语音与输入', '麦克风、语音词典、音效和输入行为'],
  ['runtimes-and-storage', '运行环境与存储', 'Pi 更新、运行资源、清理与回收'],
  ['accounts-and-mobile', '账号与手机', '账号连接和手机自身的本地设置'],
] as const;
const setting = (key: string, domain: string, title: string, summary: string, section: string, aliases: string[], reset = true): Control =>
  ({ key, domain, title, summary, section, aliases, server: 'cindy_helper', tools: ['get_app_settings', 'update_app_settings', ...(reset ? ['reset_app_settings'] : [])] });
const helper = (key: string, domain: string, title: string, summary: string, tools: string[], aliases: string[], notes?: string): Control =>
  ({ key, domain, title, summary, tools, aliases, notes, server: 'cindy_helper' });
const nativeSearchPhrases: Record<string, readonly string[] | undefined> = {
  'native.send_to_session': [
    '创建普通任务', '新建普通任务', '创建任务', '新建任务', 'create a task', 'create task',
    '给共享任务发消息', '向共享任务发送消息', '发给别人共享的任务', 'message a shared task', 'send to shared task',
    '发消息给另一个任务会话', '发消息给另一个任务', '发消息给另一个会话',
    '给另一个任务发消息', '给已有任务发消息', '向另一个任务发送消息', '向另一个会话发送消息',
    '给另一个任务插话', '给已有任务插话', '向任务插话', '给任务插嘴',
    '任务发消息', '会话发消息', '跨任务发送', '跨会话发送',
    '给伙伴发消息', 'send to session', 'message another task', 'send a message to another task', 'send a message to another session',
    'steer another task', 'steer a task',
  ],
  'native.list_tasks': [
    '我有哪些待处理问题', '待处理任务', '待处理列表', '看下待处理', '看下收件箱', '收件箱里有什么', '有哪些未读任务',
    '哪些任务卡住了', '哪些任务出错了', '正在跑哪些任务', '伙伴有哪些待处理',
    'task inbox', 'pending tasks', 'needs attention', 'unread tasks', 'list tasks',
  ],
  'native.list_dispatched_tasks': [
    '派出的任务', '派出去的任务', '我派出的任务', '派出任务一览', '新建的任务怎么样了', '派出去的任务怎么样了',
    'dispatched tasks', 'tasks I created', 'delegated tasks status',
  ],
};
const nativeAliases: Record<string, readonly string[] | undefined> = {
  list_worktree_sparse_profiles: ['稀疏检出', '稀疏档位', '工作树档位', 'sparse checkout', 'worktree profiles'],
  get_task_digest: [
    '任务摘要', '当前动作', '排队数', '队列数', '有几条排队', '多少条排队', '排队多少',
  ],
  list_session_queue: [
    '排队消息', '队列明细', '待发送消息',
  ],
};
const APP_ACTION_TOOLS = ['list_app_actions', 'run_app_action'];
export const CONTROL_CATALOG: readonly Control[] = [
  helper('models.available', 'models', '可用模型和常用情况', '按型号或来源查合并路由、混合组、直连、额度与重置时间。用 query 搜索，或传 overview=true 查看默认配置和近期用量。', ['list_available_models'], ['常用模型', '模型目录', '可用模型', '剩余额度', '重置时间', 'available models', 'model usage']),
  helper('models.provider-sharing', 'models', '供应商分享成员', '查询自己分享的成员、暂停恢复与成员模型范围；默认本机，可指定同账号已授权电脑。', ['list_provider_share_members', 'set_provider_share_member_status', 'get_provider_share_model_access', 'set_provider_share_model_access'], ['供应商分享成员', '供应商组', '分享', '成员', '暂停分享', 'provider', 'sharing']),
  helper('models.subscription-usage', 'models', '订阅用量', '只读查询执行电脑上各 Claude/Codex 账号的套餐、额度窗口与更新时间；插件需声明用量读取权限。', ['get_subscription_usage'], ['usage', 'quota', '用量', '额度', '配额', '订阅', '账号', 'Claude', 'Codex']),
  helper('models.session-quota', 'models', '任务额度', '只读查询任务实际执行来源的额度窗口和余额。支持已授权的同账号电脑与供应商分享。', ['get_session_quota'], ['session quota', '任务额度', '会话额度', '远程额度', '分享额度']),
  helper('application.settings-navigation', 'application', '应用设置跳转与连接入口', '为应用级设置页生成绑定目标电脑的链接；桌面、手机和远程查看均保留归属。单个伙伴的设置入口见 teammates.profile。账号授权优先用连接卡片。', ['get_settings_link'], ['设置', '跳转', '卡片', '打开设置', 'settings', 'navigation', 'link', '连接']),
  setting('tasks.auto-archive', 'tasks', '存储空间与自动归档', '当前账号在本机的闲置任务自动归档开关、保留天数、可归档与保留的任务数量。', 'task-management', ['自动归档', '闲置任务', '存储空间', 'auto archive', 'idle tasks', 'retention']),
  helper('devices.host-devices', 'devices', '同账号电脑发现', '只读列出当前账号下的 Cindy 电脑（本机 local 及同账号其他电脑的精确 deviceId、在线与远控可用状态），供各跨电脑宿主工具选择 device。插件需声明 discovery 组。', ['host_devices'], ['同账号电脑', '设备发现', '设备列表', 'host devices', 'cross device', 'discovery']),
  helper('devices.remote-consent', 'devices', '远程控制授权请求', '请求同账号在线电脑弹出本机确认窗口，由用户开启持续有效的远程控制设置。', ['request_remote_control'], ['远程控制', '授权', '弹窗', 'remote control', 'consent'], '使用 list_machines 的精确设备 ID；只有目标电脑返回 enabled 才能继续原操作。拒绝、超时或旧版无响应不代表同意。'),
  helper('devices.ai-virtual-display', 'devices', 'AI 独立虚拟屏', '创建、查询、销毁独立 AI 虚拟屏（macOS CoreGraphics 扩展屏 / Linux Hyprland 无头输出或 Xvfb），并将浏览器或指定窗口迁入画布而不抢占主屏焦点。默认本机，可传 device 操作同账号在线电脑。', ['get_ai_virtual_display', 'start_ai_virtual_display', 'stop_ai_virtual_display', 'move_window_to_ai_virtual_display'], ['虚拟屏', '虚拟显示器', 'AI 虚拟屏', '无头显示', '工作画布', '不抢焦点', 'virtual display', 'headless', 'xvfb', 'canvas'], '仅同账号任务可用，不对共享任务访客开放；Windows 当前明确返回不支持。传 device 时取 list_machines 的精确设备 ID，旧版宿主返回 UNSUPPORTED_BY_HOST。'),
  helper('devices.wol', 'devices', '局域网远程唤醒 (WOL)', '通过同一局域网内在线的同账号 Cindy 电脑作为代理，向同账号离线电脑发送 WOL 魔术包以远程唤醒。', ['wake_machine'], ['唤醒', '远程唤醒', '局域网唤醒', '开机', 'wol', 'wake', 'wake on lan', 'wake machine'], '使用 list_machines 的精确设备 ID；仅限同账号电脑，共享任务访客不可用。若代理端返回 WOL_PROXY_UPDATE_REQUIRED，请先升级局域网内在线代理电脑的 Cindy。'),
  setting('application.preferences', 'application', '语言、主题与通知', '发送快捷键、链接打开方式、动效、消息导航和首页偏好。', 'preferences', ['language', 'theme', 'notification', '语言', '主题', '通知', '快捷键', '动效', '链接'], false),
  setting('appearance.wallpaper', 'appearance', '字体与内置壁纸', '字体、字号、窗口缩放、内置壁纸及效果；自定义图片导入另查 appearance.assets。', 'appearance', ['wallpaper', 'font', '壁纸', '背景', '字体', '字号', '缩放']),
  helper('appearance.themes', 'appearance', '导入主题包', '将 .cindy 主题包导入当前 Cindy 并刷新主题列表；同 ID 更新。切换与回读用 application.preferences。', ['import_theme_package'], ['theme', '主题', '导入主题', '安装主题', '主题包', 'cindy'], '仅本机任务；沿用当前任务的文件权限，不安装插件、不自动切换主题。'),
  setting('projects.git-safety', 'projects', 'Git 安全快照', 'Git 自动快照开关。', 'git-safety', ['git', '快照']),
  setting('tasks.goal-defaults', 'tasks', '目标模式默认限制', '以后启动目标模式的轮数、token 预算与无进展限制。', 'goal-defaults', ['goal', '目标模式', '预算']),
  setting('runtimes.resources', 'runtimes-and-storage', '运行资源', '命令并发、进程优先级、工具链线程。', 'agent-resources', ['resource', '并发', '资源', '线程']),
  setting('application.memory', 'application', '全局记忆开关', 'Cindy 与各 Harness 的记忆开关，不是单个伙伴的记忆。', 'memory', ['memory', '全局记忆']),
  setting('models.subagents', 'models', '子代理模型', '子代理模型与 Codex 智能调配。', 'subagent-models', ['subagent', '子代理', '智能调配']),
  setting('models.auxiliary', 'models', '辅助模型', '辅助模型优先与备用。', 'auxiliary-models', ['auxiliary', '辅助模型']),
  helper('models.configuration', 'models', '模型与供应商配置', '本机 API 连接、媒体能力声明与调用 Guide、安全密钥输入、型号发现；型号参数、供应商启停及 Claude/Codex 多订阅账号。', ['list_model_providers', 'get_model_configuration', 'set_model_configuration', 'configure_model_provider', 'configure_model_connection', 'manage_media_guide'], ['model', 'provider', '模型', '供应商', '媒体', '图片', '视频', 'guide', '上下文', '压缩', '价格', '订阅', '账号', 'Claude', 'Codex', '负载均衡']),
  helper('models.custom-routes', 'models', '智能模型与智能供应商', '查看、新建、修改、删除本机的智能路由（智能模型的名称、用途说明、选法、推理强度、来源、出错自动换来源与例外；智能供应商的名称、选法、自动换来源、成员与隐藏）。改的是全局路由定义，影响所有使用它的任务与默认设置。', ['manage_custom_routes'], ['智能模型', '智能供应商', 'smart model', 'smart provider', '自定义路由', '智能路由', '模型组', '路由备注', '用途说明', '新建路由', '删除路由', '路由来源', '合并供应商', '自动换来源', 'custom route', 'model group', 'route note', 'smart route'], '把当前任务、Worker、新任务默认模型或伙伴模型切到某条智能模型或智能供应商时，请先查 list_available_models 或 get_app_default_model，再调用 set_session_runtime / create_worker / set_worker_runtime / set_app_default_model / update_teammate_profile；只让某个任务退出智能路由用 set_session_runtime 的 model_group=null。'),
  helper('models.provider-settings', 'models', '供应组与供应商开关', '查看和修改供应组（账号池）的选法、自动换台、Fast、成员加入/移出/暂停/并发上限/权重/顺序，以及供应商级「允许使用 Fast」与分享成员可见额度/用量；与设置页同规则，是供应商所在电脑的全局设置。读后提交，被改过时不写入；默认本机，可指定同账号已授权电脑。', ['configure_provider_group', 'configure_provider_policy'], ['供应组', '账号池', '供应商组', '允许使用 Fast', 'Fast', '分享可见', '暂停成员', '并发上限', '权重', 'provider group', 'account pool', 'allowFast']),
  setting('models.codex-compaction', 'models', 'Codex 服务器压缩', 'Codex 是否使用服务器端上下文压缩（全局）。按型号的自动压缩阈值见 models.configuration。', 'codex-compaction', ['codex 压缩', '服务器压缩', 'server compaction', '上下文压缩']),
  setting('models.teammate-default', 'models', '伙伴默认模型', '没有单独设置模型的伙伴使用的默认模型（全局）；单个伙伴见 teammates.profile。', 'teammate-default-model', ['伙伴默认模型', '伙伴的模型', 'buddy default model', 'teammate default model']),
  helper('models.provider-state', 'models', '供应商用量与供应组状态', '原样读取已记录用量、截断范围、组成员状态与已知额度；筛选和汇总由调用方处理。device 可指定同账号已授权电脑，缺省为本机；插件需声明 usage 组。', ['get_provider_usage_history', 'get_provider_group'], ['供应组', '用量', '额度', '成员用量', 'usage', 'quota', 'provider group']),
  helper('models.default', 'models', '默认模型', '普通任务的新任务默认选择；伙伴调用时依其原默认模型语义。', ['get_app_default_model', 'set_app_default_model'], ['default model', '默认模型'], '单个伙伴覆盖请查 teammates.profile；不要把新任务默认和伙伴默认混为同一设置。'),
  helper('teammates.profile', 'teammates', '伙伴设置、资料、性格、模型与音色',
    '单个伙伴的设置从该伙伴的对话打开。需要用户自行编辑性格或查找工作规则时，查看本项的客户端入口与限制。读取和修改伙伴的名称、简介、人设、关于我、头像、模型链、记忆开关、本机保密输入代填、音色与伙伴壁纸。',
    ['manage_teammate_profile', 'manage_teammate_voice', 'get_teammate_state', 'update_teammate_profile', 'configure_teammate_voice'],
    ['teammate', 'companion', 'bot', '伙伴', '人设', '伙伴性格', '工作规则', 'AGENTS.md', 'personality', 'work rules', '伙伴模型', '修改伙伴', '伙伴资料', '头像', '伙伴壁纸', '语音', '音色', '保密输入'],
    '桌面端：打开目标伙伴的主对话，点右上角「设置」→「性格与说话习惯」。iOS / Android：在目标伙伴对话右上角点「伙伴设置」→「资料与性格」，编辑「性格」；如果页面未提供编辑操作，请到伙伴所在电脑的桌面端操作。鸿蒙端可点对话顶部的伙伴名称打开资料，是否可编辑以页面提供的操作为准。伙伴设置没有可由 get_settings_link 生成的独立链接，也没有直接编辑 AGENTS.md 工作规则的设置项。桌面端可在伙伴主对话使用其自有项目时，从文件浏览器打开该项目根目录的 AGENTS.md；先核对项目归属，避免指向当前打开的其他项目。勿提供应用级「个性化」链接代替。普通本机任务与伙伴任务均可通过 manage_teammate_profile / manage_teammate_voice 传 teammate_id 管理任意本机伙伴；所有跟随默认的伙伴共用的默认模型见 models.teammate-default。使用 expected_version / revision，写操作逐次确认。'),
  helper('teammates.capabilities', 'teammates', '伙伴能力、技能与关联项目', '查询并修改任意伙伴（manage_teammate_capabilities）或当前伙伴的 Skill、MCP、工具集、记忆开关、个人技能（含启停/编辑/删除/修复标准技能）与关联项目。', ['manage_teammate_capabilities', 'find_teammate_capabilities', 'set_teammate_capability', 'list_teammate_skills', 'restore_teammate_standard_skills', 'remove_teammate_personal_skill', 'read_teammate_skill', 'save_teammate_skill', 'list_teammate_projects', 'set_teammate_project'], ['伙伴能力', '伙伴技能', '启停技能', '关联项目', 'capability', 'teammate skill', 'teammate project']),
  helper('teammates.memory', 'teammates', '伙伴长期记忆管理', '列出、搜索、读取、编辑与删除指定伙伴的长期记忆条目（manage_teammate_memory）。', ['manage_teammate_memory'], ['伙伴记忆', '长期记忆', '查看记忆', '编辑记忆', '删除记忆', 'buddy memory', 'teammate memory'], '编辑和删除须携带从 read 读取的 expected_updated_at，且逐次确认。开关伙伴记忆见 teammates.profile / teammates.capabilities。'),
  helper('teammates.channels', 'teammates', '伙伴消息平台渠道管理', '查看与管理指定伙伴的飞书、企微、钉钉、Telegram、Discord、iMessage、微信与 X 渠道绑定、群触发模式、Discord 频道访问、会话通道重置、认领已有个人机器人与解绑连接。', ['manage_teammate_channels', 'configure_teammate_imessage_group'], ['伙伴渠道', '消息平台', '飞书', '企微', '钉钉', 'Telegram', 'Discord', '微信', 'X', 'iMessage', '接管群', '群触发', '解绑渠道', 'channel'], '不读取也不接受明文 Token/AppSecret 或扫码凭证；所有写与解绑操作逐次确认。'),
  helper('teammates.management', 'teammates', '伙伴创建、删除、生命周期与主力电脑', '发现伙伴（list_agents）、创建（create_teammate）、删除（delete_teammate，支持本机与云端离线伙伴）、暂停/恢复/重启/重试邀请/云同步开关/项目仓库（control_teammate）、主力电脑切换（get_teammate_home / move_teammate_home）与本机工作区迁移（teammate_workspace_migration）。', ['create_teammate', 'delete_teammate', 'control_teammate', 'list_agents', 'get_teammate_home', 'move_teammate_home', 'teammate_workspace_migration'], ['创建伙伴', '删除伙伴', '暂停伙伴', '恢复伙伴', '重启伙伴', '云同步', '主力电脑', '伙伴设置', '迁移', '工作区', '磁盘', 'delete buddy', 'delete teammate', 'pause buddy', 'restart buddy', 'cloud sync'], '删除伙伴固定逐次确认，须核对 confirm_name 且禁止删除当前调用任务自身绑定的伙伴；keep_local_project=true 可将工作区保留为普通本地项目。'),
  { key: 'automations.schedule', domain: 'automations', title: '自动化设置与运行', summary: '时间、时区、模型、脚本、位置、暂停与恢复。', aliases: ['automation', 'schedule', 'cron', '自动化', '定时', '时间'], server: 'cindy_scheduler', tools: ['schedule_list', 'schedule_get', 'schedule_update', 'schedule_create', 'schedule_pause', 'schedule_resume', 'schedule_run_now', 'schedule_list_models'], notes: 'intervalMs 非空时优先于 cronExpr；改时间需同时核对时区和 nextFireAt。保存不会立即运行；run_now 是独立动作。' },
  helper('projects.management', 'projects', '项目管理', '查询、创建、修改和删除项目；可跨电脑按名称自动分配目录、从 GitHub/GitLab 链接克隆，设置名称、图标、项目目录和消息免打扰（跨电脑要求目标支持），并查询自动图标与来源。', ['list_projects', 'create_project', 'rename_project', 'get_project_icon', 'get_project_info', 'update_project_info', 'remove_project'], ['project', '项目', '工作目录']),
  helper('tasks.shared-progress', 'groups-and-sharing', '查看共享任务进度', '使用已加入的共享任务链接，读取同事任务的最新运行状态和对话记录。', ['get_shared_task_progress'], ['共享任务', '同事共享', '复制任务链接', '分析任务', '监控进度', '跟进进度', 'shared task', 'monitor progress']),
  helper('tasks.inbox', 'tasks', '任务收件箱与实时待处理视图', '按收件箱视图（待处理 inbox、需关注 needs_attention、进行中 working、稍后处理 snoozed、全部 all）查询任务实时状态与汇总计数，可按伙伴 teammate_id 筛选并跨电脑查询（device="all"）；配套支持在桌面窗口打开任务与收件箱「完成」。', ['list_tasks', 'complete_sessions', 'open_session'], ['待处理', '收件箱', '待办', '未读', '需关注', '进行中', '任务列表', '卡住', '报错', '打开任务', '切换任务', '完成任务', '标记完成', 'inbox', 'pending', 'unread', 'needs attention', 'working', 'open task', 'open session', 'complete task'], '用户问「我有哪些待处理问题 / 收件箱有什么 / 哪些任务在等我」时优先调 list_tasks(view="inbox") 或 list_tasks(view="needs_attention")；按伙伴查看传 teammate_id。open_session 仅在具备桌面窗口的宿主可用。'),
  helper('tasks.history', 'tasks', '历史对话与任务记录检索', '按关键词、话题、时间或伙伴查找和读取 Cindy 历史对话、老会话与聊天记录（附任务链接 sessionUrl）；支持本机与同账号跨电脑，并可查离线伙伴云端私聊。', ['search_chat_history', 'list_sessions', 'get_chat_history'], ['老对话', '历史对话', '历史会话', '历史记录', '历史消息', '聊天记录', '对话记录', '历史任务', '以前聊过', '之前聊过', '查对话', '找对话', '搜对话', '查历史', '搜历史', '历史', 'chat history', 'old conversation', 'past conversation', 'session history', 'search history'], '查普通任务、老对话或伙伴私聊记录默认优先用此项；查当前收件箱待处理/实时状态优先用 tasks.inbox（list_tasks）；单任务最新回复与待答问题摘要见 native.get_task_digest；仅当用户明确指多人群聊时才用 groups.messages。'),
  helper('tasks.runtime', 'tasks', '任务运行设置', '当前/指定任务（含同账号另一台电脑与协同 Worker）的 Harness、模型、智能路由与退出、权限、上下文窗口档位、运行状态及暂停、恢复、重试、压缩。', ['get_session_runtime', 'set_session_runtime', 'get_session_context_window', 'set_session_context_window', 'get_current_session_id', 'control_session'], ['task', 'session', '任务', '上下文窗口', '调整窗口', '窗口', '1M', '退出智能路由', '自动换来源', 'context window', '权限', 'harness', '暂停', '恢复', '重试', '压缩', 'pause', 'resume', 'retry', 'compact']),
  helper('tasks.organization', 'tasks', '归档、置顶与稍后处理', '批量归档与取消归档、置顶与取消置顶、稍后处理与取回任务。默认本机，也可操作同账号另一台电脑上的任务。收件箱「完成」与桌面主窗口打开任务见 tasks.inbox。', ['archive_sessions', 'unarchive_sessions', 'pin_sessions', 'unpin_sessions', 'snooze_sessions'], ['归档', '取消归档', '恢复归档', '置顶', '取消置顶', '稍后处理', '取回', '任务', '会话', 'archive', 'unarchive', 'restore', 'pin', 'unpin', 'snooze', 'task', 'session'], '每批最多 50 个，一次只接受一台电脑的任务；跨电脑传 deviceId::sessionId（来自 list_tasks / list_sessions）。远程按顺序写入，结果不明时先查询状态，不自动重发。闲置任务的自动归档设置见 tasks.auto-archive。'),
  helper('tasks.turn-notification', 'tasks', '当前轮次静默与恢复提醒', '把当前任务正在执行的这一轮设为静默（跳过完成通知、未读绿点、列表顶置与收件箱待处理），或在静默轮次内主动恢复提醒；失败或需要用户交互时自动提醒。', ['silence_current_turn', 'notify_current_turn'], ['静默', '免打扰', '不通知', '恢复提醒', '通知', '当前轮', 'silence', 'silent', 'notify', 'mute', 'quiet', 'turn']),
  helper('tasks.lifecycle', 'tasks', '删除、分叉与回退', '删除明确任务，从指定消息分叉或恢复检查点，沿用宿主历史与运行清理。', ['delete_session', 'fork_session', 'rewind_session'], ['删除任务', '分叉', '回退', '检查点', 'delete task', 'fork', 'rewind'], '删除与回退风险固定为逐次确认；跨电脑使用 deviceId::sessionId，结果不明时先查询，不能自动重发。'),
  { key: 'devices.ssh', domain: 'devices', title: 'SSH 连接与设备名字', summary: 'SSH 主机的查询、创建、改名、修改和移除。', aliases: ['ssh', '主机', '设备名字', '设备名', '改名'], server: 'cindy_ssh', tools: ['ssh_list_hosts', 'ssh_add_host', 'ssh_update_host', 'ssh_remove_host', 'ssh_reload_config'], notes: '显示名与连接 alias 区分；改名不修改远端机器 hostname。' },
  { key: 'tools.plugins', domain: 'tools-and-extensions', title: '插件更新、设置及自动化主机', summary: '查询插件实时详情。市场更新、自有设置和自动化主机可指定同账号已授权电脑；保留 namespace 与实例身份。', aliases: ['plugin', '插件', '更新插件', '升级插件', '插件设置', '自动化主机', '整理主机'], delegate: { server: 'cindy', tool: 'ghost_list', args: {} } },
  helper('tools.mcp', 'tools-and-extensions', '连接 MCP', '使用宿主的 MCP 配置表单。', ['request_mcp_setup'], ['mcp', '外部工具']),
  helper('tools.skills', 'tools-and-extensions', 'Skill 管理', '按当前宿主提供的 Skill 能力发现。', ['search_skills', 'start_skill_learning', 'publish_skill'], ['skill', '技能']),
  helper('runtimes.pi', 'runtimes-and-storage', 'Pi 托管运行环境', '读取版本、检查和安装托管 Pi；复用现有内核管理器。', ['get_pi_runtime', 'update_pi_runtime'], ['pi', '升级 pi', '更新 pi', '运行环境'], '更新不是改 JSON；正在运行的进程与后续任务使用版本分别报告。'),
  helper('groups.messages', 'groups-and-sharing', '群聊消息与话题', GROUP_MESSAGE_GUIDE, ['list_groups', 'get_group', 'search_group_messages', 'read_group_messages', 'list_group_threads', 'send_group_message', 'reply_group_thread', 'set_group_reaction', 'set_group_avatar'], ['群头像', 'group avatar', '以伙伴身份发群消息', 'as_teammate', '群消息', '群聊', '查群', '搜群', '群历史', '群聊记录', '回复群', '引用回复', '群话题', '生成话题', '回复话题', '发图', '发图片', '发文件', '群附件', 'attachments', 'send image', 'send file', '点表情', '移除表情', 'emoji', 'reaction', 'thread', 'group message', 'group chat', 'group search', '群里发问', '等群回复', '跟进回复', 'follow_replies'], '仅当用户明确提到群聊/群消息或当前就在群内对话时使用；查个人历史任务、老对话或伙伴私聊记录请用 history 类（tasks.history）。'),
  helper('application.update', 'application', 'Cindy 应用更新', '更新 Cindy 用 install_app_update，由宿主确认后通过内置更新器安装；check_app_update 仅检查版本。', ['check_app_update', 'install_app_update'], ['cindy 更新', 'cindy 升级', '更新 cindy', '升级 cindy', 'update cindy', 'upgrade cindy', 'app update'], '没有可安装更新或不支持安装时说明返回原因，不自行下载替换当前宿主。工具不可用时，在运行 Cindy 的电脑上使用设置中的“检查更新”。'),
  helper('host.diagnostics', 'application', '宿主运行态与主日志诊断', '只读查看本机或同账号在线电脑的插件运行态（含启用/批准、引擎进程数、harnessSpawnBlocked 启动闸与活跃主日志路径）及脱敏后的主日志尾部（仅 main-*.log，不含会话原文与凭证）。', ['get_plugin_runtime_status', 'read_host_logs'], ['diagnostics', 'logs', 'host logs', 'main log', 'plugin status', '日志', '主日志', '插件状态', '运行态', '排障', '诊断', '卡死']),
  helper('application.window', 'application', '窗口、开机启动、离开电脑与更新时段', '开机启动、菜单栏、关闭窗口行为、保持唤醒、隐私锁屏、灵动岛、键盘快捷键、布局、自动更新时段与定时重启。', APP_ACTION_TOOLS, '窗口 开机 菜单栏 唤醒 锁屏 灵动岛 快捷键 布局 定时重启 wake startup shortcut'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 window、away、island、shortcuts、updates。'),
  helper('appearance.assets', 'appearance', '自定义壁纸、轮播、气泡与聊天样式', '自定义壁纸导入与移除、壁纸轮播、本地主题、聊天宽度、气泡颜色与运行指示器；主题包见 appearance.themes。', APP_ACTION_TOOLS, '自定义壁纸 壁纸图片 壁纸轮播 气泡 聊天宽度 指示器 custom wallpaper playlist'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 wallpaper、themes、chat-appearance。选图需要用户在电脑上挑文件。'),
  helper('groups.settings', 'groups-and-sharing', '群设置与成员管理', '群资料、成员与角色、邀请与入群申请、通知、发言权限、伙伴权限、归档、退群和解散；群头像也可用 set_group_avatar。', APP_ACTION_TOOLS, '群 群设置 群聊设置 共享 群成员 邀请 解散 退群 group sharing'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 group。改权限、移除成员、退群和解散需要用户在确认卡上同意。'),
  helper('devices.remote-settings', 'devices', '远程控制、设备与中转配置', '远程控制、远程终端、远程电源、远程桌面、控制者、设备名称、中转与连接方式。', APP_ACTION_TOOLS, '远程控制 中转 设备 远程终端 relay remote'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 device、remote。开放访问或会断开当前远程连接的操作需要用户确认。'),
  helper('input.voice', 'media-and-input', '语音、词典与输入设备', '语音输入语言、麦克风、音效、词典、离线识别、语音通话、手柄与外接键盘。', APP_ACTION_TOOLS, '语音 麦克风 词典 语音输入 语音通话 手柄 voice microphone gamepad'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 voice、dictionary。录制声纹和填写密钥由用户完成。'),
  helper('storage.management', 'runtimes-and-storage', '存储、清理与回收', '占用扫描、缓存清理、工作目录回收、数据库告警与瘦身、默认目录。', APP_ACTION_TOOLS, '缓存 清理 回收 存储 空间 瘦身 storage cleanup'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 storage、worktree。删除数据前会由用户确认。'),
  helper('accounts.settings', 'accounts-and-mobile', '账号资料、切换与账单', '账号资料、头像、退出与切换账号，余额、套餐与订单查询。', APP_ACTION_TOOLS, '账号 登录 退出 余额 账单 套餐 account billing'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 account、billing。付款、换绑手机邮箱、注销和新增账号由用户完成。'),
  helper('tasks.thinking', 'tasks', '任务思考开关与界面操作', '运行中任务的思考开关、静音、未读标记、项目隐藏与归档、共享任务管理；推理强度用 set_session_runtime 的 effort。', APP_ACTION_TOOLS, '思考 思考开关 静音 未读 共享任务 thinking mute'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 task、project、thinking。'),
  helper('models.provider-exposure', 'models', '供应商远程调用、运行电脑与分享', '允许被远程调用、在哪台电脑运行、隐藏、断开、本地模型与供应商分享。', APP_ACTION_TOOLS, '远程调用 运行电脑 供应商分享 分享链接 断开供应商 run location remote access'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 provider、share。向其他电脑或他人开放时需要用户确认；密钥由用户填写。'),
  helper('application.setup-and-logs', 'application', '设备搬家、新手引导、引擎目录与日志', '从另一台电脑搬来设置、插件和供应商，重新打开新手引导，更换引擎下载目录，打开日志文件夹或上传日志，打开插件引擎的原会话。', APP_ACTION_TOOLS, '搬家 迁移 新手引导 上传日志 引擎目录 原会话 migrate guide logs'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 setup-migration、guide、logs、engine-folder、original-sessions。搬家和上传日志由用户确认。'),
  helper('tools.management', 'tools-and-extensions', '扩展启停、MCP、内建工具与聊天渠道开关', '插件与 Skill 的启停和移除、MCP 列表与删除、内建工具、电脑与浏览器控制、Pi 扩展、聊天渠道设置、数据上报开关。', APP_ACTION_TOOLS, '启用 停用 扩展 内建工具 电脑控制 浏览器控制 渠道 enable disable'.split(' '), '先用 list_app_actions 查操作与参数，再用 run_app_action 执行。query 可用 plugin、skill、mcp、tool、im。启用第三方内容或放宽权限需要用户确认。'),
  { key: 'mobile.preferences', domain: 'accounts-and-mobile', title: '手机本地设置', summary: '发起请求的手机自身偏好，不是被控电脑的偏好；目前只能在手机上修改。', aliases: ['手机', 'iphone', 'android', 'mobile'] },
];

const EXACT_KEY_SCORE = 1_000_000;
const EXACT_TOOL_SCORE = 900_000;
const PHRASE_SCORE = 1_000;
const WEAK_MATCH_RATIO = 0.2;
const NAME_WEIGHT = 3;
const PARTIAL_NAME_WEIGHT = 2;
const SUMMARY_WEIGHT = 1;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/u;
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+|[\u3400-\u4dbf\u4e00-\u9fff]+/gu) ?? [];
const stem = (word: string): string => {
  if (HAN.test(word)) return word;
  let out = word;
  if (out.length > 3 && out.endsWith('s') && !out.endsWith('ss')) out = out.slice(0, -1);
  if (out.length > 5 && out.endsWith('ing')) out = out.slice(0, -3);
  else if (out.length > 4 && out.endsWith('ed')) out = out.slice(0, -2);
  if (out.length > 3 && out.endsWith('e')) out = out.slice(0, -1);
  return out;
};

function rankByQuery(items: readonly Control[], term: string): Map<Control, number> {
  const indexed = items.map(item => {
    const names = wordsOf([item.key, item.title, ...item.aliases, ...(item.tools ?? [])].join(' '));
    return { item, latin: new Set(names.filter(word => !HAN.test(word)).map(stem)),
      han: names.filter(word => HAN.test(word)), summary: item.summary.toLowerCase(),
      summaryLatin: new Set(wordsOf(item.summary).filter(word => !HAN.test(word)).map(stem)) };
  });
  const vocabulary = new Set(indexed.flatMap(entry => entry.han));
  const units = new Set<string>();
  for (const word of wordsOf(term)) {
    if (!HAN.test(word)) { if (word.length > 1) units.add(stem(word)); continue; }
    units.add(word);
    for (const known of vocabulary) if (word.includes(known)) units.add(known);
  }
  const scores = new Map<Control, number>();
  for (const unit of units) {
    const han = HAN.test(unit);
    const hits = indexed.map(entry => (han ? entry.han.includes(unit) : entry.latin.has(unit)) ? NAME_WEIGHT
      : han && entry.han.some(word => word.includes(unit)) ? PARTIAL_NAME_WEIGHT
      : (han ? entry.summary.includes(unit) : entry.summaryLatin.has(unit)) ? SUMMARY_WEIGHT : 0);
    const carriers = hits.filter(Boolean).length;
    if (!carriers) continue;
    const rarity = Math.log(1 + items.length / carriers);
    hits.forEach((weight, index) => {
      if (weight) scores.set(indexed[index]!.item, (scores.get(indexed[index]!.item) ?? 0) + weight * rarity);
    });
  }
  return scores;
}

export const controlQueryShape = {
  key: z.string().min(1).max(160).optional(),
  category: z.string().max(80).optional(),
  toolQuery: z.string().trim().min(1).max(200).optional(),
  operation: z.string().max(160).optional().describe('详情中已列出的工具名；只展开这一操作的完整 schema。'),
  cursor: z.string().max(512).optional(),
};
export type ControlQuery = { key?: string; category?: string; toolQuery?: string; operation?: string; cursor?: string };
interface ToolInfo { name: string; description: string; inputSchema?: unknown; }
interface Deps {
  registry: XdtHelperToolRegistry;
  taskOptions?: () => Promise<Record<string, unknown>>;
  allowedNames(): Promise<ReadonlySet<string>>;
  readRuntime?: RuntimeCapabilityReader;
  scopeKey(): string;
  local?(): boolean;
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
const payload = (raw: unknown): Record<string, unknown> | undefined => {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as Record<string, unknown>;
  const blocks = data.content as Array<{ type: string; text?: string }> | undefined;
  if (!Array.isArray(blocks)) return data;
  const text = blocks.find(block => block.type === 'text')?.text;
  try { return text ? JSON.parse(text) : undefined; } catch { return; }
};
const error = (errorCode: string, message: string) => ({ ok: false, errorCode, message });

export function createControlReader(deps: Deps) {
  function localTool(name: string, detail: boolean, allowed: ReadonlySet<string>): ToolInfo | undefined {
    const tool = deps.registry.get(name);
    if (!tool || tool.hidden || !allowed.has(name)) return;
    return { name, description: tool.description, ...(detail ? { inputSchema: z.toJSONSchema(z.strictObject(tool.inputShape)) } : {}) };
  }
  async function toolsFor(control: Control, detail: boolean, allowed: ReadonlySet<string>) {
    if (deps.local?.() === false && (control.section || control.tools === APP_ACTION_TOOLS || control.key === 'models.configuration' || control.key === 'models.custom-routes' || control.key === 'runtimes.pi' || control.key === 'appearance.themes'))
      return { tools: [] as ToolInfo[], reason: 'requires_local_task' };
    if (!control.server) return { tools: [] as ToolInfo[], reason: 'not_exposed' };
    if (control.server === 'cindy_helper') {
      const tools = (control.tools ?? []).map(name => localTool(name, detail, allowed)).filter((tool): tool is ToolInfo => !!tool);
      return { tools, reason: tools.length ? 'available' : 'unavailable_in_context' };
    }
    if (!deps.readRuntime) return { tools: [] as ToolInfo[], reason: 'runtime_discovery_unavailable' };
    const runtime = payload(await deps.readRuntime({ server: control.server, category: control.server === 'cindy_scheduler' ? 'scheduler' : 'ssh' }).catch(() => undefined));
    if (!runtime?.ok) return { tools: [] as ToolInfo[], reason: 'unavailable_in_context' };
    const discovery = payload(runtime.discovery);
    const all = Array.isArray(discovery?.tools) ? discovery.tools as ToolInfo[] : [];
    const tools = all.filter(tool => control.tools?.includes(tool.name));
    if (detail) return { tools: await Promise.all(tools.map(async tool => {
      const read = payload(await deps.readRuntime!({ server: control.server, toolName: tool.name }).catch(() => undefined));
      const described = payload(read?.discovery);
      return described?.ok && described.tool ? described.tool as unknown as ToolInfo : tool;
    })), reason: tools.length ? 'available' : 'unavailable_in_context' };
    return { tools, reason: tools.length ? 'available' : 'unavailable_in_context' };
  }
  return async (query: ControlQuery): Promise<Record<string, unknown>> => {
    if (query.key && query.toolQuery) return error('INVALID_ARGS', 'key 与 toolQuery 不能同时使用。');
    if (query.operation && !query.key) return error('INVALID_ARGS', 'operation 需要明确的 key。');
    if (query.category && !domains.some(([id]) => id === query.category)) return error('UNKNOWN_DOMAIN', '请查询 control 目录取得领域 ID。');
    const represented = new Set(CONTROL_CATALOG.filter(item => item.server === 'cindy_helper').flatMap(item => item.tools ?? []));
    const nativeDomains: Record<string, string> = { settings: 'application', bots: 'teammates', control: 'tasks', history: 'tasks', handoff: 'tasks', skills: 'tools-and-extensions', app_update: 'application' };
    const allowed = await deps.allowedNames();
    const native = deps.registry.list().filter(tool => !represented.has(tool.name) && allowed.has(tool.name))
      .map(tool => helper(`native.${tool.name}`, nativeDomains[tool.category] ?? 'application', tool.name,
        tool.description.slice(0, 180), [tool.name], [tool.name, ...(nativeAliases[tool.name] ?? [])]));
    const catalog = [...CONTROL_CATALOG, ...native];
    const next = (key: string) => ({ server: 'cindy_helper', tool: 'list_tools', args: { key } });
    if (query.key) {
      if (query.cursor) return error('INVALID_ARGS', '单项详情不接受列表游标。');
      const control = catalog.find(item => item.key === query.key);
      if (!control || (query.category && query.category !== control.domain)) return error('UNKNOWN_CONTROL', '未找到能力；用 list_tools({query}) 搜索。');
      if (query.operation && !control.tools?.includes(query.operation)) return error('UNKNOWN_OPERATION', '请先读取该能力列出的操作。');
      if (control.delegate) return { ok: true, control: { key: control.key, title: control.title, kind: 'delegate', summary: control.summary, availability: 'delegated', next: control.delegate } };
      const scoped = query.operation ? { ...control, tools: [query.operation] } : control;
      const found = await toolsFor(scoped, !!query.operation, allowed);
      const options = found.tools.some(tool => tool.name === 'send_to_session') ? await deps.taskOptions?.() : {};
      const operations = found.tools.map(tool => ({ name: tool.name, ...(tool.name === 'send_to_session' ? options : {}), description: query.operation ? tool.description : tool.description.slice(0, 180),
        call: { server: control.server, tool: 'call_tool', args: { name: tool.name, ...(control.section ? { args: { section: control.section } } : {}) } },
        ...(query.operation ? { inputSchema: tool.inputSchema, schemaComplete: !!tool.inputSchema }
          : { describe: { server: 'cindy_helper', tool: 'call_tool', args: { name: 'get_capabilities', args: { scope: 'control', key: control.key, operation: tool.name } } } }),
      }));
      return { ok: true, control: { key: control.key, domain: control.domain, kind: control.section ? 'settings' : 'operations', title: control.title, summary: control.summary, availability: found.reason,
        scope: '以原生工具 schema 和目标端结果为准；默认本机，不代表发消息的手机。',
        ...(control.notes ? { notes: control.notes } : {}), operations,
        missingOperations: (scoped.tools ?? []).filter(name => !found.tools.some(tool => tool.name === name)),
        definitionRevision: hash([control, operations]),
        ...(control.section ? { settingsSchema: { server: 'cindy_helper', tool: 'call_tool', args: { name: 'get_app_settings', args: { section: control.section } } } } : {}),
        recovery: '恢复默认、撤销和外部操作恢复以领域声明为准；本目录不提供全局事务或回滚。',
      } };
    }
    if (!query.category && !query.toolQuery && !query.cursor) return { ok: true, domains: domains.map(([id, title, summary]) => ({ id, title, summary })),
      next: 'call_tool({name:"get_capabilities",args:{scope:"control",category:<id>}})', coverage: '包含独立界面；每项详情说明实际接通情况，不代表全量设置均已开放。' };
    const term = query.toolQuery?.toLowerCase().trim();
    const actionPhrase = term
      ?.replace(/^(?:请(?:\s*帮我)?[\s,，]*|please[\s,，]+)/u, '')
      .replace(/[\s.!?。！？．…]+$/u, '') ?? '';
    const scoped = catalog.filter(item => !query.category || item.domain === query.category);
    const relevance = term ? rankByQuery(scoped, term) : undefined;
    const score = (item: Control) => {
      if (!term) return 1;
      if (item.key === term) return EXACT_KEY_SCORE;
      if (item.tools?.includes(term)) return EXACT_TOOL_SCORE;
      const matchesPhrase = nativeSearchPhrases[item.key]?.includes(actionPhrase);
      return (matchesPhrase ? PHRASE_SCORE : 0) + (relevance?.get(item) ?? 0);
    };
    const scored = scoped.map(item => ({ item, score: score(item) })).filter(row => row.score > 0);
    const floor = term ? Math.max(...scored.map(row => row.score), 0) * WEAK_MATCH_RATIO : 0;
    const matching = scored.filter(row => row.score >= floor)
      .sort((a, b) => b.score - a.score || a.item.key.localeCompare(b.item.key)).map(row => row.item);
    const fingerprint = hash([deps.scopeKey(), query.category, term, catalog]);
    let offset = 0;
    if (query.cursor) {
      try {
        const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString());
        if (cursor.fingerprint !== fingerprint || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset > matching.length) throw new Error();
        offset = cursor.offset;
      } catch { return error('INVALID_CURSOR', '游标已失效或查询条件已改变，请重新查询。'); }
    }
    const page = matching.slice(offset, offset + 5);
    const items = await Promise.all(page.map(async item => ({ key: item.key, title: item.title, summary: item.summary,
      ...(item.key === 'native.send_to_session' ? await deps.taskOptions?.() : {}),
      availability: item.delegate ? 'delegated' : (await toolsFor(item, false, allowed)).reason,
      next: next(item.key),
    })));
    return { ok: true, items, total: matching.length, complete: offset + items.length >= matching.length,
      nextCursor: offset + items.length < matching.length ? Buffer.from(JSON.stringify({ fingerprint, offset: offset + items.length })).toString('base64url') : null,
      scope: '当前任务工具面；离线或未接通不等于产品不支持。',
      ...(term && matching.length === 0 ? {
        hint: '查询未命中。可缩短关键词，或省略 query 查看可用类目；用 list_tools({category}) 浏览已知类目，或用 list_tools({name}) 查精确工具名。',
      } : {}),
    };
  };
}
