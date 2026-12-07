/**
 * 远程 Agent 的本机会话句柄(控制端)。
 *
 * 对本机的 Maker / Session 来说，它就是一个普通的 AgentSessionHandle：方法调用经协议客户端
 * 交给对方电脑上真正运行的 Agent；同步读取的状态(用量、是否在跑、计划模式等)读本地镜像，
 * 镜像由对方事件流里的状态行更新；权限确认、问题与计划审阅由本机的交互回调回答。
 * 本机用户在确认卡上允许的文件 / 命令操作同时登记到执行器的权限上限里。
 *
 * 连接池让出名额后(controller/connectionPool.ts)句柄照常是活的：缓存的状态照常读；要对方 Agent 干活的
 * 调用先连回同一个会话；只改设置的调用(换模型、权限档、计划模式、目录等)只记在本机，连回来时带上。
 */
import fsp from 'node:fs/promises';
import { markSessionSendTerminal, readSessionSendTerminalStatus, MAIN_OWNED_SEND_CONTEXT, TurnDispatchRejectedError } from '@cindy/maker-core';

import { DeviceLinkError, type RemoteAgentMethod, type RemoteAgentReply, type RemoteAgentReverseRequest, type RemoteAgentTeardownReason } from '@cindy/device-link';
import type {
  AgentEvent,
  AgentKind,
  AgentSessionHandle,
  AgentSessionTeardownOptions,
  BackgroundTaskSnapshot,
  Capabilities,
  Effort,
  EngineKind,
  InteractionDecision,
  InteractionRequest,
  InteractionResolver,
  SendOptions,
  UsageSnapshot,
  UserMessage,
} from '@cindy/maker-core';

import { sharedTurnRejectionDiagnostic } from '../sharedTurnRejection';
import type { ExecutorAction } from '../executor/gate';
import type { ExecutorConfirmation } from '../executor/executor';
import type { ExecutorWorkspace } from '../executor/workspace';
import { resolveExecutorShell } from '../executor/shell';
import { describePermissionAction } from '@cindy/maker-shared';
import { isProviderShareCredentialSessionApproval } from '../../../shared/providerShareCredentialConsent';
import { assertRemoteRuntimeSelectionReceipt, encodeSendOptions, encodeUserMessage } from '../wire';
import { isRetryableLinkError, RemoteAgentRemoteError, type RemoteAgentRunClient } from './runClient';
import { localPlanReview, RemoteEventProjection } from './eventProjection';
import { RemoteTurnTerminalOwnership, startsRemoteProductTurn } from '../turnLifecycle';

const MAX_REMEMBERED_SEND_CALLBACKS = 64;

/** 对方运行的会话描述(open 成功时返回)。 */
export interface RemoteStartedInfo {
  id: string;
  /** `acp` = a plugin engine of the computer that runs the agent. */
  agentKind: EngineKind;
  model: string;
  shadowDir: string;
  /** Agent 主机上的虚拟镜像根。 */
  mirrorRoot?: string;
  previousMirrorRoots?: string[];
  extraDirs?: string[];
  writableDirs?: string[];
  virtualWorkspace?: boolean;
  /** Execution host can decode iMessage permission and Main-owned origins. */
  imessageSendContext?: boolean;
  methods: string[];
  state: Record<string, unknown>;
  requestSessionId?: string;
  codexProxyActive?: boolean;
  codexHostKey?: string;
  codexCindyRemoteCompactionCompatible?: boolean;
  codexProductPromptDelivery?: { threadId: string; historyHasProductPrompt: boolean };
}

export function parseStartedInfo(value: Record<string, unknown>, kind: EngineKind): RemoteStartedInfo {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const id = str(value.id);
  if (!id) throw new Error('[REMOTE_AGENT_INVALID] the other computer returned an invalid session');
  const delivery = value.codexProductPromptDelivery as Record<string, unknown> | undefined;
  return {
    id,
    agentKind: kind,
    model: str(value.model) ?? '',
    shadowDir: str(value.shadowDir) ?? '',
    virtualWorkspace: value.virtualWorkspace === true,
    imessageSendContext: value.imessageSendContext === true,
    ...(str(value.mirrorRoot) ? { mirrorRoot: str(value.mirrorRoot) } : {}),
    previousMirrorRoots: Array.isArray(value.previousMirrorRoots) ? value.previousMirrorRoots.filter((item): item is string => typeof item === 'string') : [],
    extraDirs: Array.isArray(value.extraDirs) ? value.extraDirs.filter((item): item is string => typeof item === 'string') : [],
    writableDirs: Array.isArray(value.writableDirs) ? value.writableDirs.filter((item): item is string => typeof item === 'string') : [],
    methods: Array.isArray(value.methods) ? value.methods.filter((m): m is string => typeof m === 'string') : [],
    state: value.state && typeof value.state === 'object' ? value.state as Record<string, unknown> : {},
    ...(str(value.requestSessionId) ? { requestSessionId: str(value.requestSessionId) } : {}),
    ...(typeof value.codexProxyActive === 'boolean' ? { codexProxyActive: value.codexProxyActive } : {}),
    ...(str(value.codexHostKey) ? { codexHostKey: str(value.codexHostKey) } : {}),
    ...(typeof value.codexCindyRemoteCompactionCompatible === 'boolean'
      ? { codexCindyRemoteCompactionCompatible: value.codexCindyRemoteCompactionCompatible }
      : {}),
    ...(delivery && typeof delivery.threadId === 'string' && typeof delivery.historyHasProductPrompt === 'boolean'
      ? { codexProductPromptDelivery: { threadId: delivery.threadId, historyHasProductPrompt: delivery.historyHasProductPrompt } }
      : {}),
  };
}

/** 单消费者事件队列。 */
class EventQueue implements AsyncIterable<AgentEvent> {
  private readonly items: Array<AgentEvent | (() => AgentEvent[])> = [];
  private waiter: (() => void) | null = null;
  private ended = false;
  private finalEvent: (() => AgentEvent | undefined) | undefined;

  push(event: AgentEvent | (() => AgentEvent[])): void {
    if (this.ended) return;
    this.items.push(event);
    this.waiter?.();
    this.waiter = null;
  }

  end(finalEvent?: () => AgentEvent | undefined): void {
    this.finalEvent = finalEvent;
    this.ended = true;
    this.waiter?.();
    this.waiter = null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      if (this.items.length) {
        const item = this.items.shift()!;
        if (typeof item === 'function') yield* item();
        else yield item;
        continue;
      }
      if (this.ended) {
        // The consumer has now attributed every preceding provider event.
        const event = this.finalEvent?.();
        this.finalEvent = undefined;
        if (event) yield event;
        return;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

/** 工具名(含 Claude Code 的 Cindy 工具前缀)到执行器操作的对应；用于登记本机用户的批准。 */
const EXEC_TOOLS = new Set(['bash', 'powershell', 'exec', 'exec_command', 'shell', 'commandexecution']);
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'apply_patch', 'filechange', 'file_change']);
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'glob']);

/**
 * Codex 的命令确认给的是 `/bin/zsh -lc 'cmd'` 这样的完整命令行，而 exec-server 收到的是
 * argv；两边都还原成 shell 里实际执行的那段脚本再比对。
 */
export function innerShellScript(command: string): string {
  const match = /^(?:\S*\/)?(?:ba|z|da|k)?sh -l?c '((?:[^']|'\\'')*)'$/.exec(command.trim());
  return match ? match[1].replace(/'\\''/g, "'") : command;
}

export function approvalActionsFor(
  request: InteractionRequest,
  workspace: ExecutorWorkspace,
  pluginEngine = false,
  cwd = workspace.workingDir,
): ExecutorAction[] {
  if (request.kind !== 'permission') return [];
  const input = request.input ?? {};
  if (pluginEngine) {
    // Only grant actions shown by the same formatter as the confirmation card.
    const action = describePermissionAction(request.toolName, input);
    const tool = request.toolName.toLowerCase();
    if (tool === 'bash' && action.kind === 'command' && action.preview === input.command) {
      return [{
        kind: 'exec',
        command: workspace.mapCommand(action.preview, resolveExecutorShell().dialect),
        cwd,
      }];
    }
    const reads = tool === 'read';
    if (!reads && tool !== 'write' && tool !== 'edit' && tool !== 'notebookedit') return [];
    const target = tool === 'notebookedit' ? input.notebook_path : input.file_path;
    if (action.kind !== (reads ? 'file-read' : 'file-write') || action.preview !== target) return [];
    try {
      const path = workspace.resolve(action.preview, cwd);
      return reads ? [{ kind: 'read', path, exactFileApproval: true }] : [{ kind: 'write', path }];
    } catch {
      return [];
    }
  }
  const name = request.toolName.replace(/^mcp__cindy_exec__/, '').toLowerCase();
  const actions: ExecutorAction[] = [];
  if (EXEC_TOOLS.has(name)) {
    const raw = input.command;
    const command = typeof raw === 'string'
      ? raw
      : Array.isArray(raw) && raw.every((part) => typeof part === 'string') ? (raw as string[]).join(' ') : undefined;
    const cwd = typeof input.cwd === 'string' ? workspace.resolve(input.cwd) : workspace.workingDir;
    if (command) actions.push({ kind: 'exec', command: workspace.mapCommand(innerShellScript(command)), cwd });
  }
  // Codex 的改文件确认：逐个目标路径登记。
  if (Array.isArray(input.changes)) {
    for (const change of input.changes as Array<{ path?: unknown }>) {
      if (typeof change?.path !== 'string' || !change.path) continue;
      try {
        actions.push({ kind: 'write', path: workspace.resolve(change.path) });
      } catch {
        // 路径不合法时不登记。
      }
    }
  }
  const target = ['file_path', 'path', 'notebook_path']
    .map((key) => input[key])
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  if (target && (WRITE_TOOLS.has(name) || READ_TOOLS.has(name))) {
    try {
      // 路径批准对读写同样有效(编辑先读后写)。
      actions.push({ kind: READ_TOOLS.has(name) ? 'read' : 'write', path: workspace.resolve(target) });
    } catch {
      // 路径不合法时不登记。
    }
  }
  // 受邀者任务里本机提供的 WebFetch：登记批准过的地址。
  if (name === 'webfetch' && typeof input.url === 'string' && input.url.trim()) {
    actions.push({ kind: 'fetch', url: input.url.trim() });
  }
  return actions;
}

/**
 * 句柄与对方电脑之间的连接。连接池让出名额后 `live()` 为 null，`ensure()` 连回同一个会话。
 */
export interface RemoteAgentLink {
  guardRunForArchive?(runId: string, phase: 'check' | 'seal'): boolean;
  /** 连着的连接；正在连回时等它连上；已让出名额(或正在让)时为 null。 */
  live(): Promise<RemoteAgentRunClient | null>;
  /** 要对方 Agent 干活：已让出名额就连回来。 */
  ensure(): Promise<RemoteAgentRunClient>;
  /** 一次要对方参与的调用开始(期间不让出名额)；返回结束回调。 */
  begin(): () => void;
  /** 结束对方的 Agent；已让出名额时什么也不做。 */
  close(mode: 'close' | 'detach', reason: RemoteAgentTeardownReason): Promise<void>;
}

/** 固定的一条连接(不进连接池)。 */
export function fixedRemoteAgentLink(client: RemoteAgentRunClient): RemoteAgentLink {
  return {
    live: async () => client,
    ensure: async () => client,
    begin: () => () => undefined,
    close: (mode, reason) => client.close(mode, reason),
  };
}

export interface SharedReconnectSendEvidence {
  handedToTransport: boolean;
  failure?: { kind: 'preparation' | 'rejected' | 'not-written' | 'unconfirmed'; error: unknown };
}

export interface RemoteHandleDeps {
  runtimeSelectionDeviceId?: string;
  sharedReconnectSendEvidence?(): SharedReconnectSendEvidence | undefined;
  getExecutorCwd?(): string;
  /** 缺省时用 `client` 作为固定连接。 */
  link?: RemoteAgentLink;
  client?: RemoteAgentRunClient;
  started: RemoteStartedInfo;
  workspace: ExecutorWorkspace;
  recordApproval(action: ExecutorAction): void;
  /** 用户停止或关闭时立即收起本机确认，不等远端 RPC 返回。 */
  cancelPendingConfirmations?(): void;
  /** 用户主动停止当前回合时触发（用于抑制本轮之前启动的后台命令完成唤醒）。 */
  onAbort?(): void;
  onInvalidResumeSession?: (expectedSdkSessionId: string) => Promise<boolean>;
  /** 读本机图片(随消息带给对方)。 */
  readImage?: (path: string) => Promise<Buffer>;
  /** 改写来自对方的事件(如把 Cindy 工具名换回 Agent 自带工具名)。 */
  mapEvent?: (event: AgentEvent) => AgentEvent;
  newId(): string;
  /** 权限档 / 附加目录等变化时同步给执行器。 */
  onPermissionMode?: (mode: string) => void;
  onPlanMode?: (enabled: boolean) => void;
  onExtraDirs?: (dirs: string[], libraryRoot?: string | null) => void;
  /** 可写目录变化时同步给执行器(在对方确认成功后调用，保持两边一致)。 */
  onWritableDirs?: (dirs: string[]) => void;
  /** 本机 MCP 身份引用的 vendorOptions 同步更新。 */
  onVendorOptions?: (patch: Record<string, unknown>) => void;
  /** 模型 / 推理强度 / 快速模式 / 思考开关变化(连回对方时按最新值打开)。 */
  onModel?: (model: string, opts?: { providerId?: string | null; effort?: Effort; contextWindowBudget?: number | null }) => void;
  onEffort?: (effort: Effort) => void;
  onFastMode?: (enabled: boolean | 'ultrafast') => void;
  onThinkingEnabled?: (enabled: boolean) => void;
  /** 改用 Cindy 自动审查兜底(对方进程里的状态，连回来时要再告诉一次)。 */
  onAutoReviewFallback?: () => void;
  /** 句柄关闭后释放本机资源(执行器、MCP 身份等)。 */
  dispose(): Promise<void>;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
  /** 供应商组(分享的人)：这次发送要不要告诉对方开始新的一轮(用户亲自接手过)。 */
  takeGroupNewRound?(): boolean;
  /** 本机执行器(cindy_exec)中仍在运行的后台命令快照（并入 listBackgroundTasks，不阻断远端名额让出）。 */
  listLocalBackgroundTasks?(): BackgroundTaskSnapshot[];
  /** 停止本机执行器管理的一条后台命令；不属于本执行器时返回 false。 */
  stopLocalBackgroundTask?(taskId: string): boolean;
  /** 本机执行器后台命令(运行中或已结束、尚未清理)的输出文件；不属于本执行器时返回 undefined。 */
  findLocalBackgroundTaskOutputFile?(taskId: string): string | undefined;
  /** 远端重连成功后读取一次性本机后台命令说明；仅在 send 被确认受理后调用 consume() 消费。 */
  peekReconnectLocalBackgroundJobsNote?(): { note: string; consume(): void } | undefined;
}

/** 本机自己发起的确认的内容(确认卡上显示的工具、参数与说明)。 */
export type LocalConfirmation = Omit<Extract<InteractionRequest, { kind: 'permission' }>, 'kind' | 'requestId'>;

export interface RemoteAgentHandleController {
  handle: AgentSessionHandle;
  onEvent(event: unknown): void;
  /** 推送控制端本机产生的事件（如本机 cindy_exec 后台任务的 agent_task_update），无需远端路径反投影。 */
  emitLocalEvent(event: AgentEvent): void;
  onState(state: Record<string, unknown>): void;
  onRequest(request: RemoteAgentReverseRequest): Promise<RemoteAgentReply> | null;
  onClosed(reason: string, message?: string, runId?: string): void;
  /** Supplier run disappeared; keep the local executor and let host recovery own the next send. */
  onInterrupted(close: { reason: string; runId: string }, onUnsettled?: () => void): void;
  /** Decide idle reclaim only after the owning Session consumes queued events. */
  onIdleReclaimed(onDrained: (unfinished: boolean) => void): void;
  /** Run a callback in FIFO order after the owning Session consumes all currently queued events. */
  afterQueuedEvents(onDrained: () => void): void;
  hasActiveTurn(): boolean;
  /**
   * 本机自己发起的确认(不是 Agent 发来的)：走与 Agent 确认同一个确认卡通道，桌面、手机远控与 IM 都能
   * 处理。只有本机提供了凭证授权建议的确认卡能返回会话级允许；交互还没接上或任务已结束时按拒绝处理。
   */
  confirm(request: LocalConfirmation, signal?: AbortSignal): Promise<ExecutorConfirmation>;
  /** 当前的状态镜像(只读)。 */
  readState(): Readonly<Record<string, unknown>>;
  /**
   * 没有放不下的事：没有在跑的回合、没在准备回合、对方进程里没有后台任务、没有待唤醒的续跑。
   * (本机执行器里的后台命令留在本机，不算。)
   */
  isQuiet(): boolean;
  /** 连回了对方(新的 Agent 进程，同一个会话)：合入它的状态，用量先保留上一次的读数。 */
  onReconnected(started: RemoteStartedInfo): void;
  /** 连回时没能接上原来的会话、对方开了新会话：告诉用户之前的上下文没接上。 */
  notifyResumeLost(): void;
}

export function createRemoteAgentHandle(deps: RemoteHandleDeps): RemoteAgentHandleController {
  const { started } = deps;
  let imessageSendContext = started.imessageSendContext === true;
  const link = deps.link ?? fixedRemoteAgentLink(deps.client!);
  const queue = new EventQueue();
  const projection = new RemoteEventProjection(deps.workspace);
  let state: Record<string, unknown> = { ...started.state };
  // 事件的 source 只标内置引擎；插件引擎的事件本来就不带(本机任务也一样)。
  const eventSource: AgentKind | undefined = started.agentKind === 'acp' ? undefined : started.agentKind;
  let resolver: InteractionResolver | null = null;
  const capabilityListeners = new Set<(capabilities: Capabilities) => void>();
  const notifyCapabilitiesIfChanged = (previous: unknown, next: unknown, force = false) => {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    if (capabilityListeners.size === 0) return;
    if (!force && JSON.stringify(previous) === JSON.stringify(next)) return;
    const caps = next as Capabilities;
    for (const listener of capabilityListeners) {
      try {
        listener(caps);
      } catch {
        // Isolate capability listener failures from remote state updates.
      }
    }
  };
  let disposed = false;
  let teardownRequested = false;
  let disposal: Promise<void> | null = null;
  const sendCallbacks = new Map<string, {
    onTranscriptUserEntry?: (entryId: string) => void | Promise<void>;
    onInteractionStateChange?: (state: 'waiting' | 'resolved' | 'cancelled') => void;
  }>();
  const readImage = deps.readImage ?? ((file: string) => fsp.readFile(file));
  let supported = new Set(started.methods);
  /** 连回后的新进程还没报过有内容的用量：先保留上一次的读数，界面不清零。 */
  let carriedUsage: unknown;
  /** 回到某条消息后、下一轮跑完前(Claude Code 要到下一次发送才在对方截断)：不能让出名额。 */
  let rewindPending = false;
  // A delivered product terminal owns the turn. Transport teardown must not
  // replace its outcome (including provider errors and quota reset details).
  let terminalOwnership = new RemoteTurnTerminalOwnership();
  let sendOwnerOptions: SendOptions | undefined;
  let terminalEventDelivered = false;
  let abortRequested = false;
  let activeTurn = state.turnRunning === true;
  let interruption = 0;
  let lastCloseDiagnostic: { reason: string; runId?: string } | null = null;

  const hasActiveProductTurn = () => !abortRequested
    && (readSessionSendTerminalStatus(sendOwnerOptions) === 'unsettled' || activeTurn);

  const dispose = (finalEvent?: () => AgentEvent | undefined): Promise<void> => {
    if (disposal) return disposal;
    disposed = true;
    capabilityListeners.clear();
    activeTurn = false;
    state = { ...state, turnRunning: false, preparing: false };
    for (const projected of projection.flush()) queue.push(projected);
    // Queued terminal decisions still need the last send owner while draining.
    queue.end(() => {
      try { return finalEvent?.(); }
      finally { sendOwnerOptions = undefined; }
    });
    // onClosed can start cleanup before close/detach reaches it. Every caller
    // must await the same result, including a failure, before releasing the owner.
    disposal = Promise.resolve().then(() => deps.dispose());
    return disposal;
  };

  const teardown = async (mode: 'close' | 'detach', opts?: AgentSessionTeardownOptions) => {
    // Mark intent before awaiting the remote ACK: its closed frame can arrive first.
    teardownRequested = true;
    activeTurn = false;
    deps.cancelPendingConfirmations?.();
    const reason = opts?.reason ?? 'navigation';
    // 远端会话无项目资源启动快照,永不漂移,不存在资源回收关闭;资源刷新关闭由
    // Maker 侧以 'runtime-refresh' 原因走 closeSessionIfCurrent,不进远端 wire。
    const wireReason: RemoteAgentTeardownReason = reason;
    if (reason === 'account-boundary') {
      // The Agent uses the other computer's credentials. A failed notification
      // is not evidence of a surviving local Pi process (#6921). Release local
      // resources independently, even while the remote request is still pending.
      const [remote, local] = await Promise.allSettled([
        Promise.resolve().then(() => link.close(mode, wireReason)),
        dispose(),
      ]);
      if (remote.status === 'rejected') {
        deps.log?.warn('remote agent: account-boundary close notification failed', {
          error: String(remote.reason),
        });
      }
      if (local.status === 'rejected') throw local.reason;
      return;
    }
    try {
      await link.close(mode, wireReason);
    } catch (error) {
      // A remote notification failure cannot keep an already disposed local
      // Session running. The next explicit send will reopen its native history.
      // Local cleanup failures still propagate from dispose below.
      deps.log?.warn('remote agent: close notification failed', { reason, error: String(error) });
    } finally {
      await dispose();
    }
  };

  /** 要对方 Agent 参与的调用：已让出名额就先连回来。 */
  const call = async (method: RemoteAgentMethod, ...args: unknown[]) => {
    const end = link.begin();
    try {
      return await (await link.ensure()).call(method, args);
    } finally {
      end();
    }
  };
  /**
   * 只改设置的调用：连着就交给对方；已让出名额时只记在本机(连回来时随打开带上)，返回 false。
   */
  const callIfLive = async (method: RemoteAgentMethod, ...args: unknown[]): Promise<boolean> => {
    const end = link.begin();
    try {
      const live = await link.live();
      if (!live) return false;
      await live.call(method, args);
      return true;
    } finally {
      end();
    }
  };

  let confirmedExtraDirs: {
    client: RemoteAgentRunClient;
    dirs: string[];
    root: string | null | undefined;
  } | undefined;
  const clientsWithUnconfirmedExtraDirs = new WeakSet<RemoteAgentRunClient>();
  let extraDirsSequence = 0;
  let pendingExtraDirs = 0;

  async function sendLike(method: 'send' | 'steer', message: UserMessage, opts?: SendOptions): Promise<void> {
    const encoded = await encodeSendOptions(opts, readImage);
    const wireMessage = await encodeUserMessage(message, readImage);
    const projectMessage = (wire: typeof wireMessage) => {
      if (typeof wire.content === 'string') wire.content = deps.workspace.mapTextForAgent(wire.content);
      else wire.content = wire.content.map((block) => {
        if (block.type === 'text') return { ...block, text: deps.workspace.mapTextForAgent(block.text) };
        if (block.type === 'file' || block.type === 'mention') return { ...block, path: deps.workspace.toAgentPath(block.path) };
        return block;
      });
    };
    const evidence = method === 'send' ? deps.sharedReconnectSendEvidence?.() : undefined;
    let client: RemoteAgentRunClient;
    try {
      client = await link.ensure();
    } catch (error) {
      // A caps/open/restore RPC can be in flight without this input ever reaching
      // callWithId below. Do not let Session fence/close this handle as though
      // the send had an ambiguous tail. Only reclassify link failures: quota,
      // auth and compatibility errors must reach their existing owners intact.
      // Main's stopped-open offer is keyed by the exact startup error object.
      // Goal already blocks preparation errors; its provider-rejection result
      // instead schedules a continuation and would repeat the full handshake.
      if (method !== 'send' || opts?.origin?.kind === 'goal' || !isRetryableLinkError(error)
        || (error instanceof RemoteAgentRemoteError && error.phase === 'start')) throw error;
      // Session converts this exception to a generic non-dispatch result. Keep
      // the link error for the captured input's existing failure settlement.
      if (evidence) evidence.failure = { kind: 'preparation', error };
      deps.log?.warn('remote agent: connection preparation failed before turn dispatch', { error: String(error) });
      throw new TurnDispatchRejectedError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    // Check the actual executor after reconnect, before either send or steer.
    // Older hosts silently drop this origin and would execute without its policy.
    const origins = [opts?.turnPermissionPolicy?.origin, opts?.[MAIN_OWNED_SEND_CONTEXT]?.origin];
    if (!imessageSendContext && origins.some(origin => origin?.kind === 'im' && origin.channel === 'imessage')) {
      throw new RemoteAgentRemoteError({
        code: 'REMOTE_AGENT_PEER_TOO_OLD',
        message: '[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the computer providing this supplier to preserve iMessage permissions.',
      });
    }
    const callId = deps.newId();
    if (encoded.onTranscriptUserEntry || encoded.onInteractionStateChange) {
      sendCallbacks.set(callId, {
        onTranscriptUserEntry: encoded.onTranscriptUserEntry,
        onInteractionStateChange: encoded.onInteractionStateChange,
      });
      while (sendCallbacks.size > MAX_REMEMBERED_SEND_CALLBACKS) {
        sendCallbacks.delete(sendCallbacks.keys().next().value as string);
      }
    }
    // 连回成功后才取供应商组的「新一轮」标记：连不回时消息没发出，标记要留给重试。
    if (method === 'send' && deps.takeGroupNewRound?.()) encoded.wire.groupNewRound = true;
    // 远端重连后若本机执行器仍有活跃或未读后台命令，随首条 send 附一次性客观说明，避免远端引擎的
    // "server restart" 提示误导模型重复启动或误判本机命令已被中断；仅在 send 确认受理后消费，常态零开销。
    const localBackgroundNotice = method === 'send'
      ? deps.peekReconnectLocalBackgroundJobsNote?.()
      : undefined;
    if (localBackgroundNotice) {
      // 追加在消息末尾，避免打断开头的斜杠命令或前缀解析。
      if (typeof wireMessage.content === 'string') {
        wireMessage.content = wireMessage.content
          ? `${wireMessage.content}\n\n${localBackgroundNotice.note}`
          : localBackgroundNotice.note;
      } else {
        wireMessage.content = [...wireMessage.content, { type: 'text', text: localBackgroundNotice.note }];
      }
    }
    // 连回之后才转换路径：让出期间改过的目录要等连回补发后才有虚拟路径。
    projectMessage(wireMessage);
    if (encoded.wire.cindy?.autoReviewSourceContent) projectMessage(encoded.wire.cindy.autoReviewSourceContent);
    const beforeInterruption = interruption;
    const previousOwnerOptions = sendOwnerOptions;
    if (method === 'send') {
      const previousActive = hasActiveProductTurn();
      terminalOwnership.beginSend(previousActive || abortRequested, callId, previousActive, abortRequested);
      sendOwnerOptions = opts;
      abortRequested = false;
      terminalEventDelivered = false;
      activeTurn = true;
    }
    try {
      // Keep Session cancellation and delivery evidence local.
      await client.callWithId(callId, method, [wireMessage, encoded.wire], opts?.signal,
        evidence && (() => { evidence.handedToTransport = true; }));
      if (method === 'send') {
        terminalOwnership.acceptSend(callId);
        localBackgroundNotice?.consume();
      }
    } catch (error) {
      const rejected = error instanceof RemoteAgentRemoteError && error.info.code === 'TURN_DISPATCH_REJECTED';
      if (evidence?.handedToTransport) {
        // A stream close can settle the handle before Session returns. Keep the
        // actual call failure for the transaction, including its link error code.
        const linkError = error instanceof Error ? error.cause : undefined;
        // Only explicit Device Link evidence proves no write. Agent Net's
        // pre-write failures remain unconfirmed at this boundary.
        const notWritten = linkError instanceof DeviceLinkError && linkError.inFlight === false;
        evidence.failure = { kind: rejected ? 'rejected' : notWritten ? 'not-written' : 'unconfirmed', error };
      }
      // The ordered error/done below already settles this send. Do not race it with
      // a second send rejection that can replace the host-owned recovery receipt.
      if (method !== 'send' || beforeInterruption === interruption) {
        if (method === 'send') {
          if (sendOwnerOptions === opts && terminalOwnership.isDispatchCurrent(callId)
            && !disposed && !teardownRequested) {
            const previous = rejected ? terminalOwnership.rejectSend(callId) : undefined;
            abortRequested = abortRequested || previous?.aborted === true;
            activeTurn = !abortRequested && previous?.active === true;
            terminalEventDelivered = previous?.terminal === true;
            sendOwnerOptions = previousOwnerOptions;
          }
          if (rejected) {
            throw new TurnDispatchRejectedError(error.message, {
              cause: error,
              diagnostic: sharedTurnRejectionDiagnostic(error.message),
            });
          }
        }
        throw error;
      }
    }
  }

  async function sendLikeTracked(method: 'send' | 'steer', message: UserMessage, opts?: SendOptions): Promise<void> {
    const end = link.begin();
    try {
      await sendLike(method, message, opts);
    } finally {
      end();
    }
  }

  const optionalMethods: Partial<Record<Exclude<RemoteAgentMethod, 'send' | 'steer' | 'abort' | 'setVendorOptions'>, unknown>> = {
    requestGracefulStop: async () => {
      await callIfLive('requestGracefulStop');
    },
    setModel: async (model: string, opts?: Parameters<NonNullable<AgentSessionHandle['setModel']>>[1]) => {
      const end = link.begin();
      try {
        const live = await link.live();
        const { remoteRuntimeWireModelId, assertScheduledModelCurrent, ...settings } = opts ?? {};
        const receipt = live && await live.call('setModel', [model, opts && settings], assertScheduledModelCurrent);
        if (opts?.remoteRuntimeAxes) {
          assertRemoteRuntimeSelectionReceipt(receipt, {
            deviceId: deps.runtimeSelectionDeviceId, providerId: opts.providerId, requestedModel: model,
            wireModelId: remoteRuntimeWireModelId, ...opts.remoteRuntimeAxes,
          });
          if (opts.remoteRuntimeAxes.effort !== null) deps.onEffort?.(opts.remoteRuntimeAxes.effort);
          deps.onFastMode?.(opts.remoteRuntimeAxes.fastMode);
        } else if (!live) {
          state = { ...state, model, ...(opts?.effort ? { effort: opts.effort } : {}) };
        }
      } finally {
        end();
      }
      deps.onModel?.(model, opts);
      if (opts?.thinkingEnabled !== undefined) deps.onThinkingEnabled?.(opts.thinkingEnabled);
    },
    // 已让出名额时下一次连回本来就是带新模型的冷启动接回，不用另外重建。
    requiresModelSwitchRebuild: async (model: string, opts?: Parameters<NonNullable<AgentSessionHandle['requiresModelSwitchRebuild']>>[1]) => {
      const end = link.begin();
      try {
        const live = await link.live();
        return live ? (await live.call('requiresModelSwitchRebuild', [model, opts])) === true : Boolean(opts?.remoteRuntimeAxes);
      } finally {
        end();
      }
    },
    previewModelSwitch: (async (model: string, opts?: { providerId?: string | null }) =>
      call('previewModelSwitch', model, opts)) as AgentSessionHandle['previewModelSwitch'],
    setPermissionMode: async (mode: string) => {
      await callIfLive('setPermissionMode', mode);
      deps.onPermissionMode?.(mode);
    },
    setEffort: async (effort: Effort) => {
      if (!await callIfLive('setEffort', effort)) state = { ...state, effort };
      deps.onEffort?.(effort);
    },
    setFastMode: async (enabled: boolean | 'ultrafast') => {
      if (!await callIfLive('setFastMode', enabled)) state = { ...state, fastMode: enabled };
      deps.onFastMode?.(enabled);
    },
    setPlanMode: async (enabled: boolean) => {
      if (!await callIfLive('setPlanMode', enabled)) {
        state = {
          ...state,
          planMode: enabled,
          ...('executionPlanMode' in state ? { executionPlanMode: enabled } : {}),
        };
      }
      deps.onPlanMode?.(enabled);
    },
    setThinkingEnabled: async (enabled: boolean) => {
      await callIfLive('setThinkingEnabled', enabled);
      deps.onThinkingEnabled?.(enabled);
    },
    setExtraDirs: async (
      dirs: string[],
      libraryRoot?: string | null,
      _remote?: Parameters<NonNullable<AgentSessionHandle['setExtraDirs']>>[2],
      options?: Parameters<NonNullable<AgentSessionHandle['setExtraDirs']>>[3],
    ) => {
      deps.onExtraDirs?.(dirs, libraryRoot);
      const end = link.begin();
      try {
        const live = await link.live();
        if (!live) {
          confirmedExtraDirs = undefined;
          return;
        }
        const virtualDirs = deps.workspace.virtualizeDirs(dirs);
        const virtualRoot = libraryRoot ? deps.workspace.virtualizeDirs([libraryRoot])[0] : null;
        if (!options?.rollback && confirmedExtraDirs?.client === live
          && confirmedExtraDirs.root === virtualRoot
          && confirmedExtraDirs.dirs.length === virtualDirs.length
          && confirmedExtraDirs.dirs.every((dir, index) => dir === virtualDirs[index])) return;

        confirmedExtraDirs = undefined;
        const sequence = ++extraDirsSequence;
        const canConfirm = pendingExtraDirs++ === 0;
        let dispatched = false;
        try {
          await live.callWithId(deps.newId(), 'setExtraDirs', [virtualDirs, virtualRoot], undefined, () => {
            dispatched = true;
          });
          if (canConfirm && sequence === extraDirsSequence && !clientsWithUnconfirmedExtraDirs.has(live)) {
            confirmedExtraDirs = { client: live, dirs: virtualDirs, root: virtualRoot };
          }
        } catch (error) {
          const transport = error instanceof DeviceLinkError ? error : error instanceof Error ? error.cause : undefined;
          const notWritten = transport instanceof DeviceLinkError && transport.inFlight === false;
          if (dispatched && !notWritten && !(error instanceof RemoteAgentRemoteError)) {
            // A later acknowledgement (even for rollback) cannot order this write.
            clientsWithUnconfirmedExtraDirs.add(live);
          }
          throw error;
        } finally {
          pendingExtraDirs -= 1;
        }
      } finally {
        end();
      }
    },
    setWritableDirs: async (dirs: string[]) => {
      await callIfLive('setWritableDirs', deps.workspace.virtualizeDirs(dirs));
      // 对方成功后才更新本机执行器的根目录：新建的可写目录在本机也能过 root 判定，
      // 撤掉的不再被本机上限当可信根；失败时两边都保持原状。
      deps.onWritableDirs?.(dirs);
    },
    // 已让出名额时对方进程里没有后台任务(有后台任务时不会让)；本机执行器里的后台命令直接在本机结束。
    stopBackgroundTask: async (taskId: string) => {
      if (deps.stopLocalBackgroundTask?.(taskId)) return;
      if (!supported.has('stopBackgroundTask')) {
        throw Object.assign(new Error("Capability 'stopBackgroundTask' not supported"), {
          name: 'NotSupportedError',
          capability: 'stopBackgroundTask',
        });
      }
      await callIfLive('stopBackgroundTask', taskId);
    },
    resumeBackgroundTask: async (taskId: string, message: string, childId?: string) => {
      await call('resumeBackgroundTask', taskId, message, childId);
    },
    compactSession: (async (instructions?: string) =>
      call('compactSession', instructions)) as AgentSessionHandle['compactSession'],
    getContextUsage: (async () => call('getContextUsage')) as AgentSessionHandle['getContextUsage'],
    getCodexContextWindowInfo: (async () =>
      call('getCodexContextWindowInfo')) as AgentSessionHandle['getCodexContextWindowInfo'],
    useCindyAutoReviewFallback: async () => {
      await callIfLive('useCindyAutoReviewFallback');
      deps.onAutoReviewFallback?.();
    },
    previewRewindFiles: (async (userUuid: string) =>
      call('previewRewindFiles', userUuid)) as AgentSessionHandle['previewRewindFiles'],
    commitRewindFiles: (async (userUuid: string, priorAssistantUuid: string, opts?: unknown) => {
      const result = await call('commitRewindFiles', userUuid, priorAssistantUuid, opts ?? null);
      rewindPending = true;
      return result;
    }) as AgentSessionHandle['commitRewindFiles'],
  };

  const handle: AgentSessionHandle = {
    get id() {
      return typeof state.id === 'string' ? state.id : started.id;
    },
    get requestSessionId() {
      return typeof state.requestSessionId === 'string' ? state.requestSessionId : started.requestSessionId;
    },
    agentKind: started.agentKind,
    // 插件引擎的模型、思考深度与权限档来自它在那台电脑上的握手结果，随状态一起带回(内置引擎不带，沿用本机的静态能力)。
    get negotiatedCapabilities() {
      const value = state.negotiatedCapabilities;
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Capabilities : undefined;
    },
    onCapabilitiesChange: (listener) => {
      capabilityListeners.add(listener);
      return () => {
        capabilityListeners.delete(listener);
      };
    },
    get model() {
      return typeof state.model === 'string' ? state.model : started.model;
    },
    ...(started.codexProxyActive !== undefined ? { codexProxyActive: started.codexProxyActive } : {}),
    ...(started.codexHostKey ? { codexHostKey: started.codexHostKey } : {}),
    get codexThreadModelProviderId() {
      return typeof state.codexThreadModelProviderId === 'string' ? state.codexThreadModelProviderId : undefined;
    },
    get codexThreadMayHaveRollout() {
      return typeof state.codexThreadMayHaveRollout === 'boolean' ? state.codexThreadMayHaveRollout : undefined;
    },
    ...(started.codexCindyRemoteCompactionCompatible !== undefined
      ? { codexCindyRemoteCompactionCompatible: started.codexCindyRemoteCompactionCompatible }
      : {}),
    ...(started.codexProductPromptDelivery ? { codexProductPromptDelivery: started.codexProductPromptDelivery } : {}),
    get disabledSkillPaths() {
      return Array.isArray(state.disabledSkillPaths) ? state.disabledSkillPaths as string[] : undefined;
    },

    send: (message, opts) => sendLikeTracked('send', message, opts),
    steer: (message, opts) => sendLikeTracked('steer', message, opts),
    // 已让出名额时对方没有在跑的回合，停止什么也不用做。
    abort: async () => {
      terminalOwnership.abort();
      abortRequested = true;
      activeTurn = false;
      deps.cancelPendingConfirmations?.();
      deps.onAbort?.();
      await callIfLive('abort');
    },
    guardRemoteRunForArchive: (runId, phase) => link.guardRunForArchive?.(runId, phase) === true,
    close: (opts?: AgentSessionTeardownOptions) => teardown('close', opts),
    detach: (opts?: AgentSessionTeardownOptions) => teardown('detach', opts),
    events: () => queue,
    getCloseDiagnostics: () => ({
      remote: true,
      disposed,
      teardownRequested,
      abortRequested,
      terminalEventDelivered,
      remoteCloseReason: lastCloseDiagnostic?.reason ?? null,
      remoteRunId: lastCloseDiagnostic?.runId ?? null,
    }),
    getUsageSnapshot: () => (state.usage && typeof state.usage === 'object'
      ? state.usage as UsageSnapshot
      : { tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver: (next) => {
      resolver = next;
    },
    isTurnRunning: () => state.turnRunning === true,
    isPreparingUserTurn: () => state.preparing === true,
    getCurrentTurnId: () => (typeof state.currentTurnId === 'string' ? state.currentTurnId : null),
    getPlanMode: () => (typeof state.planMode === 'boolean' ? state.planMode : null),
    // Remote ACP handles only implement getPlanMode(); an omitted executionPlanMode falls back to planMode,
    // while an explicit executionPlanMode: null keeps the fail-closed unknown state.
    getExecutionPlanMode: () => {
      if ('executionPlanMode' in state) {
        return typeof state.executionPlanMode === 'boolean' ? state.executionPlanMode : null;
      }
      return typeof state.planMode === 'boolean' ? state.planMode : null;
    },
    getFastMode: () => state.fastMode === 'ultrafast' ? 'ultrafast' : state.fastMode === true,
    getEffort: () => (typeof state.effort === 'string' ? state.effort as Effort : null),
    listBackgroundTasks: () => {
      const remote = Array.isArray(state.backgroundTasks) ? state.backgroundTasks as BackgroundTaskSnapshot[] : [];
      const local = deps.listLocalBackgroundTasks?.() ?? [];
      if (local.length === 0) return remote;
      if (remote.length === 0) return local;
      const seen = new Set(remote.map((task) => task.taskId));
      return [...remote, ...local.filter((task) => !seen.has(task.taskId))];
    },
    findBackgroundTaskOutputFile: (taskId: string) => {
      const local = deps.findLocalBackgroundTaskOutputFile?.(taskId);
      if (local) return local;
      const remote = Array.isArray(state.backgroundTasks) ? state.backgroundTasks as BackgroundTaskSnapshot[] : [];
      return remote.find((task) => task.taskId === taskId)?.outputFile;
    },
    countPendingWakeContinuations: () => (typeof state.pendingWake === 'number' ? state.pendingWake : 0),
    requiresRuntimeRecycleForExtraDirs: () => {
      if (typeof state.requiresRuntimeRecycleForExtraDirs === 'boolean') {
        return state.requiresRuntimeRecycleForExtraDirs;
      }
      // Older remote hosts omit this boolean; preserve the pre-PR recycle rule
      // for ACP sessions unless negotiatedCapabilities proves extraDirs unsupported.
      return started.agentKind === 'acp'
        && (handle.negotiatedCapabilities?.extraDirs?.supported ?? true);
    },
    // 本机 MCP 身份(协同等工具)必须立即看到改动；对方不支持时也照样更新本机这一份。
    setVendorOptions: async (patch: Record<string, unknown>) => {
      deps.onVendorOptions?.(patch ?? {});
      if (supported.has('setVendorOptions')) await callIfLive('setVendorOptions', JSON.parse(JSON.stringify(patch ?? {})));
    },
  };

  /**
   * 同步远端当前支持的可选方法到 handle。执行电脑升级、降级或重连到不同版本对端后，
   * `next.methods` 与 `negotiatedCapabilities` 必须保持一致，避免能力宣称支持而方法缺失。
   */
  const syncOptionalMethods = (methods: readonly string[]): boolean => {
    const previous = supported;
    const next = new Set(methods);
    supported = next;
    const mutable = handle as unknown as Record<string, unknown>;
    for (const [method, impl] of Object.entries(optionalMethods)) {
      if (next.has(method) || (method === 'stopBackgroundTask' && deps.stopLocalBackgroundTask)) {
        mutable[method] = impl;
      } else {
        delete mutable[method];
      }
    }
    return previous.size !== next.size || [...next].some((method) => !previous.has(method));
  };
  syncOptionalMethods(started.methods);

  async function answerInteraction(request: InteractionRequest): Promise<RemoteAgentReply> {
    if (!resolver) {
      // 本机还没接上交互回调：按系统性拒绝处理，不替用户允许。
      const decision: InteractionDecision = request.kind === 'ask_user_question'
        ? { kind: 'ask_user_question', answers: {}, dismissed: true }
        : request.kind === 'plan_review'
          ? { kind: 'plan_review', behavior: 'deny', reason: 'interaction_unavailable', dismissed: true }
          : { kind: 'permission', behavior: 'deny', reason: 'interaction_unavailable' };
      return { type: 'interaction', result: decision };
    }
    const pluginEngine = started.agentKind === 'acp';
    const pluginApprovals = pluginEngine
      ? approvalActionsFor(request, deps.workspace, true, deps.getExecutorCwd?.())
      : [];
    const action = pluginApprovals[0];
    const presented = request.kind === 'permission' && action
      ? {
          ...request,
          input: {
            ...request.input,
            ...(action.kind === 'exec' ? { command: action.command, cwd: action.cwd }
              : action.kind === 'fetch' ? {} : { file_path: action.path }),
          },
        }
      : request;
    let decision = await resolver(localPlanReview(presented, deps.workspace));
    if (decision.kind === 'permission' && decision.behavior === 'allow') {
      // ACP selects an option and does not forward edited arguments to the engine.
      const effective = decision.updatedInput ? { ...request, input: decision.updatedInput } : request;
      for (const approval of pluginEngine ? pluginApprovals : approvalActionsFor(effective, deps.workspace)) {
        deps.recordApproval(approval);
      }
    }
    // 用户改过的计划按本机路径展示，交回 Agent 前换回它那边的写法。
    if (decision.kind === 'plan_review') {
      decision = { ...decision,
        ...(typeof decision.editedPlan === 'string' ? { editedPlan: deps.workspace.mapTextForAgent(decision.editedPlan) } : {}),
        ...(!decision.dismissed && typeof decision.reason === 'string' ? { reason: deps.workspace.mapTextForAgent(decision.reason) } : {}),
      };
    }
    return { type: 'interaction', result: JSON.parse(JSON.stringify(decision)) };
  }

  return {
    handle,
    emitLocalEvent(event) {
      if (disposed) return;
      queue.push(event);
    },
    onEvent(event) {
      if (disposed) return;
      if (!event || typeof event !== 'object' || typeof (event as AgentEvent).type !== 'string') return;
      let typed = event as AgentEvent;
      const currentTerminal = terminalOwnership.observe(typed);
      if (terminalEventDelivered && startsRemoteProductTurn(typed)) {
        abortRequested = false;
        terminalEventDelivered = false;
        activeTurn = true;
      }
      if (currentTerminal) terminalEventDelivered = true;
      if (typed.type === 'image' && typed.source === 'codex'
        && (typed.data as { kind?: unknown } | null)?.kind === 'generation') {
        typed = { ...typed, data: { ...(typed.data as object), pathOrigin: 'remote-agent' } };
      }
      if (currentTerminal) activeTurn = false;
      if (currentTerminal && typed.type === 'done') rewindPending = false;
      for (const projected of projection.project(deps.mapEvent ? deps.mapEvent(typed) : typed)) queue.push(projected);
    },
    onState(next) {
      if (disposed) return;
      const previousCapabilities = state.negotiatedCapabilities;
      state = { ...state, ...next };
      // An idle state can precede the terminal event; only that event settles the turn.
      // Abort ACK may still carry busy state; preserve the local cancellation boundary.
      if (next.turnRunning === true && !terminalEventDelivered && !abortRequested) activeTurn = true;
      if (carriedUsage !== undefined) {
        // 新进程开始干活或报了有内容的用量后，以它为准。
        if (state.turnRunning === true || !isEmptyUsage(state.usage)) carriedUsage = undefined;
        else state = { ...state, usage: carriedUsage };
      }
      notifyCapabilitiesIfChanged(previousCapabilities, state.negotiatedCapabilities);
    },
    readState: () => state,
    isQuiet: () => !hasActiveProductTurn() && !rewindPending
      && state.turnRunning !== true
      && state.preparing !== true
      && !(Array.isArray(state.backgroundTasks) && state.backgroundTasks.length > 0)
      && !(typeof state.pendingWake === 'number' && state.pendingWake > 0),
    onReconnected(next) {
      terminalOwnership = new RemoteTurnTerminalOwnership();
      imessageSendContext = next.imessageSendContext === true;
      const methodsChanged = syncOptionalMethods(next.methods);
      const previousUsage = state.usage;
      const previousCapabilities = state.negotiatedCapabilities;
      const nextState: Record<string, unknown> = { ...state, ...next.state };
      if (!('requiresRuntimeRecycleForExtraDirs' in next.state)) {
        delete nextState.requiresRuntimeRecycleForExtraDirs;
      }
      state = nextState;
      if (!isEmptyUsage(previousUsage) && isEmptyUsage(state.usage) && state.turnRunning !== true) {
        carriedUsage = previousUsage;
        state = { ...state, usage: previousUsage };
      }
      notifyCapabilitiesIfChanged(previousCapabilities, state.negotiatedCapabilities, methodsChanged);
    },
    notifyResumeLost() {
      if (disposed) return;
      queue.push({
        type: 'error',
        data: {
          message: '[REMOTE_AGENT_RESUME_LOST] The earlier conversation on the other computer could not be resumed, so the agent continues without it.',
          isTerminal: false,
        },
        source: eventSource,
      });
    },
    onRequest(request) {
      if (request.type === 'interaction') {
        return answerInteraction(request.request as InteractionRequest);
      }
      if (request.type === 'callback') {
        return (async (): Promise<RemoteAgentReply> => {
          const [first, second] = request.args;
          if (request.name === 'onInvalidResumeSession') {
            const value = typeof first === 'string' && deps.onInvalidResumeSession
              ? await deps.onInvalidResumeSession(first)
              : false;
            return { type: 'callback', value };
          }
          const callbacks = typeof first === 'string' ? sendCallbacks.get(first) : undefined;
          if (request.name === 'onTranscriptUserEntry' && typeof second === 'string') {
            await callbacks?.onTranscriptUserEntry?.(second);
          } else if (request.name === 'onInteractionStateChange'
            && (second === 'waiting' || second === 'resolved' || second === 'cancelled')) {
            callbacks?.onInteractionStateChange?.(second);
          }
          return { type: 'callback' };
        })();
      }
      return null;
    },
    async confirm(request, signal) {
      if (!resolver || disposed || signal?.aborted) return false;
      const decision = await resolver({ ...request, kind: 'permission', requestId: deps.newId() }, signal);
      if (disposed || signal?.aborted || decision.kind !== 'permission' || decision.behavior !== 'allow') return false;
      // 只能从本机生成的凭证确认卡建立授权；对方的 interaction 回包不经过这里。
      if (request.metadata?.hostOwnedConfirmation === 'shared_provider_credential'
        && isProviderShareCredentialSessionApproval(request.suggestions)
        && isProviderShareCredentialSessionApproval(decision.permissionUpdates)) return 'session';
      return true;
    },
    hasActiveTurn: hasActiveProductTurn,
    onIdleReclaimed(onDrained) {
      if (disposed) { onDrained(false); return; }
      const ownerOptions = sendOwnerOptions;
      queue.push(() => {
        onDrained(!teardownRequested && !disposed && sendOwnerOptions === ownerOptions && hasActiveProductTurn());
        return [];
      });
    },
    afterQueuedEvents(onDrained) {
      if (disposed) return;
      for (const projected of projection.flush()) queue.push(projected);
      queue.push(() => {
        if (!disposed) onDrained();
        return [];
      });
    },
    onInterrupted({ reason, runId }, onUnsettled) {
      if (disposed) return;
      const ownerOptions = sendOwnerOptions;
      const wasActive = activeTurn;
      const wasTerminal = terminalEventDelivered;
      const wasAborted = abortRequested;
      const running = hasActiveProductTurn();
      activeTurn = false;
      state = { ...state, turnRunning: false, preparing: false };
      if (!running) return;
      // Preserve close-vs-send RPC ordering, but let Session first attribute the
      // provider events from this poll. A queued terminal may already own it.
      interruption += 1;
      for (const projected of projection.flush()) queue.push(projected);
      queue.push(() => {
        const observed = readSessionSendTerminalStatus(ownerOptions);
        // Runtime EOF disposes resources; only an intentional teardown cancels
        // the interrupted turn's queued outcome.
        if (teardownRequested || abortRequested || sendOwnerOptions !== ownerOptions
          || wasAborted || observed === 'settled'
          || (observed === undefined && (!wasActive || wasTerminal))) return [];
        onUnsettled?.();
        if (sendOwnerOptions === ownerOptions) terminalEventDelivered = true;
        // Keep the iterator/executor live: the coordinator owns continuation.
        return [markSessionSendTerminal(ownerOptions, { type: 'error', source: eventSource, data: {
          // Close details must not select another recovery owner through message
          // or sdkError classifiers. Run loss is not evidence of an OS process exit.
          message: '[REMOTE_AGENT_UNAVAILABLE] The remote run is no longer available; reconnecting to the original conversation.',
          reason: 'remote_agent_restarted', isTerminal: true,
          remoteCloseReason: reason, remoteRunId: runId,
          // The existing error persistence keeps sdkError alongside message/reason.
          sdkError: `Remote agent stream closed (${reason}); runId: ${runId}`,
        } }), { type: 'done', source: eventSource, data: { reason: 'remote_agent_restarted' } }];
      });
    },
    onClosed(reason, message, runId = deps.client?.runId) {
      if (disposed) return;
      lastCloseDiagnostic = { reason, ...(runId ? { runId } : {}) };
      for (const projected of projection.flush()) queue.push(projected);
      // Preserve upstream close-vs-RPC ordering: the queued terminal owns this send.
      if (!teardownRequested && hasActiveProductTurn()) interruption += 1;
      const ownerOptions = sendOwnerOptions;
      const wasActive = activeTurn;
      const wasTerminal = terminalEventDelivered;
      const wasAborted = abortRequested;
      const finalEvent = (): AgentEvent | undefined => {
        const observed = readSessionSendTerminalStatus(ownerOptions);
        const unfinished = !wasAborted && !abortRequested && (observed === 'unsettled' || (observed === undefined && wasActive));
        const settled = observed === 'settled' || (observed === undefined && wasTerminal);
        const normalClose = reason === 'closed' || reason === 'detached' || reason === 'ended';
        // Replacement cancels the old product turn; EOF by itself never completes it.
        if (!teardownRequested && unfinished && !settled && reason === 'superseded') {
          return markSessionSendTerminal(ownerOptions, { type: 'done', source: eventSource, data: { status: 'cancelled', reason,
            remoteCloseReason: reason, ...(runId ? { remoteRunId: runId } : {}) } });
        } else if (!teardownRequested && !wasAborted && !abortRequested && !settled && reason !== 'superseded'
          && (unfinished || !normalClose)) {
          return markSessionSendTerminal(ownerOptions, {
            type: 'error',
            data: {
              message: message ?? `[REMOTE_AGENT_UNAVAILABLE] The agent on the other computer stopped (${reason}).`,
              isTerminal: true,
              remoteCloseReason: reason,
              ...(runId ? { remoteRunId: runId } : {}),
              sdkError: `Remote agent stream closed (${reason})${runId ? `; runId: ${runId}` : ''}`,
              // 拉不到那台(连续 2 分钟)只说明连接断了，那台本身可能没事：供应商组先等它恢复、恢复了留在原电脑继续；
              // 其余(对方出错收尾、撤权、流不可信等)是那台那边的问题(provider-group/failurePolicy)。
              // An explicit provider-owner disconnect is a user decision, not an
              // outage; the existing recovery/group policy must not undo it.
              reason: reason === 'controller-disconnected' ? 'user-revoked'
                : reason === 'unreachable' ? 'remote_agent_lost' : 'remote_agent_closed',
            },
            source: eventSource,
          });
        }
        return undefined;
      };
      void dispose(finalEvent).catch((error) => {
        deps.log?.warn('remote agent: local resource cleanup failed', { error: String(error) });
      });
    },
  };
}

/** 用量读数是不是空的(新进程还没跑过回合)。 */
function isEmptyUsage(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const usage = value as Partial<UsageSnapshot>;
  return !usage.tokenUsage && !usage.contextTokens;
}

/** 对方错误还原成本机能识别的错误(保留类名，供 Maker 判断登录失效等)。 */
export function localizeRemoteError(error: unknown): Error {
  if (error instanceof RemoteAgentRemoteError) {
    // The starter must distinguish M's confirmed startup rejection from local
    // preparation/transport failures before retaining a recovery grant.
    if (error.phase === 'start') return error;
    const local = new Error(error.message);
    local.name = error.name;
    return local;
  }
  return error instanceof Error ? error : new Error(String(error));
}
