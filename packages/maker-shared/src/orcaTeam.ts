/**
 * Orca 协同(Lead / Worker 团队)的跨端纯逻辑:桌面「创建 Worker」面板与手机协同面板共用。
 *
 * 团队真身始终在被控端 main 编排;这里只放两端都要逐字一致的判据 —— Worker 标签派生、
 * 预设角色、新建任务的首个 Worker 任务拼接,以及被控端 wire 记录的防御性解析。
 */

/**
 * 创建 Worker 面板的预设角色(桌面创建 / 编辑弹窗与手机协同面板同一份)。
 * 只留主流分工里最常用的三类：审查、实现、测试(2026-11-10 用户要求精简，审查排第一)；
 * 拆解与规划由 Lead 承担，其余分工用自定义角色名。
 */
export const ORCA_PREDEFINED_WORKER_ROLES = ['reviewer', 'developer', 'tester'] as const;

/**
 * 带现成首条任务的内置角色：它们检查的对象就是 Lead 已有的工作，不需要用户再描述。
 * 其余角色要做的事因人而异，任务留空由用户填写或交给 Lead 分派。文字由各端自己的文案提供。
 */
export const ORCA_STARTER_TASK_WORKER_ROLES: readonly string[] = ['reviewer', 'tester'];

/**
 * 添加角色时输入的名字对应的角色：输入的是某个内置角色的角色名或它在当前语言下的显示名时
 * (不分大小写)，就是那个内置角色 —— 移除过的内置角色这样找回来；其余按输入的名字。
 */
export function resolveOrcaWorkerRoleName(
  name: string,
  builtinDisplayName: (role: string) => string,
): string {
  const typed = name.trim();
  const lower = typed.toLowerCase();
  return (
    ORCA_PREDEFINED_WORKER_ROLES.find(
      (role) => role === lower || builtinDisplayName(role).trim().toLowerCase() === lower,
    ) ?? typed
  );
}

/**
 * 换角色后任务框里应有的内容：只有任务框为空，或仍是上一个角色原样带出的任务时才替换；
 * 用户自己写过或改过的内容保持不动。
 */
export function orcaWorkerTaskAfterRoleChange(
  current: string,
  previousDefault: string,
  nextDefault: string,
): string {
  return current.trim() === '' || current === previousDefault ? nextDefault : current;
}

/** 自定义角色名的长度上限(被控端 `maker:worker:create` 同口径校验)。 */
export const ORCA_WORKER_ROLE_MAX_LENGTH = 32;

/** Worker label 的长度上限(被控端 `maker:worker:create` / `maker:worker:update` 同口径校验)。 */
export const ORCA_WORKER_LABEL_MAX_LENGTH = 32;

const ORCA_WORKER_LABEL_PATTERN = /^[a-z0-9_-]+$/i;

export type OrcaWorkerAgentKind = 'claude-code' | 'codex' | 'pi';
export type OrcaWorkerPermissionMode = 'auto' | 'bypassPermissions';
export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';

/**
 * 「创建 Worker」的首次默认值(没有记忆时):桌面 workerCreationPrefs 与手机同一份。
 * 之后每次创建都记住 Agent、该 Agent 的模型 / 推理强度 / Fast 与权限,下次带出。
 */
export const DEFAULT_ORCA_WORKER_AGENT: OrcaWorkerAgentKind = 'codex';
export const DEFAULT_ORCA_WORKER_EFFORT = 'high';
export const DEFAULT_ORCA_WORKER_MODELS: Readonly<Record<OrcaWorkerAgentKind, string>> = {
  codex: 'codex/gpt-5.5',
  'claude-code': 'claude-opus-4-7',
  // 与被控端 orcaWorkerCreationService 的 pi 默认一致。
  pi: 'claude-sonnet-4-6',
};

/**
 * 归一/校验 Worker label(创建与改名共用同一组 slug 约束)。
 * label 是 switch_focus 的稳定定位键,团队内唯一性由被控端负责,这里只做形态校验。
 */
export function normalizeOrcaWorkerLabel(
  value: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const label = value.trim();
  if (!label) return { ok: false, message: 'label required' };
  if (label.length > ORCA_WORKER_LABEL_MAX_LENGTH) {
    return { ok: false, message: 'label must be 1-32 chars' };
  }
  if (!ORCA_WORKER_LABEL_PATTERN.test(label)) {
    return { ok: false, message: 'label may only contain letters, numbers, hyphens and underscores' };
  }
  return { ok: true, value: label.toLowerCase() };
}

/** 归一/校验 Worker 展示角色名(创建与改名共用):trim 后 1-32 字符。 */
export function normalizeOrcaWorkerRole(
  value: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const role = value.trim();
  if (!role) return { ok: false, message: 'role required' };
  if (role.length > ORCA_WORKER_ROLE_MAX_LENGTH) {
    return { ok: false, message: 'role must be 1-32 chars' };
  }
  return { ok: true, value: role };
}

/**
 * Worker session 的生成标题。创建与改名共用同一形态;改名只在标题仍是这个形态时同步改写,不覆盖用户自定义标题。
 * role 与 label（忽略大小写/首尾空白）相同时只写一次(「Worker · reader」)。
 */
export function orcaWorkerSessionTitle(role: string, label: string): string {
  return role.trim().toLowerCase() === label.trim().toLowerCase()
    ? `Worker · ${role}`
    : `Worker · ${role} · ${label}`;
}

/**
 * 按角色派生 Worker label(被控端要求 /^[a-z0-9_-]+$/i、≤32、团队内唯一)。
 * 重名时追加 `-2`、`-3`…;极端情况下用时间戳后缀兜底。
 */
export function createWorkerLabel(role: string, existingLabels: readonly string[]): string {
  const base = trimHyphens(
    role
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-'),
  ).slice(0, 24) || 'worker';
  const existing = new Set(existingLabels.map((label) => label.toLowerCase()));
  if (!existing.has(base)) return base;

  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }

  return `${base.slice(0, 27)}-${Date.now().toString(36).slice(-4)}`;
}

/** 去掉首尾连字符(线性扫描,不用可回溯的正则)。 */
function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

export function shouldShowWorkerLabel(role: string, label: string | null | undefined): label is string {
  return typeof label === 'string' && label.length > 0 && label !== role;
}

/**
 * New-task flows create the Worker before the Lead's first input is sent. Older controlled
 * devices cannot defer assignment until that input is queryable, so preserve the pending text
 * inline for that mixed-version path. New peers use the Worker-scoped Lead history bridge.
 *
 * pendingLeadInput is context only: without an explicit Worker task it cannot start new work.
 */
export function buildDraftWorkerInitialTask(
  initialTask: string | undefined,
  pendingLeadInput: string | undefined,
): string | undefined {
  const task = initialTask?.trim();
  if (!task) return undefined;

  const pending = pendingLeadInput?.trim();
  if (!pending) return task;

  return [
    task,
    '',
    'Pending Lead input:',
    'The Lead has not sent this input yet, so it is not available in Lead session history. Use it only as context for the Worker task above; do not treat it as a replacement task.',
    pending,
  ].join('\n');
}

/** 被控端 `local-db:orca-workflows:list-workers-by-lead` 单条记录的控制端投影。 */
export interface OrcaTeamWorker {
  workerId: string;
  sessionId: string;
  role: string;
  label: string | null;
  status: OrcaWorkerStatus;
  focused: boolean;
  /** 插件引擎 Worker 时只是占位(旧端口径)，以 pluginEngineProviderId 为准。 */
  agentKind: OrcaWorkerAgentKind;
  /**
   * 仅插件引擎 Worker(docs/plans/acp-plugin-bridge.md)：哪一个引擎(acp-plugin:<插件>:<引擎>)。
   * 界面据此显示引擎名，而不是 agentKind 的占位 Harness。
   */
  pluginEngineProviderId?: string;
  model: string | null;
  effort: string | null;
  title: string | null;
  /**
   * Worker 的 Agent 在另一台电脑或分享上运行(远程供应商)时那台的 id；任务仍在被控电脑。
   * Agent 在被控电脑或旧被控端不返回时缺省。
   */
  agentDeviceId?: string;
  /**
   * 在同账号另一台电脑运行的 Worker：那台的设备 id 与真实任务 id(sessionId 是本机不跑
   * Agent 的代理任务)。旧被控端不返回，按本机 Worker 处理。
   */
  executionDevice?: OrcaWorkerExecutionDevice;
}

export interface OrcaWorkerExecutionDevice {
  deviceId: string;
  remoteSessionId: string;
  deviceName: string | null;
  /** false = 被控端当前连不上那台；null = 尚未探测。 */
  reachable: boolean | null;
  /** 运行设备上的工作目录（对话任务或旧被控端缺省）。 */
  workingDir?: string;
}

function executionDevice(value: unknown): OrcaWorkerExecutionDevice | undefined {
  const row = record(value);
  const deviceId = text(row?.deviceId);
  const remoteSessionId = text(row?.remoteSessionId);
  if (!row || !deviceId || !remoteSessionId) return undefined;
  const workingDir = text(row.workingDir);
  return {
    deviceId,
    remoteSessionId,
    deviceName: text(row.deviceName),
    reachable: typeof row.reachable === 'boolean' ? row.reachable : null,
    ...(workingDir ? { workingDir } : {}),
  };
}

/** 被控端 `maker:collaboration-settings:get` 的控制端投影。 */
export interface OrcaCollaborationSettings {
  workerSoftLimit: number;
  workerHardLimit: number;
  workerIdleReleaseMinutes: number;
}

export const DEFAULT_ORCA_COLLABORATION_SETTINGS: OrcaCollaborationSettings = {
  workerSoftLimit: 5,
  workerHardLimit: 8,
  workerIdleReleaseMinutes: 0,
};

/** 没有保存过偏好时的产品默认(与桌面 workerCreationPrefs 一致):Full access。 */
export const DEFAULT_ORCA_WORKER_PERMISSION_MODE: OrcaWorkerPermissionMode = 'bypassPermissions';

export function isFullAccessLeadPermissionMode(leadPermissionMode: unknown): boolean {
  return leadPermissionMode === 'bypassPermissions';
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function agentKind(value: unknown): OrcaWorkerAgentKind {
  return value === 'codex' || value === 'pi' ? value : 'claude-code';
}

function workerStatus(value: unknown): OrcaWorkerStatus {
  return value === 'running' || value === 'done' || value === 'error' ? value : 'idle';
}

export function parseOrcaPermissionMode(value: unknown): OrcaWorkerPermissionMode | null {
  return value === 'auto' || value === 'bypassPermissions' ? value : null;
}

/** 解析 worker 列表;缺 id / sessionId 的条目直接丢弃(不猜)。保持被控端顺序(新→旧)。 */
export function parseOrcaTeamWorkers(value: unknown): OrcaTeamWorker[] {
  if (!Array.isArray(value)) return [];
  const workers: OrcaTeamWorker[] = [];
  for (const item of value) {
    const row = record(item);
    const workerId = text(row?.id);
    const sessionId = text(row?.sessionId);
    if (!row || !workerId || !sessionId) continue;
    const session = record(row.session);
    workers.push({
      workerId,
      sessionId,
      role: text(row.role) ?? 'developer',
      label: text(row.label),
      status: workerStatus(row.status),
      focused: row.focused === true,
      agentKind: agentKind(session?.agentKind),
      ...(session?.agentKind === 'acp' && text(session?.providerId)
        ? { pluginEngineProviderId: text(session?.providerId)! }
        : {}),
      model: text(session?.model),
      effort: text(session?.effort),
      title: text(session?.title),
      ...(text(session?.agentDeviceId) ? { agentDeviceId: text(session?.agentDeviceId)! } : {}),
      ...(executionDevice(row.executionDevice)
        ? { executionDevice: executionDevice(row.executionDevice) }
        : {}),
    });
  }
  return workers;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

export function parseOrcaCollaborationSettings(value: unknown): OrcaCollaborationSettings {
  const row = record(value);
  if (!row) return DEFAULT_ORCA_COLLABORATION_SETTINGS;
  const defaults = DEFAULT_ORCA_COLLABORATION_SETTINGS;
  return {
    workerSoftLimit: positiveInt(row.workerSoftLimit, defaults.workerSoftLimit),
    workerHardLimit: positiveInt(row.workerHardLimit, defaults.workerHardLimit),
    workerIdleReleaseMinutes: positiveInt(row.workerIdleReleaseMinutes, defaults.workerIdleReleaseMinutes),
  };
}

/** 团队记录里的 leadSessionId(`get-by-worker-session` / `get-by-lead` 的返回)。 */
export function readOrcaTeamLeadSessionId(value: unknown): string | null {
  return text(record(value)?.leadSessionId);
}

/**
 * Worker 名额:未归档的 Worker 不论 idle / running / done / error 都占位(与被控端
 * 硬上限判定同口径,归档的 Worker 不出现在列表里)。
 */
export function orcaWorkerSlotState(
  workers: readonly OrcaTeamWorker[],
  settings: Pick<OrcaCollaborationSettings, 'workerSoftLimit' | 'workerHardLimit'>,
): 'ok' | 'soft' | 'hard' {
  if (workers.length >= settings.workerHardLimit) return 'hard';
  if (workers.length >= settings.workerSoftLimit) return 'soft';
  return 'ok';
}

/**
 * 被控端 `maker:plugins:get-state('collab', …)` 结果 → 入口是否可用。
 * dialogue 会话要求被控端回显 `collabWorkspaceKind==='dialogue'`(老被控端不理解
 * dialogue 口径,按不支持处理,与桌面控制端 useCollabProjectPolicy 一致)。
 */
export function readOrcaCollabPolicy(
  value: unknown,
  workspaceKind: 'project' | 'dialogue',
): { enabled: boolean; unsupported: boolean } {
  const row = record(value);
  if (workspaceKind === 'dialogue' && row?.collabWorkspaceKind !== 'dialogue') {
    return { enabled: false, unsupported: true };
  }
  return { enabled: row?.effectiveEnabled === true, unsupported: false };
}

/** 供收件箱分桶与归档保护汇总协同 Worker 的会话最小形状（桌面与手机共用）。 */
export interface OrcaLeadWorkerSessionLike {
  id: string;
  status: string;
  deviceLinkDeviceId?: string | null;
  canonicalDeviceId?: string | null;
  orcaRole?: string | null;
  orcaLeadSessionId?: string | null;
  orcaRemoteLead?: {
    leadDeviceId: string;
    leadSessionId: string;
    releasedAt?: number;
  } | null;
}

/** Worker 实际承载自动化绑定的会话位置（`deviceId: null` 表示当前桌面本机）。 */
export interface OrcaBoundSessionRef {
  sessionId: string;
  deviceId: string | null;
}

/** 桌面已展开团队的 Worker 投影条目（补足会话列表尚未覆盖到的活跃 Worker）。 */
export type OrcaRetainedWorkerProjection = readonly [
  leadSessionId: string,
  leadDeviceId: string | null,
  workers: readonly OrcaBoundSessionRef[],
];

/** 将设备 id 归一到当前视图口径：与本机 `selfDeviceId` 相同则归一为 `null`（本机）。 */
export function normalizeOrcaDeviceId(
  deviceId: string | null | undefined,
  selfDeviceId?: string | null,
): string | null {
  if (!deviceId) return null;
  return selfDeviceId && deviceId === selfDeviceId ? null : deviceId;
}

/** 设备作用域内的 Lead 索引键，避免不同电脑上的同 ID 任务互相串扰。 */
export function orcaLeadSessionKey(
  sessionId: string,
  deviceId?: string | null,
  selfDeviceId?: string | null,
): string {
  const normalized = normalizeOrcaDeviceId(deviceId, selfDeviceId);
  return `${normalized ?? ''}\0${sessionId}`;
}

function appendUniqueWorkerRef(
  index: Map<string, OrcaBoundSessionRef[]>,
  leadKey: string,
  ref: OrcaBoundSessionRef,
): void {
  const list = index.get(leadKey);
  if (!list) {
    index.set(leadKey, [ref]);
    return;
  }
  if (!list.some((item) => item.sessionId === ref.sessionId && item.deviceId === ref.deviceId)) {
    list.push(ref);
  }
}

/**
 * 构建 `Lead key → 活跃协同 Worker 会话位置` 反向索引，同时覆盖：
 * - 同机 Worker（`orcaRole === 'worker'` 且 `orcaLeadSessionId` 指向活跃团队）；
 * - 跨设备远端 Worker（`orcaRemoteLead` 存在且未 `releasedAt`）；
 * - 桌面已保留的团队投影（含本机与远端 `executionDevice`）。
 *
 * 已归档/已删除的 Worker 与已结束协同的远端 Worker 均不计入。
 */
export function indexActiveOrcaWorkersByLead(
  sessions: Iterable<OrcaLeadWorkerSessionLike>,
  options?: {
    selfDeviceId?: string | null;
    retainedProjections?: Iterable<OrcaRetainedWorkerProjection>;
  },
): Map<string, OrcaBoundSessionRef[]> {
  const selfDeviceId = options?.selfDeviceId ?? null;
  const index = new Map<string, OrcaBoundSessionRef[]>();
  for (const session of sessions) {
    if (session.status !== 'active') continue;
    const workerRef: OrcaBoundSessionRef = {
      sessionId: session.id,
      deviceId: normalizeOrcaDeviceId(session.deviceLinkDeviceId, selfDeviceId),
    };
    const remote = session.orcaRemoteLead;
    if (remote) {
      if (remote.releasedAt != null) continue;
      const leadKey = orcaLeadSessionKey(remote.leadSessionId, remote.leadDeviceId, selfDeviceId);
      appendUniqueWorkerRef(index, leadKey, workerRef);
      continue;
    }
    if (session.orcaRole === 'worker' && session.orcaLeadSessionId) {
      const primaryKey = orcaLeadSessionKey(
        session.orcaLeadSessionId,
        session.deviceLinkDeviceId,
        selfDeviceId,
      );
      appendUniqueWorkerRef(index, primaryKey, workerRef);
      if (session.canonicalDeviceId && session.canonicalDeviceId !== session.deviceLinkDeviceId) {
        const canonicalKey = orcaLeadSessionKey(
          session.orcaLeadSessionId,
          session.canonicalDeviceId,
          selfDeviceId,
        );
        appendUniqueWorkerRef(index, canonicalKey, workerRef);
      }
    }
  }
  if (options?.retainedProjections) {
    for (const [leadSessionId, leadDeviceId, workers] of options.retainedProjections) {
      const leadKey = orcaLeadSessionKey(leadSessionId, leadDeviceId, selfDeviceId);
      for (const worker of workers) {
        appendUniqueWorkerRef(index, leadKey, {
          sessionId: worker.sessionId,
          deviceId: normalizeOrcaDeviceId(worker.deviceId, selfDeviceId),
        });
      }
    }
  }
  return index;
}

/** 读取某个 Lead 当前所有活跃协同 Worker 的会话位置（同机 + 跨设备去重）。 */
export function getActiveOrcaWorkersForLead(
  index: ReadonlyMap<string, readonly OrcaBoundSessionRef[]>,
  lead: { id: string; deviceLinkDeviceId?: string | null; canonicalDeviceId?: string | null },
  selfDeviceId?: string | null,
): readonly OrcaBoundSessionRef[] {
  const primary = index.get(orcaLeadSessionKey(lead.id, lead.deviceLinkDeviceId, selfDeviceId));
  if (!lead.canonicalDeviceId || lead.canonicalDeviceId === lead.deviceLinkDeviceId) {
    return primary ?? [];
  }
  const canonical = index.get(orcaLeadSessionKey(lead.id, lead.canonicalDeviceId, selfDeviceId));
  if (!canonical?.length) return primary ?? [];
  if (!primary?.length) return canonical;
  const merged = [...primary];
  for (const ref of canonical) {
    if (!merged.some((item) => item.sessionId === ref.sessionId && item.deviceId === ref.deviceId)) {
      merged.push(ref);
    }
  }
  return merged;
}
