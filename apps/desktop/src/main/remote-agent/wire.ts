/**
 * 远程 Agent 的载荷编解码(两端共用)。
 *
 * maker-core 的启动选项与发送选项里有回调、AbortSignal 和 Symbol 键(只有本进程主线程能附上的
 * 证明)，不能原样过设备互联。这里把它们换成可序列化的描述：
 *  - 回调 → 标记位，被控端调用时作为反向请求回到控制端执行；
 *  - Symbol 键 → `cindy` 子对象，被控端解码后重新附到 Symbol 键上(请求来自已鉴权的同账号
 *    控制端主进程，与本机主进程附上这些证明的前提一致。供应商分享的受邀者同样还原：这些证明
 *    只影响受邀者自己电脑上的权限判断与确认，工具执行仍经它自己电脑的执行器把关)；
 *  - 每轮权限策略 → 已知策略按名字还原(两端同一份代码)，认不出的一律按「全部确认」还原；
 *  - 消息里的图片 → 字节随载荷带过去，被控端写到本次任务的附件目录再引用。
 * 被控端解码时按最小合同校验类型，不认识的字段丢弃。
 */
import { createHash } from 'node:crypto';
import {
  ASYNC_QUESTION_ANSWER,
  LOCAL_AGENT_CLIENT,
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  INHERITED_CAPABILITY_SELECTION,
  MAIN_OWNED_SEND_CONTEXT,
  type SendOptions,
  type StartSessionOptions,
  type TurnPermissionOrigin,
  type TurnPermissionPolicy,
  type UserContentBlock,
  type UserMessage,
} from '@cindy/maker-core';
import {
  projectAutoReviewUserReferences,
  type AutoReviewUserIntent,
} from '@cindy/maker-shared/auto-review-intent';
import { REMOTE_AGENT_RELAY_KEY_PATTERN, type RemoteAgentKind } from '@cindy/device-link';

import {
  channelForceConfirmMutatingToolCall,
  channelForceConfirmToolCall,
  channelGuestForceConfirmMutatingToolCall,
  channelGuestForceConfirmToolCall,
  sharedTaskGuestForceConfirmToolCall,
} from '../im/shared/channelToolPolicy';
import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget';

export const REMOTE_AGENT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_PROJECT_FILES = 512;
/** 个人配置(含旧运行端收到的托管 Skill)的文件数上限：超过时旧运行端拒绝整个打开。 */
export const REMOTE_AGENT_MAX_PERSONAL_FILES = MAX_PROJECT_FILES;
const MAX_TEXT = 512 * 1024;

// ─── 通用校验 ────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optString(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown, maxItems = 256): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 4096);
  return items.length === value.length ? items : undefined;
}

/** JSON 往返：丢掉函数、Symbol 键与 undefined，保证能过设备互联。 */
function jsonSafe(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

function prune<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

// ─── 打开任务 ────────────────────────────────────────────────────

/** 任务所在电脑的工作区描述(给 Agent 的提示与执行器边界用)。 */
export interface RemoteAgentWireWorkspace {
  workingDir: string;
  extraDirs: string[];
  writableDirs: string[];
  platform: NodeJS.Platform;
  shell: string;
  osVersion?: string;
  homeDir?: string;
  isGitRepo: boolean;
}

/** 同步到 Agent 所在电脑影子目录的项目说明类小文件(相对工作目录、`/` 分隔)。 */
export interface RemoteAgentWireFile {
  path: string;
  data: string;
}

export interface RemoteAgentWireStartOptions {
  /** Negotiated external-application isolation. No controller URL, token or path. */
  localApplication?: { mcpName: string; hostToolsOnly: boolean; storageKey: string };
  model: string;
  providerId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  thinkingEnabled?: boolean;
  userPrompt?: string;
  botProfilePrompt?: string;
  botProfileContextPrompt?: string;
  botUserProfilePrompt?: string;
  makerMemoryEnabled?: boolean;
  /** 记忆开关由伙伴自己的设置决定；旧被控端解码时丢弃。 */
  makerMemorySwitchOwned?: boolean;
  makerMemoryScopeKey?: string;
  makerMemoryIndexSnapshot?: string;
  /** Optional project file locator; older executors retain their legacy tool-based recall. */
  makerMemoryProjectDir?: string;
  /** 本机(任务所在电脑)的插件花名册段；旧控制端不带，旧被控端解码时丢弃。 */
  ghostRosterSnapshot?: string;
  permissionMode?: string;
  planMode?: boolean;
  displayReasoning?: string;
  resumeSessionId?: string;
  codexHistoryHasProductPrompt?: boolean;
  vendorOptions?: Record<string, unknown>;
  /** 控制端注入了 invalid-resume CAS 回调。 */
  invalidResumeCallback?: boolean;
  /**
   * 任务的工作上下文预算(tokens)。控制端收敛不出值时带的是保存值，执行端启动内置引擎前按本机线路
   * 再收敛一次(host/hostedStartOptions.ts)。旧执行端解码时丢弃，旧控制端不带，两个方向都兼容。
   */
  contextWindowBudget?: number;
}

/** 项目上级目录里的说明文件(相对工作目录向上 up 级)。 */
export interface RemoteAgentWireAncestorFile {
  up: number;
  name: string;
  data: string;
}

/**
 * 项目各级上级目录里有没有 Codex 沿上级目录查找的那几个名字(`.git`、插件清单目录等)，打开任务时一次带过去：
 * 被控端对不存在的直接回答「不存在」，不再逐个经设备互联往返。只报这几个名字存不存在，Agent 本来就能逐个
 * 查到，不多泄露上级目录里的其它内容。
 */
export interface RemoteAgentWireAncestorMarkers {
  /** 控制端检查过的名字：新旧版本的名单可能不同，被控端只按这里列出的判断。 */
  names: string[];
  /** 各级上级目录(up 从 1 起，到根目录为止)里存在的名字；没列出的级别按不知道处理。 */
  levels: Array<{ up: number; present: string[] }>;
}

/**
 * Claude Code 说明文件里 `@` 导入的文件(controller/projectFiles.ts collectInstructionImports)。
 * `workspace`：相对影子目录(可带 `..`，落在工作目录的各级上级目录镜像里，须在虚拟工作区根内)；
 * `session`：相对会话目录(个人说明所在的那一级，只放 ~/.claude 下被个人说明导入的文件)。
 */
export interface RemoteAgentWireImportFile {
  base: 'workspace' | 'session';
  path: string;
  data: string;
}

/** 你这台的个人配置(用户级)，在那台电脑上以项目级配置的形式提供给 Agent。 */
export interface RemoteAgentWirePersonal {
  /** 个人说明(Claude Code 的 ~/.claude/CLAUDE.md)：放在影子目录最外层，最先加载、优先级最低。 */
  memory?: string;
  /**
   * 个人 Skill / 子代理 / 命令 / 规则(相对影子目录的路径，如 `.claude/skills/x/SKILL.md`；Codex / Pi 的个人
   * Skill 在 `.agents/skills`、`.codex/skills`)；项目里有同名的以项目为准。
   */
  files: RemoteAgentWireFile[];
  /** 个人权限规则(并入项目 local 设置)。 */
  permissions?: { allow?: string[]; deny?: string[]; ask?: string[] };
  /** 个人说明(Codex 的 AGENTS.md 等)：写进给 Agent 的环境说明。 */
  instructions?: string;
  /**
   * 你这台本次可用的 Cindy 托管 Skill(内置与插件带的，已按你这台的启用状态与伙伴授权过滤)。文件随 `files`
   * 放在 Agent 找项目 Skill 的位置(`dir`，如 `.claude/skills/cindy-pr`)，旧运行端当项目 Skill 加载。
   * 字段存在(含空数组)时，新运行端以它为准，不再加载自己的托管 Skill；Claude Code 改挂到
   * {@link managedSkillPluginLayout} 的插件目录，保持 `cindy:pr` 这样的命名。缺省时沿用运行端原规则。
   */
  managedSkills?: RemoteAgentWireManagedSkill[];
  /**
   * 对方声明了 `caps.managedSkills` 时，托管 Skill 的文件放这里(不占 `files` 的额度)；每个文件都在某个
   * `managedSkills[].dir` 之下。旧运行端不会收到它。
   */
  managedFiles?: RemoteAgentWireFile[];
}

export interface RemoteAgentWireManagedSkill {
  /** 本机的 Claude 命令名 `<插件>:<Skill>`，如 `cindy:pr`。 */
  command: string;
  /** 文件在影子目录里的位置(个人 Skill 目录下的一级，见 {@link managedSkillDir})。 */
  dir: string;
  /** 内容指纹(见 managedSkillDigest.ts)。 */
  digest?: string;
  /** 与对方 `caps.managedSkills.digests` 里的指纹相同：没带文件，对方复制自己那份(指纹仍要一致)。 */
  reuse?: true;
}

/** 新运行端单独给托管 Skill 的文件额度。 */
export const MAX_MANAGED_SKILL_FILES = 2048;
/** 同步给对方的单个文件、一批文件的大小上限（项目说明、个人配置；旧运行端的托管 Skill 与个人配置共用后者）。 */
export const REMOTE_AGENT_SYNC_FILE_BYTES = 512 * 1024;
export const REMOTE_AGENT_SYNC_TOTAL_BYTES = 4 * 1024 * 1024;
/** 新运行端单独给托管 Skill 的大小额度。 */
export const MAX_MANAGED_SKILL_BYTES = 16 * 1024 * 1024;
/** `personal.managedSkills` 的条目上限：超过时接收方拒绝整个打开，收集时就要截断。 */
export const MAX_MANAGED_SKILLS = 512;

const MANAGED_SKILL_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `<插件>:<Skill>` 两段都是安全的目录名时返回两段，否则 null。 */
export function parseManagedSkillCommand(command: string): { plugin: string; skill: string } | null {
  const [plugin, skill, extra] = command.split(':');
  return extra === undefined && plugin && skill && MANAGED_SKILL_PART.test(plugin) && MANAGED_SKILL_PART.test(skill)
    ? { plugin, skill }
    : null;
}

/**
 * 托管 Skill 的文件在影子目录里的位置：Agent 找项目 Skill 的目录下 `<插件>-<Skill>`。名字本身可以含 `-`，
 * 两个命令可能拍平成同一个名字（`a-b:c` 与 `a:b-c`）：名字里有 `-` 时追加整条命令的短哈希，保证不同命令不同目录，
 * 同一条命令每次都得到同一个目录。`forceHash`：普通名字已被项目或个人的同名 Skill 占用时，换成带哈希的目录共存。
 */
export function managedSkillDir(kind: RemoteAgentKind, command: string, forceHash = false): string | null {
  const parts = parseManagedSkillCommand(command);
  if (!parts) return null;
  const ambiguous = forceHash || parts.plugin.includes('-') || parts.skill.includes('-');
  const name = ambiguous
    ? `${parts.plugin}-${parts.skill}-${createHash('sha256').update(command).digest('hex').slice(0, 8)}`
    : `${parts.plugin}-${parts.skill}`;
  return `${kind === 'claude-code' ? '.claude/skills' : '.agents/skills'}/${name}`;
}

/** 新运行端给 Claude Code 挂的插件目录(相对影子目录)：插件根与其中这个 Skill 的目录。 */
export function managedSkillPluginLayout(command: string): { root: string; dir: string } | null {
  const parts = parseManagedSkillCommand(command);
  if (!parts) return null;
  const root = `.cindy/managed-skills/${parts.plugin}`;
  return { root, dir: `${root}/skills/${parts.skill}` };
}

export function assertRemoteRuntimeSelectionReceipt(value: unknown, expected: {
  deviceId?: string; providerId?: string | null; requestedModel: string; wireModelId?: string;
  effort: unknown; fastMode: unknown;
}, actualModel?: string): void {
  if (!value || typeof value !== 'object' || !expected.deviceId || !expected.providerId ||
      !('deviceId' in value) || value.deviceId !== expected.deviceId ||
      !('providerId' in value) || value.providerId !== expected.providerId ||
      !('requestedModel' in value) || value.requestedModel !== expected.requestedModel ||
      !('model' in value) || typeof value.model !== 'string' || !value.model ||
      (value.model !== expected.requestedModel && value.model !== expected.wireModelId) ||
      (actualModel !== undefined && actualModel !== value.model) ||
      !('effort' in value) || value.effort !== expected.effort ||
      !('fastMode' in value) || value.fastMode !== expected.fastMode) {
    throw new Error('[REMOTE_AGENT_RUNTIME_UNCONFIRMED] The execution computer did not confirm the selected runtime settings.');
  }
}

export interface RemoteAgentOpenPayload {
  requireRuntimeSelection?: true;
  /** Controller can acknowledge durable image delivery; absent on legacy controllers. */
  acceptsImageDeliveryReceipts?: boolean;
  acceptsNativeHistoryBackup?: boolean;
  /** Receiver can preserve budget-omitted attachments in the owning task. */
  acceptsAttachmentPreservation?: boolean;
  /** Task Host clear generation, preserved through provider-group relays. */
  imageDeliveryEpoch?: number;
  /** 控制端任务 id。 */
  sessionId: string;
  /** 能力增量：Agent 使用本机虚拟工作区；新控制端在 open 前必须确认对端 caps 支持。 */
  virtualWorkspace?: boolean;
  /**
   * 这个任务已由供应商组分配到这台(docs/product-rules/provider-groups.md §4 防转圈)：直接在这台运行，
   * 不再进入这台自己的供应商组。可选字段，旧版本解码时丢弃(它本来没有组)。
   */
  groupAssigned?: boolean;
  /**
   * 供应商组的组所在电脑替受邀者中转过来的任务：组所在电脑为这个受邀者取的不透明键。被控端按受邀者
   * 隔离运行，会话记录与目录按(控制端, relay)分开。只发给 caps 声明了 guestRelay 的电脑。
   */
  relay?: string;
  /** Capability-negotiated reverse checks against the original sharing member. */
  relayModelAccess?: boolean;
  /**
   * 供应商组转分享：组所在电脑把受邀者的任务转给分享来的组内电脑时，带上这个受邀者(按账号)的转分享键，
   * 与组所在电脑经 op `reshare` 报上去的键相同。那台电脑的拥有者同意过这个人才运行；没同意或没带时拒绝。
   * 只发给分享来的组内电脑；旧版本解码时丢弃。
   */
  reshareKey?: string;
  /**
   * 任务所在电脑支持「需要换一台」(docs/product-rules/provider-groups.md §6.1 分享的人)：组所在电脑中转的
   * 任务在组内电脑上因电脑本身的原因失败时，先在事件流里发一个 `providerGroupSwitch` 状态(一次性凭证)
   * 再转出错误，任务所在电脑据此自动交接后重新打开。只有声明了的电脑才会收到这个状态。
   */
  acceptsGroupSwitch?: boolean;
  /** 自动交接后重新打开时带回的那张一次性凭证：组所在电脑据此避开出问题的那台。 */
  groupSwitchToken?: string;
  /** The owner must confirm the current direct assignment was handed off before opening. */
  requireGroupSwitchToken?: true;
  options: RemoteAgentWireStartOptions;
  workspace: RemoteAgentWireWorkspace;
  projectFiles: RemoteAgentWireFile[];
  /** 项目上级目录里的说明文件。 */
  ancestorFiles: RemoteAgentWireAncestorFile[];
  /** 项目上级目录里有没有 Codex 要找的那几个名字；旧控制端不带，旧被控端解码时丢弃。 */
  ancestorMarkers?: RemoteAgentWireAncestorMarkers;
  /** 说明文件里 `@` 导入的文件；旧被控端不认识，按没有处理。 */
  importFiles?: RemoteAgentWireImportFile[];
  /** 你这台的个人配置。 */
  personal: RemoteAgentWirePersonal;
  /** 控制端经隧道提供的 Cindy MCP 服务名。 */
  mcpServers: string[];
}

/** 上级目录说明文件只认这几个名字，最多向上这么多级。 */
export const ANCESTOR_INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md'] as const;
export const MAX_ANCESTOR_LEVELS = 24;
/**
 * Codex 建线程时在各级上级目录里查找的名字(固定 Codex 0.159.2 实测：每级 `.git` 与三种插件清单目录；
 * 项目根在上级时还会查 `.agents`、`.codex` 与说明文件)。控制端按它报告各级有没有。
 */
export const ANCESTOR_MARKER_NAMES = [
  '.git', '.agents', '.codex', '.codex-plugin', '.claude-plugin', '.cursor-plugin', 'AGENTS.md', 'AGENTS.override.md',
] as const;
/** 解码时接受的名字个数上限(给新版本加名字留余量)。 */
const MAX_ANCESTOR_MARKER_NAMES = 32;
/**
 * 同步到影子目录的项目文件白名单(控制端按它收集；被控端对不受信任的控制端按它复核)：
 * 工作目录根上的说明文件、Claude Code 项目设置(只保留权限规则)，以及这些目录下的
 * Skill / 子代理 / 命令 / 提示词模板。
 */
export const PROJECT_INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md'] as const;
export const PROJECT_SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'] as const;
export const PROJECT_INSTRUCTION_DIRECTORIES = [
  '.claude/skills',
  '.claude/agents',
  '.claude/commands',
  '.claude/rules',
  '.agents/skills',
  '.codex/skills',
  '.pi/skills',
  '.pi/prompts',
] as const;
/** 个人配置只能落在这些子目录下(Codex / Pi 的个人 Skill 放在它们找项目 Skill 的位置)。 */
const PERSONAL_PREFIXES = ['.claude/skills/', '.claude/agents/', '.claude/commands/', '.claude/rules/', '.agents/skills/', '.codex/skills/'];

const START_STRING_FIELDS = [
  'effort', 'userPrompt', 'botProfilePrompt', 'botProfileContextPrompt', 'botUserProfilePrompt',
  'makerMemoryScopeKey', 'makerMemoryIndexSnapshot', 'makerMemoryProjectDir', 'ghostRosterSnapshot', 'permissionMode', 'displayReasoning',
  'resumeSessionId',
] as const;
const START_BOOL_FIELDS = [
  'fastMode', 'thinkingEnabled', 'makerMemoryEnabled', 'makerMemorySwitchOwned', 'planMode', 'codexHistoryHasProductPrompt',
] as const;

/** vendorOptions 里只有这些是可序列化、对另一台电脑有意义的。 */
const VENDOR_OPTION_KEYS = new Set(['source', 'resumeSessionAt', 'forkSession']);

export function encodeStartOptions(opts: StartSessionOptions): RemoteAgentWireStartOptions {
  const record = opts as unknown as Record<string, unknown>;
  const wire: RemoteAgentWireStartOptions = { model: opts.model };
  const client = opts[LOCAL_AGENT_CLIENT];
  if (client) wire.localApplication = {
    mcpName: client.mcpName ?? 'client', hostToolsOnly: client.hostToolsOnly,
    storageKey: createHash('sha256').update(client.storageDirectory ?? opts.sessionId!).digest('hex'),
  };
  if (opts.providerId !== undefined) wire.providerId = opts.providerId;
  for (const key of START_STRING_FIELDS) {
    const value = record[key];
    if (typeof value === 'string') (wire as unknown as Record<string, unknown>)[key] = value;
  }
  for (const key of START_BOOL_FIELDS) {
    const value = record[key];
    if (typeof value === 'boolean') (wire as unknown as Record<string, unknown>)[key] = value;
  }
  if (opts.vendorOptions) {
    const vendor: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(opts.vendorOptions)) {
      if (VENDOR_OPTION_KEYS.has(key) && typeof value !== 'function') vendor[key] = jsonSafe(value);
    }
    if (Object.keys(vendor).length) wire.vendorOptions = vendor;
  }
  if (opts.onInvalidResumeSession) wire.invalidResumeCallback = true;
  const contextWindowBudget = normalizeContextWindowBudget(opts.contextWindowBudget);
  if (contextWindowBudget !== null) wire.contextWindowBudget = contextWindowBudget;
  return wire;
}

export function decodeStartOptions(value: unknown): RemoteAgentWireStartOptions {
  if (!isRecord(value) || typeof value.model !== 'string' || !value.model || value.model.length > 512) {
    throw new Error('REMOTE_AGENT_INVALID');
  }
  const wire: RemoteAgentWireStartOptions = { model: value.model };
  if (value.localApplication !== undefined) {
    const client = value.localApplication;
    if (!isRecord(client) || typeof client.mcpName !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(client.mcpName)
      || client.mcpName === 'cindy_exec' || typeof client.hostToolsOnly !== 'boolean'
      || typeof client.storageKey !== 'string' || !/^[a-f0-9]{64}$/.test(client.storageKey)) throw new Error('REMOTE_AGENT_INVALID');
    wire.localApplication = { mcpName: client.mcpName, hostToolsOnly: client.hostToolsOnly, storageKey: client.storageKey };
  }
  if (value.providerId === null || typeof value.providerId === 'string') wire.providerId = value.providerId as string | null;
  for (const key of START_STRING_FIELDS) {
    const item = optString(value[key]);
    if (item !== undefined) (wire as unknown as Record<string, unknown>)[key] = item;
  }
  for (const key of START_BOOL_FIELDS) {
    const item = optBool(value[key]);
    if (item !== undefined) (wire as unknown as Record<string, unknown>)[key] = item;
  }
  if (isRecord(value.vendorOptions)) {
    const vendor: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value.vendorOptions)) {
      if (VENDOR_OPTION_KEYS.has(key)) vendor[key] = item;
    }
    if (Object.keys(vendor).length) wire.vendorOptions = vendor;
  }
  if (value.invalidResumeCallback === true) wire.invalidResumeCallback = true;
  const contextWindowBudget = normalizeContextWindowBudget(value.contextWindowBudget);
  if (contextWindowBudget !== null) wire.contextWindowBudget = contextWindowBudget;
  return wire;
}

const PLATFORMS = new Set(['aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd']);

function decodeWorkspace(value: unknown): RemoteAgentWireWorkspace {
  if (!isRecord(value)) throw new Error('REMOTE_AGENT_INVALID');
  const workingDir = optString(value.workingDir, 4096);
  const platform = optString(value.platform, 32);
  if (!workingDir || !platform || !PLATFORMS.has(platform)) throw new Error('REMOTE_AGENT_INVALID');
  return {
    workingDir,
    extraDirs: stringArray(value.extraDirs) ?? [],
    writableDirs: stringArray(value.writableDirs) ?? [],
    platform: platform as NodeJS.Platform,
    shell: optString(value.shell, 256) ?? 'bash',
    ...(optString(value.osVersion, 256) ? { osVersion: optString(value.osVersion, 256) } : {}),
    ...(optString(value.homeDir, 4096) ? { homeDir: optString(value.homeDir, 4096) } : {}),
    isGitRepo: value.isGitRepo === true,
  };
}

/** 影子目录里允许出现的相对路径：不能越出、不能是隐藏的 Cindy/git 内部文件。 */
export function isSafeProjectFilePath(relative: string): boolean {
  if (!relative || relative.length > 1024 || relative.includes('\0') || relative.includes('\\')) return false;
  if (relative.startsWith('/') || /^[A-Za-z]:/.test(relative)) return false;
  const parts = relative.split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..') && parts[0] !== '.git';
}

export function decodeOpenPayload(value: unknown): RemoteAgentOpenPayload {
  if (!isRecord(value)) throw new Error('REMOTE_AGENT_INVALID');
  const sessionId = optString(value.sessionId, 128);
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error('REMOTE_AGENT_INVALID');
  const files = Array.isArray(value.projectFiles) ? value.projectFiles : [];
  if (files.length > MAX_PROJECT_FILES) throw new Error('REMOTE_AGENT_INVALID');
  const projectFiles = files.flatMap((item): RemoteAgentWireFile[] => {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
    return isSafeProjectFilePath(item.path) ? [{ path: item.path, data: item.data }] : [];
  });
  const ancestors = Array.isArray(value.ancestorFiles) ? value.ancestorFiles : [];
  if (ancestors.length > MAX_ANCESTOR_LEVELS * ANCESTOR_INSTRUCTION_FILES.length) throw new Error('REMOTE_AGENT_INVALID');
  const ancestorFiles = ancestors.flatMap((item): RemoteAgentWireAncestorFile[] => {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.data !== 'string') return [];
    if (typeof item.up !== 'number' || !Number.isInteger(item.up) || item.up < 1 || item.up > MAX_ANCESTOR_LEVELS) return [];
    return (ANCESTOR_INSTRUCTION_FILES as readonly string[]).includes(item.name)
      ? [{ up: item.up, name: item.name, data: item.data }]
      : [];
  });
  return {
    sessionId,
    ...(value.requireRuntimeSelection === true ? { requireRuntimeSelection: true } : {}),
    ...(value.acceptsImageDeliveryReceipts === true ? { acceptsImageDeliveryReceipts: true } : {}),
    ...(value.acceptsNativeHistoryBackup === true ? { acceptsNativeHistoryBackup: true } : {}),
    ...(value.acceptsAttachmentPreservation === true ? { acceptsAttachmentPreservation: true } : {}),
    ...(typeof value.imageDeliveryEpoch === 'number' && Number.isSafeInteger(value.imageDeliveryEpoch) && value.imageDeliveryEpoch >= 0
      ? { imageDeliveryEpoch: value.imageDeliveryEpoch } : {}),
    ...(value.virtualWorkspace === true ? { virtualWorkspace: true } : {}),
    ...(value.groupAssigned === true ? { groupAssigned: true } : {}),
    ...(typeof value.relay === 'string' && REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.relay) ? { relay: value.relay } : {}),
    ...(value.relayModelAccess === true ? { relayModelAccess: true } : {}),
    ...(typeof value.reshareKey === 'string' && REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.reshareKey)
      ? { reshareKey: value.reshareKey }
      : {}),
    ...(value.acceptsGroupSwitch === true ? { acceptsGroupSwitch: true } : {}),
    ...(typeof value.groupSwitchToken === 'string' && REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.groupSwitchToken)
      ? { groupSwitchToken: value.groupSwitchToken }
      : {}),
    ...(value.requireGroupSwitchToken === true ? { requireGroupSwitchToken: true as const } : {}),
    options: decodeStartOptions(value.options),
    workspace: decodeWorkspace(value.workspace),
    projectFiles,
    ancestorFiles,
    ...decodeAncestorMarkers(value.ancestorMarkers),
    ...decodeImportFiles(value.importFiles),
    personal: decodePersonal(value.personal),
    mcpServers: (stringArray(value.mcpServers, 128) ?? []).filter((name) => /^[a-z0-9_-]{1,64}$/i.test(name)),
  };
}

/** 导入文件的相对路径：和项目文件一样，只是允许 `..`(落点由被控端按根目录再核对)。 */
export function isSafeImportPath(relative: string): boolean {
  if (!relative || relative.length > 1024 || relative.includes('\0') || relative.includes('\\')) return false;
  if (relative.startsWith('/') || /^[A-Za-z]:/.test(relative)) return false;
  return relative.split('/').every((part) => part !== '' && part !== '.');
}

/** 上级目录标记名只能是单个路径段。 */
function isMarkerName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && value !== '.' && value !== '..'
    && !/[\\/\0:]/.test(value);
}

/**
 * 格式不对的整段丢掉(按没带处理，被控端照常转发每次查询)：宁可慢，不能把存在的路径答成不存在。
 */
function decodeAncestorMarkers(value: unknown): { ancestorMarkers?: RemoteAgentWireAncestorMarkers } {
  if (!isRecord(value) || !Array.isArray(value.names) || !Array.isArray(value.levels)) return {};
  if (value.names.length > MAX_ANCESTOR_MARKER_NAMES || value.levels.length > MAX_ANCESTOR_LEVELS) return {};
  if (!value.names.every(isMarkerName)) return {};
  const names = [...new Set(value.names)];
  const seen = new Set<number>();
  const levels: RemoteAgentWireAncestorMarkers['levels'] = [];
  for (const item of value.levels) {
    if (!isRecord(item) || !Array.isArray(item.present)) return {};
    const { up } = item;
    if (typeof up !== 'number' || !Number.isInteger(up) || up < 1 || up > MAX_ANCESTOR_LEVELS || seen.has(up)) return {};
    if (!item.present.every((name) => isMarkerName(name) && names.includes(name))) return {};
    seen.add(up);
    levels.push({ up, present: [...new Set(item.present as string[])] });
  }
  return names.length && levels.length ? { ancestorMarkers: { names, levels } } : {};
}

function decodeImportFiles(value: unknown): { importFiles?: RemoteAgentWireImportFile[] } {
  if (!Array.isArray(value)) return {};
  if (value.length > MAX_PROJECT_FILES) throw new Error('REMOTE_AGENT_INVALID');
  const importFiles = value.flatMap((item): RemoteAgentWireImportFile[] => {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
    if (item.base !== 'workspace' && item.base !== 'session') return [];
    return isSafeImportPath(item.path) ? [{ base: item.base, path: item.path, data: item.data }] : [];
  });
  return importFiles.length ? { importFiles } : {};
}

function decodePersonal(value: unknown): RemoteAgentWirePersonal {
  if (!isRecord(value)) return { files: [] };
  const files = Array.isArray(value.files) ? value.files : [];
  if (files.length > MAX_PROJECT_FILES) throw new Error('REMOTE_AGENT_INVALID');
  const personal: RemoteAgentWirePersonal = {
    files: files.flatMap((item): RemoteAgentWireFile[] => {
      if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
      const filePath = item.path;
      return isSafeProjectFilePath(filePath) && PERSONAL_PREFIXES.some((prefix) => filePath.startsWith(prefix))
        ? [{ path: filePath, data: item.data }]
        : [];
    }),
  };
  const memory = optString(value.memory);
  if (memory) personal.memory = memory;
  const instructions = optString(value.instructions);
  if (instructions) personal.instructions = instructions;
  if (isRecord(value.permissions)) {
    const rules = (key: string) => (stringArray(value.permissions && (value.permissions as Record<string, unknown>)[key], 1024) ?? []).slice(0, 512);
    const permissions = { allow: rules('allow'), deny: rules('deny'), ask: rules('ask') };
    if (permissions.allow.length || permissions.deny.length || permissions.ask.length) personal.permissions = permissions;
  }
  if (Array.isArray(value.managedSkills)) {
    if (value.managedSkills.length > MAX_MANAGED_SKILLS) throw new Error('REMOTE_AGENT_INVALID');
    const seen = new Set<string>();
    personal.managedSkills = value.managedSkills.flatMap((item): RemoteAgentWireManagedSkill[] => {
      if (!isRecord(item) || typeof item.command !== 'string' || typeof item.dir !== 'string') return [];
      const parts = parseManagedSkillCommand(item.command);
      // 只认个人 Skill 目录下的一级：运行端会把这个目录整体挪走。
      const valid = parts && isSafeProjectFilePath(item.dir) && item.dir.split('/').length === 3
        && (item.dir.startsWith('.claude/skills/') || item.dir.startsWith('.agents/skills/'));
      if (!valid || seen.has(item.command) || seen.has(item.dir)) return [];
      const digest = typeof item.digest === 'string' && /^[0-9a-f]{64}$/.test(item.digest) ? item.digest : undefined;
      // 复用必须带指纹：对方据此确认自己那份与任务所在电脑的一字不差。
      if (item.reuse === true && !digest) return [];
      seen.add(item.command).add(item.dir);
      return [{ command: item.command, dir: item.dir, ...(digest ? { digest } : {}), ...(item.reuse === true ? { reuse: true as const } : {}) }];
    });
    const managedFiles = Array.isArray(value.managedFiles) ? value.managedFiles : [];
    if (managedFiles.length > MAX_MANAGED_SKILL_FILES) throw new Error('REMOTE_AGENT_INVALID');
    const dirs = personal.managedSkills.filter((skill) => !skill.reuse).map((skill) => `${skill.dir}/`);
    const files = managedFiles.flatMap((item): RemoteAgentWireFile[] => {
      if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
      const filePath = item.path;
      return isSafeProjectFilePath(filePath) && dirs.some((dir) => filePath.startsWith(dir)) ? [{ path: filePath, data: item.data }] : [];
    });
    if (files.length) personal.managedFiles = files;
  }
  return personal;
}

// ─── 用户消息 ────────────────────────────────────────────────────

export interface RemoteAgentWireAttachment {
  /** base64 字节。 */
  data: string;
  ext: string;
}

type WireBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: number; mimeType?: string; managedUrl?: string }
  | { type: 'file'; path: string; mimeType?: string }
  | { type: 'mention'; name: string; path: string; kind?: 'file' | 'dir' | 'agent' };

export interface RemoteAgentWireMessage {
  content: string | WireBlock[];
  attachments: RemoteAgentWireAttachment[];
}

function extensionOf(file: string, mimeType?: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(file);
  if (match) return match[1].toLowerCase();
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/gif') return 'gif';
  if (mimeType === 'image/webp') return 'webp';
  return 'bin';
}

/** 控制端：图片按本机路径读出字节随消息带走；文件与提及只是路径引用，Agent 用工具到本机读。 */
export async function encodeUserMessage(
  message: UserMessage,
  readImage: (path: string) => Promise<Buffer>,
): Promise<RemoteAgentWireMessage> {
  if (typeof message.content === 'string') return { content: message.content, attachments: [] };
  const attachments: RemoteAgentWireAttachment[] = [];
  const content: WireBlock[] = [];
  for (const block of message.content) {
    if (block.type === 'image' && !/^https?:\/\//.test(block.path)) {
      const data = await readImage(block.path);
      if (data.length > REMOTE_AGENT_MAX_ATTACHMENT_BYTES) {
        throw new Error(`Image ${block.path} is too large to send to the other computer.`);
      }
      attachments.push({ data: data.toString('base64'), ext: extensionOf(block.path, block.mimeType) });
      content.push(prune({
        type: 'image' as const,
        attachment: attachments.length - 1,
        mimeType: block.mimeType,
        managedUrl: block.managedUrl,
      }));
    } else if (block.type === 'image') {
      content.push({ type: 'file', path: block.path, mimeType: block.mimeType });
    } else {
      content.push(jsonSafe(block) as WireBlock);
    }
  }
  return { content, attachments };
}

/** 被控端：把附件写到本次任务的附件目录，换成本机路径。 */
export async function decodeUserMessage(
  value: unknown,
  writeAttachment: (data: Buffer, ext: string) => Promise<string>,
): Promise<UserMessage> {
  if (!isRecord(value)) throw new Error('REMOTE_AGENT_INVALID');
  if (typeof value.content === 'string') return { type: 'user', content: value.content };
  if (!Array.isArray(value.content) || value.content.length > 512) throw new Error('REMOTE_AGENT_INVALID');
  const attachments = Array.isArray(value.attachments) ? value.attachments : [];
  const written = new Map<number, string>();
  const blocks: UserContentBlock[] = [];
  for (const raw of value.content) {
    if (!isRecord(raw)) continue;
    switch (raw.type) {
      case 'text':
        if (typeof raw.text === 'string') blocks.push({ type: 'text', text: raw.text });
        break;
      case 'image': {
        const index = optNumber(raw.attachment);
        const attachment = index !== undefined ? attachments[index] : undefined;
        if (!isRecord(attachment) || typeof attachment.data !== 'string') break;
        let file = written.get(index!);
        if (!file) {
          const ext = typeof attachment.ext === 'string' && /^[a-z0-9]{1,8}$/.test(attachment.ext) ? attachment.ext : 'bin';
          const data = Buffer.from(attachment.data, 'base64');
          if (data.length > REMOTE_AGENT_MAX_ATTACHMENT_BYTES) throw new Error('REMOTE_AGENT_INVALID');
          file = await writeAttachment(data, ext);
          written.set(index!, file);
        }
        blocks.push(prune({
          type: 'image' as const,
          path: file,
          mimeType: optString(raw.mimeType, 128),
          managedUrl: optString(raw.managedUrl, 2048),
        }));
        break;
      }
      case 'file':
        if (typeof raw.path === 'string') blocks.push(prune({ type: 'file' as const, path: raw.path, mimeType: optString(raw.mimeType, 128) }));
        break;
      case 'mention':
        if (typeof raw.path === 'string' && typeof raw.name === 'string') {
          const kind = raw.kind === 'file' || raw.kind === 'dir' || raw.kind === 'agent' ? raw.kind : undefined;
          blocks.push(prune({ type: 'mention' as const, name: raw.name, path: raw.path, kind }));
        }
        break;
      default:
        break;
    }
  }
  return { type: 'user', content: blocks };
}

// ─── 发送选项 ────────────────────────────────────────────────────

type WireForceConfirm = 'all' | 'channel' | 'channel-mutating' | 'memory-only';

interface WireTurnPolicy {
  forceConfirm: WireForceConfirm;
  origin: TurnPermissionOrigin;
  confirmationSurface: 'desktop' | 'channel';
  confirmationTimeoutMs?: number;
  autoReviewContext?: unknown;
  stateCallback?: boolean;
  /**
   * 访客轮次: 对 Cindy 记忆的调用也要账号所有者确认 (channelToolPolicy 的 guest 变体)。
   * 可选、只增: 旧版本不认识就忽略, 行为与它原来一致 —— 账号级记忆和这条规则同一版本上线,
   * 旧版本的电脑上本来就没有这份记忆可读。
   */
  guestMemory?: true;
}

export interface RemoteAgentWireSendOptions {
  logTitle?: string;
  messageUuid?: string;
  retryTranscriptUserEntryId?: string;
  userName?: string;
  planMode?: boolean;
  throwOnStartFailure?: boolean;
  origin?: unknown;
  turnAttemptToken?: number;
  toolsDisabled?: boolean;
  transcriptCallback?: boolean;
  turnPolicy?: WireTurnPolicy;
  /**
   * 供应商组(分享的人，provider-groups.md §6.1)：用户亲自接手(发消息、重试、换模型)后的这次发送，组所在电脑据此
   * 清掉这个任务这一轮已经换下来的电脑。只有组所在电脑读它，不转给组内电脑；旧版本不认识，忽略。
   */
  groupNewRound?: true;
  cindy?: {
    /** autoReviewReferences is optional and additive; older peers drop it and review without it. */
    mainOwned?: { origin: TurnPermissionOrigin; rawChannelText?: string; autoReviewReferences?: unknown };
    autoReviewSourceContent?: RemoteAgentWireMessage;
    autoReviewUserIntent?: unknown;
    delegatedContinuation?: true;
    inheritedCapabilitySelection?: string;
    /** Optional additive marker forwarding `ASYNC_QUESTION_ANSWER`; older hosts ignore it. */
    asyncQuestionAnswer?: true;
  };
}

export interface EncodedSendOptions {
  wire: RemoteAgentWireSendOptions;
  /** 回调留在控制端，被控端经反向请求触发。 */
  onTranscriptUserEntry?: (entryId: string) => void | Promise<void>;
  onInteractionStateChange?: (state: 'waiting' | 'resolved' | 'cancelled') => void;
}

function forceConfirmKind(policy: TurnPermissionPolicy): WireForceConfirm {
  const force = policy.forceConfirmToolCall;
  if (force === sharedTaskGuestForceConfirmToolCall) return 'memory-only';
  if (force === channelForceConfirmToolCall || force === channelGuestForceConfirmToolCall) return 'channel';
  if (force === channelForceConfirmMutatingToolCall || force === channelGuestForceConfirmMutatingToolCall) {
    return 'channel-mutating';
  }
  return 'all';
}

function carriesGuestMemoryRule(policy: TurnPermissionPolicy): boolean {
  return policy.forceConfirmToolCall === channelGuestForceConfirmToolCall
    || policy.forceConfirmToolCall === channelGuestForceConfirmMutatingToolCall
    || policy.forceConfirmToolCall === sharedTaskGuestForceConfirmToolCall;
}

export async function encodeSendOptions(
  opts: SendOptions | undefined,
  readImage: (path: string) => Promise<Buffer>,
): Promise<EncodedSendOptions> {
  if (!opts) return { wire: {} };
  const wire: RemoteAgentWireSendOptions = prune({
    logTitle: opts.logTitle,
    messageUuid: opts.messageUuid,
    retryTranscriptUserEntryId: opts.retryTranscriptUserEntryId,
    userName: opts.userName,
    planMode: opts.planMode,
    throwOnStartFailure: opts.throwOnStartFailure,
    origin: jsonSafe(opts.origin),
    turnAttemptToken: opts.turnAttemptToken,
    toolsDisabled: opts.toolsDisabled,
    transcriptCallback: opts.onTranscriptUserEntry ? true : undefined,
  });
  const policy = opts.turnPermissionPolicy;
  if (policy) {
    wire.turnPolicy = prune({
      forceConfirm: forceConfirmKind(policy),
      origin: jsonSafe(policy.origin) as TurnPermissionOrigin,
      confirmationSurface: policy.confirmationSurface,
      confirmationTimeoutMs: policy.confirmationTimeoutMs,
      autoReviewContext: jsonSafe(policy.autoReviewContext),
      stateCallback: policy.onInteractionStateChange ? true : undefined,
      guestMemory: carriesGuestMemoryRule(policy) ? (true as const) : undefined,
    });
  }
  const cindy: NonNullable<RemoteAgentWireSendOptions['cindy']> = {};
  const mainOwned = opts[MAIN_OWNED_SEND_CONTEXT];
  if (mainOwned) {
    // Strip Host-local attachment paths before crossing the remote wire boundary:
    // paths on the controller are meaningless and unauthorized on the controlled machine.
    const wireMainOwned = mainOwned.autoReviewReferences
      ? prune({
          ...mainOwned,
          autoReviewReferences: projectAutoReviewUserReferences(
            mainOwned.autoReviewReferences,
            { allowAttachmentPaths: false },
          ),
        })
      : mainOwned;
    cindy.mainOwned = jsonSafe(wireMainOwned) as NonNullable<typeof cindy.mainOwned>;
  }
  const sourceContent = opts[AUTO_REVIEW_SOURCE_CONTENT];
  if (sourceContent !== undefined) {
    cindy.autoReviewSourceContent = await encodeUserMessage({ type: 'user', content: sourceContent }, readImage);
  }
  const sanitizedIntent = sanitizeWireAutoReviewUserIntent(opts[AUTO_REVIEW_USER_INTENT]);
  if (sanitizedIntent !== undefined) cindy.autoReviewUserIntent = jsonSafe(sanitizedIntent);
  if (opts[AUTO_REVIEW_DELEGATED_CONTINUATION]) cindy.delegatedContinuation = true;
  if (typeof opts[INHERITED_CAPABILITY_SELECTION] === 'string') cindy.inheritedCapabilitySelection = opts[INHERITED_CAPABILITY_SELECTION];
  if (opts[ASYNC_QUESTION_ANSWER]) cindy.asyncQuestionAnswer = true;
  if (Object.keys(cindy).length) wire.cindy = cindy;
  return {
    wire,
    ...(opts.onTranscriptUserEntry ? { onTranscriptUserEntry: opts.onTranscriptUserEntry } : {}),
    ...(policy?.onInteractionStateChange ? { onInteractionStateChange: policy.onInteractionStateChange } : {}),
  };
}

/**
 * Re-project `AUTO_REVIEW_USER_INTENT` on both sides of the remote wire boundary:
 * keep only documented intent fields and strip controller-local attachment paths
 * (`allowAttachmentPaths: false`) so remote peers cannot inject arbitrary local paths.
 */
function sanitizeWireAutoReviewUserIntent(value: unknown): AutoReviewUserIntent | undefined {
  if (typeof value === 'string') return value;
  if (
    !isRecord(value) ||
    typeof value.currentUserMessage !== 'string' ||
    !Array.isArray(value.earlierUserMessages) ||
    !value.earlierUserMessages.every((item) => typeof item === 'string')
  ) {
    return undefined;
  }
  const currentUserReferences = projectAutoReviewUserReferences(
    value.currentUserReferences,
    { allowAttachmentPaths: false },
  );
  return prune({
    earlierUserMessages: [...value.earlierUserMessages],
    currentUserMessage: value.currentUserMessage,
    historyOmitted: value.historyOmitted === true ? (true as const) : undefined,
    currentUserReferences,
  });
}

function decodeOrigin(value: unknown): TurnPermissionOrigin | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined;
  switch (value.kind) {
    case 'desktop':
    case 'scheduler':
      return { kind: value.kind };
    case 'hook':
      return typeof value.source === 'string' ? { kind: 'hook', source: value.source } : undefined;
    case 'im': {
      const channels = ['feishu', 'discord', 'slack', 'wechat', 'telegram', 'dingtalk', 'wecom', 'imessage'] as const;
      const channel = channels.find((item) => item === value.channel);
      return channel ? prune({ kind: 'im' as const, channel, taskId: optString(value.taskId, 256) }) : undefined;
    }
    default:
      return undefined;
  }
}

export interface DecodeSendCallbacks {
  onTranscriptUserEntry(entryId: string): Promise<void>;
  onInteractionStateChange(state: 'waiting' | 'resolved' | 'cancelled'): void;
  writeAttachment(data: Buffer, ext: string): Promise<string>;
}

export async function decodeSendOptions(value: unknown, callbacks: DecodeSendCallbacks): Promise<SendOptions> {
  if (!isRecord(value)) return {};
  const opts: Record<PropertyKey, unknown> = prune({
    logTitle: optString(value.logTitle, 1024),
    messageUuid: optString(value.messageUuid, 128),
    retryTranscriptUserEntryId: optString(value.retryTranscriptUserEntryId, 256),
    userName: optString(value.userName, 256),
    planMode: optBool(value.planMode),
    throwOnStartFailure: optBool(value.throwOnStartFailure),
    origin: isRecord(value.origin) && ['user', 'scheduler', 'goal'].includes(value.origin.kind as string) ? value.origin : undefined,
    turnAttemptToken: optNumber(value.turnAttemptToken),
    toolsDisabled: optBool(value.toolsDisabled),
  });
  if (value.transcriptCallback === true) opts.onTranscriptUserEntry = callbacks.onTranscriptUserEntry;
  if (value.turnPolicy !== undefined) {
    const policy = value.turnPolicy;
    if (!isRecord(policy)) throw new Error('REMOTE_AGENT_INVALID: invalid turn permission policy');
    const origin = decodeOrigin(policy.origin);
    if (!origin) throw new Error('REMOTE_AGENT_INVALID: unsupported turn permission origin');
    const surface = policy.confirmationSurface === 'channel' ? 'channel' : 'desktop';
    const guestMemory = policy.guestMemory === true;
    const force = policy.forceConfirm === 'memory-only'
      ? sharedTaskGuestForceConfirmToolCall
      : policy.forceConfirm === 'channel'
        ? (guestMemory ? channelGuestForceConfirmToolCall : channelForceConfirmToolCall)
        : policy.forceConfirm === 'channel-mutating'
          ? (guestMemory ? channelGuestForceConfirmMutatingToolCall : channelForceConfirmMutatingToolCall)
          : () => true;
    opts.turnPermissionPolicy = prune({
      origin,
      confirmationSurface: surface,
      confirmationTimeoutMs: optNumber(policy.confirmationTimeoutMs),
      autoReviewContext: isRecord(policy.autoReviewContext) ? policy.autoReviewContext : undefined,
      onInteractionStateChange: policy.stateCallback === true ? callbacks.onInteractionStateChange : undefined,
      forceConfirmToolCall: force,
    }) as unknown as TurnPermissionPolicy;
  }
  if (isRecord(value.cindy)) {
    const cindy = value.cindy;
    if (cindy.mainOwned !== undefined) {
      if (!isRecord(cindy.mainOwned)) throw new Error('REMOTE_AGENT_INVALID: invalid Main-owned send context');
      const origin = decodeOrigin(cindy.mainOwned.origin);
      if (!origin) throw new Error('REMOTE_AGENT_INVALID: unsupported Main-owned origin');
      opts[MAIN_OWNED_SEND_CONTEXT] = prune({
        origin,
        rawChannelText: optString(cindy.mainOwned.rawChannelText),
        // Re-projected here: shape and bounds are never taken from the wire as-is,
        // and local attachment file paths are never accepted from a remote peer.
        autoReviewReferences: projectAutoReviewUserReferences(
          cindy.mainOwned.autoReviewReferences,
          { allowAttachmentPaths: false },
        ),
      });
    }
    if (isRecord(cindy.autoReviewSourceContent)) {
      const message = await decodeUserMessage(cindy.autoReviewSourceContent, callbacks.writeAttachment);
      opts[AUTO_REVIEW_SOURCE_CONTENT] = message.content;
    }
    const sanitizedIntent = sanitizeWireAutoReviewUserIntent(cindy.autoReviewUserIntent);
    if (sanitizedIntent !== undefined) {
      opts[AUTO_REVIEW_USER_INTENT] = sanitizedIntent;
    }
    if (cindy.delegatedContinuation === true) opts[AUTO_REVIEW_DELEGATED_CONTINUATION] = true;
    const inherited = optString(cindy.inheritedCapabilitySelection);
    if (inherited !== undefined) opts[INHERITED_CAPABILITY_SELECTION] = inherited;
    if (cindy.asyncQuestionAnswer === true) opts[ASYNC_QUESTION_ANSWER] = true;
  }
  return opts as SendOptions;
}
