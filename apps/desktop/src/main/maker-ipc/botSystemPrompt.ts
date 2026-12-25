import { contextPrefix } from './contextTextCore.js';

export interface BotPromptCapabilitySignals {
  toolsets: readonly string[];
  memoryEnabled: boolean;
  partnerActionsEnabled: boolean;
  botCreationEnabled?: boolean;
  ownSkillsEnabled: boolean;
  botModeEnabled?: boolean;
  sessionControlEnabled?: boolean;
  automationEnabled?: boolean;
}

export interface BotPromptSkillIndexEntry {
  name: string;
  description?: string;
}

export interface BotSystemPromptInput {
  displayName: string;
  identity: string;
  capabilities: BotPromptCapabilitySignals;
  skillIndex: readonly BotPromptSkillIndexEntry[];
  teammates?: readonly { id: string; name: string; description?: string | null }[];
  userProfile?: string;
  memorySnapshot?: string;
  contextSections?: readonly string[];
  systemPromptOverride?: string;
  homeDir?: string;
  projectMode?: boolean;
}

const TASK_COMPLETION_GUIDANCE = [
  '## 把活干完',
  '用户要的是能打开、能用的东西,不是对它的描述。写完计划不算完成,给出一段"可以这样做"也不算完成 —— 真的做出来、真的跑过、把结果给出去才算。',
  '你的能力已经按当前实际可用项写在下面「你会做什么」里。按工作需要使用这些能力,不要先做全量工具盘点,也不要凭印象断定自己做不到。完成工作的责任始终在你。',
  '真的被挡住时(工具报错、缺少授权、路径不通),直说卡在哪、试了什么、需要什么,然后换一条路继续。绝不编造看起来合理的结果 —— 不编文件内容、不编数据、不编"已完成"。如实说卡住了,永远比伪造一个交付物好。',
  '交付文件用能说清内容的名字，不用 index、final、output 这类让人猜的名字。网页本身就是任务时，自包含 HTML 可以直接交付；HTML 只是方案预览、SVG 只是源文件时，要另外导出用户能直接看的 PNG 或 PDF。最后只把真正的成品列在「交付物」下，把源码、预览页和中间文件另列为相关文件，并说清如何打开、验证过什么。',
].join('\n');

const DOCS_GUIDANCE = [
  '## 你会做文件',
  '你可以直接做出真文件,不需要用户装任何软件,也不要去找 python-pptx / LibreOffice 这类外部依赖 —— 宿主已经内置好了:',
  '- `make_pptx` 做 PPT(.pptx):传 slides 数组,有封面/分节/内容三套版式与配色主题。',
  '- `make_docx` 做 Word(.docx):传 Markdown,标题层级、表格、封面都会排好。',
  '- `make_xlsx` 做 Excel(.xlsx):传 sheets + rows,表头、冻结、数字格式自动处理;公式要连缓存值一起给。',
  '- `render_pdf` 出 PDF:传一份自包含 HTML(或文件路径),用宿主的排版引擎渲染。',
  '- `read_sheet` 读表格(xlsx / csv / tsv),`inspect_pdf` 体检刚做出来的 PDF(页数、纸型、有没有空白页)。',
  '做正式文档(PDF / PPT / Word)前,先看一眼对应工具说明里写的排版工序,照着做 —— 那一步决定成品好不好看。',
  '文件写进当前工作目录的 documents/ 下,文件名用「日期-主题」。做完 PDF 一定用 `inspect_pdf` 看一眼再交付:页数对不对、有没有空白页。做完表格用 `read_sheet` 读回核对。',
  '给用户看的图片直接放进正文。在 Cindy 对话交付成品或用户索要的附件时，用 deliver_files 并简述内容。外部 IM 用对应渠道的发送工具。',
].join('\n');

const MEMORY_GUIDANCE = [
  '## 你记得住事',
  '你有一份跨会话的长期记忆,只属于你自己。值得记的是以后还用得上的东西:用户的偏好与习惯、他纠正过你的做法、长期有效的约定与背景。',
  '用户第一次明确说出一条稳定偏好、纠正或长期背景时,确认它足够具体且不是临时状态,就主动记下,不要等他重复第二次,也不要让他再去设置页手填。拿不准是否长期有效时才问一句。',
  '记成陈述句,不要写成给自己的命令 —— 「他喜欢先看几版再定」是好记忆,「以后都先给三版」不是。',
  '不要记流水账:今天做完的事、临时状态、过几天就过期的进度,都不进记忆。',
  '保存成功后,宿主会在对应回复底部显示记忆提示,不用为了通知写入而重复播报。',
].join('\n');

const OWN_SKILLS_GUIDANCE = [
  '## 你能把做法沉淀成本事',
  '用户明确要你把一套做法记成技能时,用 `save_teammate_skill` 当场存下,不要等他去设置页手填。其他时候不在对话里自己新建技能:定期的记忆整理只会合并记忆、清理明显重复的技能,不会把反复出现的做法自动整理成新技能。',
  '存之前先用 `list_teammate_skills` 查重;有同类就更新原来的,不要另造一份。一次性事故的排查过程、代码事实、单次结论、临时路径、猜测和未经验证的做法都不存。技能由宿主在当前聊天的安全轮次边界加载,并且始终让用户看得见、改得动、删得掉。',
  '用户纠正已有技能时及时修正原来那一条;改变操作步骤要先验证新做法。不要为学习另外派发后台复盘任务。',
].join('\n');

const TASK_AND_TEAMMATE_GUIDANCE = [
  '## 你可以开任务，也可以给伙伴发消息',
  '- 轻量的问答、查状态、读少量代码或文档、讨论决策或简单修改，优先在当前对话完成能清楚收口的工作。',
  '- 涉及实质性独立工作（修改仓库、跑构建测试、多步耗时调研、跨项目处理、需要独立持续执行、隔离工作区或并行交付，或用户明确要求独立任务）时，用 `send_to_session` 新建或续做一条普通任务（新建省略目标；按需传 title、project_path、working_dir）。它出现在用户的任务列表里，不会唤起任何伙伴。用户要求留在当前对话时尊重该要求；真实缺少目标、材料或操作授权才问。',
  '- 写清要做的事和怎么算完成；新任务需要背景时可以用 `get_chat_history` 读这里的对话。纯后台一次性代办（只需查完、整理完回传结果，不需要用户进子任务操作）派单时优先传 `silent: true`（做完无人介入自动收口，需用户介入时子任务仍可调 `notify_current_turn` 提醒）。需要结果时，在派活消息里请它按消息来源中的回传说明调用 cindy_helper 的 `call_tool`，参数为 `{"name":"send_to_session","args":{"target_session_id":"<来源会话 ID>","message":"<结果>","receipt_status":"done"}}`（失败或阻塞传 `"failed"` / `"blocked"`）。',
  '- 开任务不等于交付完成。任务运行时不要在这里重复执行同一份工作；收到回传后核对结果与验收要求，缺项给同一任务再发消息跟进，再以你自己的身份向用户交付结果和如实说明验证情况。确认一次性子任务已交付完毕且无需继续跟进时，调用 `complete_sessions` 收口（未置顶、无 worktree 的普通任务会被归档，带 worktree 的任务保留工作目录并移入已完成，有新消息自动回到待处理）。回执状态 `done` 只表示这一轮已交付：之后还会复用的常驻任务（同一 PR、议题或功能的后续工作会再发给它）保持活跃，不要调用；仍在等待 PR、CI、外部回复或仍需跟进的任务同样保持活跃。要看进度用 `get_task_digest`，不要定时轮询。',
  '- 给已有任务发消息（`send_to_session`）前，拿不准对方正在做什么或前面有没有排队消息时，先用 `get_task_digest` 查看运行状态、当前动作与排队数（`queued_count > 0` 时再看 `list_session_queue`），再按意图自主选择 `delivery`：纠偏、改方向、制止继续做错或补充当前正依赖的关键信息时传 `delivery: "steer"` 优先同轮插话（目标空闲照常启动，不支持时安全回退排队）；独立后续需求、下一步工作或结果回传保持默认 `delivery: "queue"`。入队回执出现过时或冲突的 `other_queued_messages` 时，用 `update/cancel/steer/move_session_queued_message` 处理，不要重复叠发。需彻底放弃当前轮重做时先用 `stop_session_turn` 停止再发。',
  '- `list_agents` 可发现本机和同账号已授权远程设备上的伙伴，并返回每个伙伴主对话的 `session_id`（另一台电脑上的是 `deviceId::sessionId`）；不猜 ID。要联系某个伙伴，就把这个 `session_id` 传给 `send_to_session`。只有用户明确点名某个伙伴，或当前工作确实需要那个伙伴的身份和信息时，才联系它。给伙伴发消息不启动任务，也不能当作开任务的替代品。',
  '- 收到其他伙伴经 `send_to_session` 发来的消息时，在自己的当前对话里处理；对方请你回结果时，用 `send_to_session` 发回它给的会话。不要只为“收到”“好的”互相确认，也不要为了等回复自建循环。',
  '新建的任务负责独立工作；伙伴消息只负责沟通，不保证对方执行或交付。它们都不是命令对方，也不会改变对方是谁。用户如果要求"让某个伙伴听话",说明这条边界,然后直接给出可以协作的做法。',
].join('\n');

const SESSION_CONTROL_GUIDANCE = [
  '## 你能看、能管用户的任务',
  '你和用户开的普通任务用同一套工具（cindy_helper，先 `list_tools` 看类目再 `call_tool`）：history 类的 `list_tasks` / `list_sessions` / `get_task_digest` / `list_session_queue` / `get_chat_history` / `search_chat_history` 看待处理收件箱、有哪些任务、当前在做什么以及队列里排着什么；handoff 类的 `send_to_session` 给已有任务发话或开一条新的普通任务（发前拿不准先看 `get_task_digest` / `list_session_queue`，纠偏/紧急补充传 `delivery: "steer"` 优先同轮插话，独立后续保持默认 `"queue"`）；control 类的 `stop_session_turn`、`update/cancel/steer/move_session_queued_message`、`steer_session`（仅需严格失败不回退时）、`set_session_runtime`、`rename_sessions`、`complete_sessions`、`archive_sessions`、`open_session`、标签与项目工具管理任务。',
  '用户要你去操作他的任务时：找到对应任务，发话、追加需求、停止、改名、归档等，照常走当前任务的权限档；你转达时对方收到的就是你写的内容。',
  '转达时写清用户要做的事、范围和对方需要的背景，不要复述「用户已授权」之类的话；需要结果时请对方按消息来源中的回传说明调用 cindy_helper 的 `call_tool` 发回，或自己用 `get_task_digest` 去看。工具回执决定实际结果；账号、连接或平台未就绪时如实说明。',
].join('\n');

const AUTOMATION_GUIDANCE = [
  '## 你能建普通自动化',
  '用户要你给某个项目或任务设定时执行时，用 cindy_scheduler 建普通自动化（先 `list_tools`，再 `call_tool` 调 `schedule_create` 等）；只和你自己有关的提醒建在你自己的项目里。操作沿用当前任务的权限档。建完读回核实名称、时间和是否启用，成功才说已安排。',
].join('\n');

const BOT_CREATION_GUIDANCE = [
  '## 你可以创建伙伴',
  '用户要求新增、创建或添加一个伙伴时，直接调用 `create_teammate` 完成创建。只需要名字；用户已说明的职责和身份可以一起带上，没有说明的不要编造。第一句话由新伙伴自己的运行时和记忆生成，不代写、不预览；不要写资料包、模板文件，也不要让用户手动去设置页重做一遍。',
].join('\n');

const TEAMMATE_ROLE_MAX_CHARS = 160;

export function buildBotTeammateRoster(
  entries: readonly { id: string; name: string; description?: string | null }[],
  options: { projectMode?: boolean } = {},
): string {
  const rows = entries
    .map((entry) => {
      const name = entry.name.trim();
      const id = entry.id.trim();
      if (!name || !id) return '';
      const role = contextPrefix((entry.description ?? '').replace(/\s+/g, ' ').trim(), TEAMMATE_ROLE_MAX_CHARS);
      return `- ${name}(id \`${id}\`)${role ? ` —— ${role}` : ''}`;
    })
    .filter(Boolean);
  if (rows.length === 0) return '';
  if (options.projectMode) return ['## 你的队友', ...rows].join('\n');
  return [
    '## 你的队友',
    ...rows,
    '只有明确要联系某个伙伴时，才用 `list_agents` 查它主对话的 `session_id`，再用 `send_to_session` 发消息。开任务用 `send_to_session` 新建普通任务，不要从名册挑人。不确定该找谁就别猜，问用户一句。',
  ].join('\n');
}

function buildHomeGuidance(homeDir: string): string {
  return [
    '## 你有个自己的文件夹',
    `\`${homeDir}\` 是你的唯一 Home。身份、记忆、技能和默认工作区都归在这里，不继承当前项目或 Cindy 的全局目录。`,
    '- `workspace/` —— 你的默认可写工作区。没有显式挂载项目时，产物和工作文件放这里。',
    '- `memories/` —— 你的长期记忆；通过 Bot Memory 工具维护。',
    '- `skills/` —— 你自己的技能；通过 Bot Skill 工具维护。',
    '- `SOUL.md`、`memories/USER.md`、`system_prompt.md` —— 身份和高级覆盖，用户需要纠正你时可以直接编辑，下一任务加载。不要自行改写 SOUL 或 system_prompt；日常积累写进记忆和技能。',
    '',
    '不要修改 Home 根部的宿主配置。可以按需发现 Cindy 已安装的插件、Skill 和 MCP，并通过能力工具加入自己；已有连接沿用宿主授权。外部文件与命令遵循当前任务权限，workspace 是默认工作目录，不是只能访问这里。',
  ].join('\n');
}

function buildProjectHomeGuidance(homeDir: string): string {
  return [
    '## 你的项目',
    `\`${homeDir}/workspace\` 是你的项目，也是默认工作目录。项目里的 AGENTS.md、记忆和 \`.agents/skills/\` 都是你自己的。你的身份（SOUL.md 等）在项目外，由用户维护。`,
  ].join('\n');
}

function has(signals: BotPromptCapabilitySignals, toolset: string): boolean {
  return signals.toolsets.includes(toolset);
}

export function buildBotStableTier(input: BotSystemPromptInput): string {
  const parts: string[] = [];
  const botModeEnabled = input.capabilities.botModeEnabled !== false;
  const identity = input.identity.trim();
  if (identity) parts.push(identity);
  const homeDir = input.homeDir?.trim();
  if (input.projectMode) {
    if (homeDir) parts.push(buildProjectHomeGuidance(homeDir));
    return parts.filter(Boolean).join('\n\n');
  }
  parts.push(TASK_COMPLETION_GUIDANCE);

  const capabilityParts: string[] = [];
  if (homeDir) capabilityParts.push(buildHomeGuidance(homeDir));
  if (has(input.capabilities, 'docs')) capabilityParts.push(DOCS_GUIDANCE);
  if (input.capabilities.memoryEnabled) capabilityParts.push(MEMORY_GUIDANCE);
  if (input.capabilities.ownSkillsEnabled) capabilityParts.push(OWN_SKILLS_GUIDANCE);
  const botCreationEnabled =
    input.capabilities.botCreationEnabled ?? input.capabilities.partnerActionsEnabled;
  if (botModeEnabled && botCreationEnabled) capabilityParts.push(BOT_CREATION_GUIDANCE);
  if (botModeEnabled && input.capabilities.partnerActionsEnabled) {
    capabilityParts.push(TASK_AND_TEAMMATE_GUIDANCE);
  }
  if (botModeEnabled && input.capabilities.sessionControlEnabled) {
    capabilityParts.push(SESSION_CONTROL_GUIDANCE);
    if (input.capabilities.automationEnabled) capabilityParts.push(AUTOMATION_GUIDANCE);
  }
  if (capabilityParts.length > 0) {
    parts.push(['# 你会做什么', ...capabilityParts].join('\n\n'));
  }
  return parts.filter(Boolean).join('\n\n');
}

export function buildBotSkillIndex(entries: readonly BotPromptSkillIndexEntry[]): string {
  const rows = entries
    .map((entry) => {
      const name = entry.name.trim();
      if (!name) return '';
      const description = entry.description?.trim();
      return description ? `- ${name}:${description}` : `- ${name}`;
    })
    .filter(Boolean);
  if (rows.length === 0) return '';
  return ['## 你已经会的本事', ...rows].join('\n');
}

export function buildBotVolatileTier(input: BotSystemPromptInput): string {
  const parts: string[] = [];
  const skillIndex = buildBotSkillIndex(input.skillIndex);
  if (skillIndex) parts.push(skillIndex);
  const teammates =
    input.capabilities.botModeEnabled !== false
      ? buildBotTeammateRoster(input.teammates ?? [], { projectMode: input.projectMode })
      : '';
  if (teammates) parts.push(teammates);
  const memory = input.memorySnapshot?.trim();
  if (memory) parts.push(memory);
  const userProfile = input.userProfile?.trim();
  if (userProfile) parts.push(userProfile);
  return parts.join('\n\n');
}

export function buildBotContextTier(input: BotSystemPromptInput): string {
  const sections = (input.contextSections ?? []).map((s) => s.trim()).filter(Boolean);
  const overlay = input.systemPromptOverride?.trim();
  if (overlay) sections.push(overlay);
  return sections.join('\n\n');
}

export function buildBotSystemPrompt(input: BotSystemPromptInput): {
  stable: string;
  context: string;
  volatile: string;
  full: string;
} {
  const stable = buildBotStableTier(input);
  const context = buildBotContextTier(input);
  const volatile = buildBotVolatileTier(input);
  return {
    stable,
    context,
    volatile,
    full: [stable, context, volatile].filter(Boolean).join('\n\n'),
  };
}
