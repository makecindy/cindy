import { randomUUID } from 'node:crypto';
import { getPluginToolUi, pluginToolVisible } from '@cindy/plugin-protocol';

import type {
  GhostPipeToolCall,
  GhostPipeToolProgress,
  GhostToolCallResult,
  GhostManifest,
  InstalledGhost,
} from '../../shared/ghost.js';
import { GHOST_PIPE_CALL_MAX_TOTAL_MS, isGhostPluginErrorCode } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { extractSafeTransportErrorCode, type SafeTransportErrorCode } from '../utils/errorChain.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';
import { isGhostOwnerScopeUsable, type GhostOwnerScope } from './ghostOwnerScope.js';
import { normalizeGhostModelImages } from './ghostModelImages.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';
import type { PluginUsageOutcome } from '../../shared/pluginUsage.js';

export interface GhostCallUsageObserver {
  accepted(occurredAt: number): void;
  settled(outcome: PluginUsageOutcome): void;
}

export interface PipeDispatcherDeps {
  getGhost(id: string, namespace?: string | null): InstalledGhost | null;
  runtimeStateOf(id: string): GhostRuntimeState;
  spawn(ghost: InstalledGhost): Promise<{ ok: true } | { ok: false; reason: string }>;
  sendToGhost(ghostId: string, payload: GhostPipeToolCall): boolean | Promise<boolean>;
  ownerScope?: GhostOwnerScope;
  prepareUsage?(ghost: InstalledGhost, callId: string, toolName: string, sessionId?: string): GhostCallUsageObserver | null;
  onActivity?(ghostId: string): void;
  timeoutMs?: number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

interface PendingBindingClaim {
  callerTool: string;
  requestKey: string;
  attempts: number;
  active: boolean;
  consumed: boolean;
}

export type GhostToolProgress = Pick<GhostPipeToolProgress, 'progress' | 'total' | 'message'> & { progress: number };

interface PendingCall {
  agentCall: boolean;
  onProgress?: (progress: GhostToolProgress) => void;
  progressHighWater?: number;
  usage?: GhostCallUsageObserver | null;
  usageAccepted?: boolean;
  usageOutcome?: PluginUsageOutcome;
  sessionId?: string;
  sharedGuest?: true;
  ghostId: string;
  tool: string;
  ownerScopeSnapshot: unknown;
  runtimeGen: number;
  claimedBindings: Map<string, PendingBindingClaim>;
  resolve: (result: GhostToolCallResult) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  startedAt: number;
  baseTimeoutMs: number;
  timeoutExtensionsAllowed: boolean;
  deadlineAt: number;
  holds: number;
  lifetime: AbortController;
  sourceSignal?: AbortSignal;
  cancellationBound?: boolean;
  detachAbort?: () => void;
}

const DEFAULT_TIMEOUT_MS = 330_000;

const HOLD_SETTLE_GRACE_MS = 60_000;

export function toolNotFoundMessage(
  ghostId: string,
  tool: string,
  manifest: Partial<Pick<GhostManifest, 'schemaVersion' | 'tools' | 'mcpApps' | 'network'>>,
  audience?: 'model' | 'app',
): string {
  const declaredTools = manifest.tools ?? [];
  const names = declaredTools
    .filter((t) => !audience || pluginToolVisible(manifest, t.name, audience))
    .map((t) => t.name);
  if (audience === 'model' && declaredTools.some((t) => t.name === tool) &&
      !pluginToolVisible(manifest, tool, 'model') && pluginToolVisible(manifest, tool, 'app')) {
    const ui = getPluginToolUi(manifest);
    const openers = names.filter((name) => ui?.tools[name]?.resourceUri);
    const next = openers.length
      ? `请先通过 ghost_call 调用模型可见的开页面工具: ${openers.join(', ')}，再由页面调用 ${tool}。`
      : `当前没有模型可见的开页面工具；请先查看模型可见的工具: ${names.length ? names.join(', ') : '(无)'}。`;
    return `插件 ${ghostId} 已声明工具 ${tool}，但它只供插件页面调用，模型不能直接 ghost_call。${next}不要据此判定插件缺少该能力。`;
  }
  if (names.includes('call_tool')) {
    return (
      `插件 ${ghostId} 没有名为 ${tool} 的顶层工具——它采用二级分派:具体操作经 call_tool 下发,` +
      `正确形态 ghost_call({ghost_id:"${ghostId}",tool:"call_tool",args:{name:"${tool}",args:{...}}});` +
      `操作名与参数先调 list_tools 查询。不要据此判定插件缺少该能力。`
    );
  }
  return `插件 ${ghostId} 没有工具 ${tool};可用工具: ${names.length > 0 ? names.join(', ') : '(未声明任何工具)'}`;
}

export class GhostPipeDispatcher {
  private readonly pending = new Map<string, PendingCall>();
  private readonly wakingSharedGuestCalls = new Map<string, Map<symbol, { ownerScopeSnapshot: unknown; runtimeGen?: number }>>();
  private readonly runtimeGenerations = new Map<string, number>();
  private readonly lastRuntimeStates = new Map<string, GhostRuntimeState>();
  private readonly taintedSharedGuestRuntimes = new Map<string, { ownerScopeSnapshot: unknown; runtimeGen: number }>();
  private readonly sessionCalls = new Map<string, Set<AbortController>>();

  constructor(private readonly deps: PipeDispatcherDeps) {}

  pendingCount(): number {
    return this.pending.size;
  }

  hasPendingCallsFor(ghostId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.ghostId === ghostId) return true;
    }
    return false;
  }

  hasPendingAgentCallsFor(ghostId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.ghostId === ghostId && entry.agentCall && !entry.sourceSignal?.aborted &&
          !entry.lifetime.signal.aborted && isGhostOwnerScopeUsable(this.deps.ownerScope, entry.ownerScopeSnapshot)) return true;
    }
    return false;
  }

  private livePendingCall(ghostId: string, callId: string): PendingCall | null {
    const entry = this.pending.get(callId);
    if (
      !entry ||
      entry.ghostId !== ghostId ||
      entry.lifetime.signal.aborted ||
      entry.sourceSignal?.aborted ||
      !this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)
    ) {
      return null;
    }
    return entry;
  }

  pendingCallInfoFor(ghostId: string, callId: string): { sessionId: string | null; sharedGuest: boolean } | null {
    const entry = this.livePendingCall(ghostId, callId);
    if (!entry) return null;
    return { sessionId: entry.sessionId ?? null, sharedGuest: entry.sharedGuest === true };
  }

  pendingCallSessionIdFor(ghostId: string, callId: string): string | null {
    return this.livePendingCall(ghostId, callId)?.sessionId ?? null;
  }

  hasPendingSharedGuestCallFor(ghostId: string, isGuestSession?: (sessionId: string) => boolean): boolean {
    const currentGen = this.runtimeGenerations.get(ghostId) ?? 0;
    const waking = this.wakingSharedGuestCalls.get(ghostId);
    if (waking) {
      for (const entry of waking.values()) {
        if (
          (entry.runtimeGen === undefined || entry.runtimeGen === currentGen) &&
          isGhostOwnerScopeUsable(this.deps.ownerScope, entry.ownerScopeSnapshot)
        ) {
          return true;
        }
      }
    }
    for (const entry of this.pending.values()) {
      if (
        entry.ghostId !== ghostId ||
        entry.lifetime.signal.aborted ||
        !isGhostOwnerScopeUsable(this.deps.ownerScope, entry.ownerScopeSnapshot)
      ) {
        continue;
      }
      if (entry.sharedGuest === true) return true;
      if (entry.sessionId && isGuestSession?.(entry.sessionId)) return true;
    }
    const tainted = this.taintedSharedGuestRuntimes.get(ghostId);
    if (tainted) {
      if (tainted.runtimeGen !== currentGen) {
        this.taintedSharedGuestRuntimes.delete(ghostId);
      } else if (isGhostOwnerScopeUsable(this.deps.ownerScope, tainted.ownerScopeSnapshot)) {
        return true;
      }
    }
    return false;
  }

  pendingCallSessionIdsFor(ghostId: string): string[] {
    const sessionIds = new Set<string>();
    for (const entry of this.pending.values()) {
      if (
        entry.ghostId !== ghostId ||
        !entry.sessionId ||
        entry.lifetime.signal.aborted ||
        entry.sourceSignal?.aborted ||
        !this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)
      ) {
        continue;
      }
      sessionIds.add(entry.sessionId);
    }
    return [...sessionIds];
  }

  async callGhostTool(request: Parameters<GhostPipeDispatcher['dispatchCall']>[0]): Promise<GhostToolCallResult> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted) abort();
    const sessionId = request.sessionId;
    const sharedGuest = request.sharedGuest === true
      || (sessionId ? isSharedGuestTurnActive(sessionId) : false);
    if (sessionId) {
      const calls = this.sessionCalls.get(sessionId) ?? new Set<AbortController>();
      calls.add(controller);
      this.sessionCalls.set(sessionId, calls);
    }
    try {
      return await this.dispatchCall({
        ...request,
        ...(sharedGuest ? { sharedGuest: true } : {}),
        signal: controller.signal,
      });
    } finally {
      request.signal?.removeEventListener('abort', abort);
      if (sessionId) {
        const calls = this.sessionCalls.get(sessionId);
        calls?.delete(controller);
        if (calls?.size === 0) this.sessionCalls.delete(sessionId);
      }
    }
  }

  private async dispatchCall(request: {
    ghostId: string;
    agentCall?: boolean;
    namespace?: string | null;
    tool: string;
    args: Record<string, unknown>;
    callId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    sessionId?: string;
    sharedGuest?: true;
    isCurrent?: () => boolean;
    recordUsage?: false;
    onProgress?: (progress: GhostToolProgress) => void;
    mailReaderOpened?: true;
  }): Promise<GhostToolCallResult> {
    const { ghostId, namespace, tool, args } = request;

    const ghost = this.deps.getGhost(ghostId, namespace);
    if (!ghost) {
      return { ok: false, errorCode: 'GHOST_NOT_FOUND', message: `插件 ${ghostId} 未安装或已卸载` };
    }
    if (!ghost.enabled) {
      return { ok: false, errorCode: 'GHOST_ASLEEP', message: `插件 ${ghostId} 未启用(可在主界面侧边栏「插件」中启用)` };
    }
    const declared = ghost.manifest.tools?.some((t) => t.name === tool);
    if (!declared) {
      return { ok: false, errorCode: 'TOOL_NOT_FOUND', message: toolNotFoundMessage(ghostId, tool, ghost.manifest) };
    }
    const storagePart = installedGhostStoragePart(ghost);
    if (this.deps.runtimeStateOf(storagePart) === 'fused') {
      return { ok: false, errorCode: 'GHOST_CRASHED', message: `插件 ${ghostId} 已熔断(反复崩溃),重载或重新启用后再试` };
    }
    let ownerScopeSnapshot: unknown;
    try {
      ownerScopeSnapshot = this.deps.ownerScope?.capture();
    } catch {
      return this.ownerBoundaryResult();
    }

    const callId = request.callId && request.callId.length > 0 ? request.callId : randomUUID();
    const initialSharedGuest = request.sharedGuest === true
      || (request.sessionId ? isSharedGuestTurnActive(request.sessionId) : false);
    const wakeToken = initialSharedGuest ? Symbol('waking-shared-guest') : undefined;
    const wakeEntry = wakeToken
      ? { ownerScopeSnapshot, runtimeGen: undefined as number | undefined }
      : undefined;
    const releaseWakeToken = () => {
      if (!wakeToken) return;
      const tokens = this.wakingSharedGuestCalls.get(storagePart);
      if (tokens?.delete(wakeToken) && tokens.size === 0) {
        this.wakingSharedGuestCalls.delete(storagePart);
      }
    };
    let awakenedGen: number | undefined;
    const preserveWakeIfRuntimeAlive = () => {
      if (!wakeToken || awakenedGen === undefined) return;
      this.recordTaintedRuntime(storagePart, ownerScopeSnapshot, awakenedGen);
    };
    let handedOffToPending = false;
    try {
      const stateBeforeSpawn = this.deps.runtimeStateOf(storagePart);
      if (stateBeforeSpawn !== 'running') {
        this.deps.log?.info('ghost tool waiting for sandbox readiness', {
          ghostId: storagePart, tool, callId, state: stateBeforeSpawn,
        });
        const genBeforeSpawn = this.runtimeGenerations.get(storagePart) ?? 0;
        if (wakeToken && wakeEntry) {
          const tokens = this.wakingSharedGuestCalls.get(storagePart)
            ?? new Map<symbol, { ownerScopeSnapshot: unknown; runtimeGen?: number }>();
          tokens.set(wakeToken, wakeEntry);
          this.wakingSharedGuestCalls.set(storagePart, tokens);
        }
        const spawnPromise = this.deps.spawn(ghost);
        const stateAfterSpawn = this.deps.runtimeStateOf(storagePart);
        const genAfterSpawn = this.runtimeGenerations.get(storagePart) ?? 0;
        if (
          (stateAfterSpawn === 'starting' || stateAfterSpawn === 'running') &&
          (stateBeforeSpawn !== 'starting' || genAfterSpawn !== genBeforeSpawn)
        ) {
          awakenedGen = genAfterSpawn;
          if (wakeEntry) wakeEntry.runtimeGen = genAfterSpawn;
        } else {
          releaseWakeToken();
        }
        const spawned = await spawnPromise;
        if (!spawned.ok) {
          return { ok: false, errorCode: 'GHOST_CRASHED', message: `插件启动失败:${spawned.reason}` };
        }
      }
      if (!this.ownerScopeUsable(storagePart, ownerScopeSnapshot)) {
        return this.ownerBoundaryResult();
      }
      if (request.isCurrent && !request.isCurrent()) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'The plugin tool authorization changed before dispatch.' };
      }
      if (this.deps.runtimeStateOf(storagePart) !== 'running') {
        return { ok: false, errorCode: 'GHOST_CRASHED', message: '插件就绪前已停止' };
      }

      let toolArgs = args;
      if (ghost.manifest.mail === true && ghost.manifest.mailReader?.tool === tool) {
        toolArgs = { ...args };
        delete toolArgs.markRead;
        delete toolArgs.openDraft;
        if (request.mailReaderOpened === true) toolArgs.openDraft = true;
        if (request.mailReaderOpened === true && ghost.manifest.mailReader.markRead === true)
          toolArgs.markRead = true;
      }
      const payload: GhostPipeToolCall = { type: 'tool-call', callId, tool, args: toolArgs };

      return await new Promise<GhostToolCallResult>((resolve) => {
        const startedAt = Date.now();
        const baseTimeoutMs = this.baseTimeoutMs(request.timeoutMs);
        const sharedGuest = initialSharedGuest
          || (request.sessionId ? isSharedGuestTurnActive(request.sessionId) : false);
        const dispatchGen = this.runtimeGenerations.get(storagePart) ?? 0;
        const entry: PendingCall = {
          agentCall: request.agentCall === true,
          sessionId: request.sessionId,
          ...(sharedGuest ? { sharedGuest: true } : {}),
          ghostId: storagePart,
          tool,
          ownerScopeSnapshot,
          runtimeGen: dispatchGen,
          claimedBindings: new Map(),
          resolve,
          timer: undefined,
          startedAt,
          baseTimeoutMs,
          timeoutExtensionsAllowed: request.timeoutMs === undefined,
          deadlineAt: startedAt + baseTimeoutMs,
          holds: 0,
          lifetime: new AbortController(),
          sourceSignal: request.signal,
          onProgress: request.onProgress,
        };
        if (request.recordUsage !== false) {
          this.observeUsage(() => { entry.usage = this.deps.prepareUsage?.(ghost, callId, tool, request.sessionId); });
        }
        this.pending.set(callId, entry);
        handedOffToPending = true;
        releaseWakeToken();
        this.deps.onActivity?.(storagePart);
        this.armTimer(callId, entry);

        const delivered = (accepted: boolean, deliveryErrorCode?: SafeTransportErrorCode) => {
          if (!this.ownerScopeUsable(storagePart, ownerScopeSnapshot)) {
            this.settle(callId, this.ownerBoundaryResult(), 'failed', undefined, false);
            return;
          }
          if (!accepted) {
            if (sharedGuest) this.recordTaintedRuntime(storagePart, ownerScopeSnapshot, dispatchGen);
            this.settle(callId, { ok: false, errorCode: 'GHOST_CRASHED', message: '电子脑离线,派发失败' }, 'failed', deliveryErrorCode, false);
          } else {
            if (sharedGuest) this.recordTaintedRuntime(storagePart, ownerScopeSnapshot, dispatchGen);
            entry.usageAccepted = true;
            this.observeUsage(() => entry.usage?.accepted(Date.now()));
            if (entry.usageOutcome) this.observeUsage(() => entry.usage?.settled(entry.usageOutcome!));
          }
        };
        const deliveryFailed = (error: unknown) => delivered(false,
          error instanceof Error && error.name === 'AbortError' ? undefined : extractSafeTransportErrorCode(error));
        try {
          const delivery = this.deps.sendToGhost(storagePart, payload);
          if (typeof delivery === 'boolean') delivered(delivery);
          else void delivery.then(delivered, deliveryFailed);
        } catch (error) { deliveryFailed(error); }
      });
    } finally {
      if (!handedOffToPending) preserveWakeIfRuntimeAlive();
      releaseWakeToken();
    }
  }

  cancelSessionCalls(sessionId: string): void {
    for (const controller of this.sessionCalls.get(sessionId) ?? []) controller.abort();
  }

  private recordTaintedRuntime(ghostId: string, ownerScopeSnapshot: unknown, runtimeGen: number): void {
    const state = this.deps.runtimeStateOf(ghostId);
    if (state === 'off' || state === 'crashed' || state === 'fused') return;
    if ((this.runtimeGenerations.get(ghostId) ?? 0) !== runtimeGen) return;
    if (!isGhostOwnerScopeUsable(this.deps.ownerScope, ownerScopeSnapshot)) return;
    this.taintedSharedGuestRuntimes.set(ghostId, { ownerScopeSnapshot, runtimeGen });
  }

  private isGuestCall(entry: PendingCall): boolean {
    return entry.sharedGuest === true
      || (entry.sessionId ? isSharedGuestTurnActive(entry.sessionId) : false);
  }

  private cancelBoundCall(callId: string): void {
    this.settle(callId, { ok: false, errorCode: 'CANCELLED', message: 'Plugin tool call cancelled' }, 'cancelled');
  }

  getPendingCallSignal(ghostId: string, callId: string): AbortSignal | null {
    const entry = this.pending.get(callId);
    if (!entry || entry.ghostId !== ghostId || !this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)) return null;
    if (!entry.cancellationBound) {
      entry.cancellationBound = true;
      const abort = () => this.cancelBoundCall(callId);
      entry.sourceSignal?.addEventListener('abort', abort, { once: true });
      entry.detachAbort = () => entry.sourceSignal?.removeEventListener('abort', abort);
    }
    if (entry.sourceSignal?.aborted) {
      this.cancelBoundCall(callId);
      return null;
    }
    return entry.lifetime.signal;
  }

  getPendingCallSessionId(ghostId: string, callId: string): string | null {
    const entry = this.pending.get(callId);
    if (!entry?.cancellationBound || entry.ghostId !== ghostId || entry.lifetime.signal.aborted ||
      entry.sourceSignal?.aborted || !this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)) return null;
    return entry.sessionId ?? null;
  }


  claimPendingCall(
    ghostId: string,
    callId: string,
    callerTool: string,
    binding: string,
    requestKey: string,
  ): boolean {
    const entry = this.pending.get(callId);
    if (!entry || entry.ghostId !== ghostId || entry.tool !== callerTool) return false;
    const existing = entry.claimedBindings.get(binding);
    if (!existing) {
      entry.claimedBindings.set(binding, {
        callerTool,
        requestKey,
        attempts: 1,
        active: true,
        consumed: false,
      });
      return true;
    }
    if (
      existing.callerTool !== callerTool ||
      existing.requestKey !== requestKey ||
      existing.active ||
      existing.consumed ||
      existing.attempts >= 2
    ) {
      return false;
    }
    existing.attempts += 1;
    existing.active = true;
    return true;
  }

  settlePendingCallClaim(
    ghostId: string,
    callId: string,
    callerTool: string,
    binding: string,
    requestKey: string,
    allowRetry: boolean,
  ): boolean {
    const entry = this.pending.get(callId);
    const claim = entry?.claimedBindings.get(binding);
    if (
      !entry ||
      entry.ghostId !== ghostId ||
      entry.tool !== callerTool ||
      !claim ||
      claim.callerTool !== callerTool ||
      claim.requestKey !== requestKey ||
      !claim.active
    ) {
      return false;
    }
    claim.active = false;
    if (!allowRetry || claim.attempts >= 2) claim.consumed = true;
    return true;
  }

  private baseTimeoutMs(override?: number): number {
    const requested = Number.isFinite(override)
      ? Math.max(1, Math.floor(override as number))
      : this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return Math.min(requested, GHOST_PIPE_CALL_MAX_TOTAL_MS);
  }

  private armTimer(callId: string, entry: PendingCall): void {
    (this.deps.clearTimeoutFn ?? clearTimeout)(entry.timer);
    const setT = this.deps.setTimeoutFn ?? setTimeout;
    entry.timer = setT(() => {
      if (this.pending.delete(callId)) {
        if (this.isGuestCall(entry)) {
          this.recordTaintedRuntime(entry.ghostId, entry.ownerScopeSnapshot, entry.runtimeGen);
        }
        this.deps.onActivity?.(entry.ghostId);
        this.noteUsageOutcome(entry, 'timed-out');
        entry.detachAbort?.();
        entry.lifetime.abort();
        this.deps.log?.warn('ghost tool call timed out', {
          ghostId: entry.ghostId,
          tool: entry.tool,
          callId,
          totalMs: Date.now() - entry.startedAt,
        });
        entry.resolve({
          ok: false,
          errorCode: 'TIMEOUT',
          message: `工具 ${entry.tool} 执行超时(任务可能仍在后台继续,稍后重试或许能直接取回已完成的结果)`,
        });
      }
    }, Math.max(0, entry.deadlineAt - Date.now()));
  }

  private extendDeadline(callId: string, entry: PendingCall, targetAt: number): void {
    const cap = entry.startedAt + GHOST_PIPE_CALL_MAX_TOTAL_MS;
    const next = Math.min(Math.max(targetAt, entry.deadlineAt), cap);
    if (next <= entry.deadlineAt) return;
    entry.deadlineAt = next;
    this.armTimer(callId, entry);
  }

  holdCall(ghostId: string, callId: string, budgetMs: number): void {
    const entry = this.pending.get(callId);
    if (!entry || entry.ghostId !== ghostId) return;
    if (!entry.timeoutExtensionsAllowed) return;
    entry.holds += 1;
    this.extendDeadline(callId, entry, Date.now() + budgetMs + HOLD_SETTLE_GRACE_MS);
  }

  releaseCall(ghostId: string, callId: string): void {
    const entry = this.pending.get(callId);
    if (!entry || entry.ghostId !== ghostId) return;
    entry.holds = Math.max(0, entry.holds - 1);
    if (entry.holds > 0) return;
    const target = Math.max(entry.startedAt + entry.baseTimeoutMs, Date.now() + HOLD_SETTLE_GRACE_MS);
    if (target < entry.deadlineAt) {
      entry.deadlineAt = target;
      this.armTimer(callId, entry);
    }
  }

  handleToolProgress(senderGhostId: string, payload: unknown): { accepted: boolean; reason?: string } {
    const p = payload as { callId?: unknown; progress?: unknown; total?: unknown; message?: unknown };
    if (typeof p?.callId !== 'string') {
      return { accepted: false, reason: 'tool-progress 载荷形状不合法' };
    }
    const entry = this.pending.get(p.callId);
    if (!entry) {
      return { accepted: false, reason: '卷子不存在或已过期' };
    }
    if (entry.ghostId !== senderGhostId) {
      return { accepted: false, reason: '不是你的卷子' };
    }
    if (!this.ownerScopeUsable(senderGhostId, entry.ownerScopeSnapshot)) {
      this.settle(p.callId, this.ownerBoundaryResult());
      return { accepted: false, reason: '账号边界已变化' };
    }
    if (p.progress !== undefined) {
      if (typeof p.progress !== 'number' || !Number.isFinite(p.progress) || p.progress < 0 ||
          (p.total !== undefined && (typeof p.total !== 'number' || !Number.isFinite(p.total) || p.total < p.progress)) ||
          (p.message !== undefined && (typeof p.message !== 'string' || p.message.length > 4096))) {
        return { accepted: false, reason: 'tool-progress 进度值不合法' };
      }
      entry.progressHighWater = Math.max(entry.progressHighWater ?? 0, p.progress);
      try { entry.onProgress?.({ progress: p.progress, ...(typeof p.total === 'number' ? { total: p.total } : {}),
        ...(typeof p.message === 'string' ? { message: p.message } : {}) }); } catch { }
    }
    if (entry.timeoutExtensionsAllowed) {
      this.extendDeadline(p.callId, entry, Date.now() + entry.baseTimeoutMs);
    }
    return { accepted: true };
  }

  createHostProgress(ghostId: string, callId: string | undefined) {
    const entry = callId ? this.pending.get(callId) : undefined;
    let previousBytes = 0;
    return (bytes: number | undefined, total: number | undefined, message: string): void => {
      if (!entry || !callId || this.pending.get(callId) !== entry || entry.ghostId !== ghostId) return;
      const delta = bytes === undefined ? 1 : Math.max(0, bytes - previousBytes);
      if (bytes !== undefined) previousBytes = bytes;
      if (delta === 0) return;
      const progress = (entry.progressHighWater ?? 0) + delta;
      this.handleToolProgress(ghostId, { callId, progress,
        ...(total !== undefined && bytes !== undefined ? { total: progress + Math.max(0, total - bytes) } : {}),
        message: bytes === undefined ? message : `${message} (${bytes}${total === undefined ? '' : ` / ${total}`} bytes)`,
      });
    };
  }

  handleToolResult(senderGhostId: string, payload: unknown): { accepted: boolean; reason?: string } {
    const p = payload as {
      callId?: unknown;
      ok?: unknown;
      result?: unknown;
      images?: unknown;
      errorCode?: unknown;
      message?: unknown;
    };
    if (typeof p?.callId !== 'string' || typeof p?.ok !== 'boolean') {
      return { accepted: false, reason: 'tool-result 载荷形状不合法' };
    }
    const entry = this.pending.get(p.callId);
    if (!entry) {
      return { accepted: false, reason: '卷子不存在或已过期' };
    }
    if (entry.ghostId !== senderGhostId) {
      this.deps.log?.warn('ghost tool result identity mismatch', {
        callId: p.callId,
        expected: entry.ghostId,
        actual: senderGhostId,
      });
      return { accepted: false, reason: '不是你的卷子' };
    }
    if (!this.ownerScopeUsable(senderGhostId, entry.ownerScopeSnapshot)) {
      this.settle(p.callId, this.ownerBoundaryResult());
      return { accepted: false, reason: '账号边界已变化' };
    }
    const shown = p.ok ? normalizeGhostModelImages(p.images) : { images: [], dropped: 0 };
    if (shown.dropped) {
      this.deps.log?.warn('ghost tool result images dropped', { callId: p.callId, dropped: shown.dropped });
    }
    const result: GhostToolCallResult = p.ok
      ? { ok: true, result: p.result ?? null, ...(shown.images.length ? { images: shown.images } : {}) }
      : {
          ok: false,
          errorCode: isGhostPluginErrorCode(p.errorCode) ? p.errorCode : 'PLUGIN_TOOL_ERROR',
          message: typeof p.message === 'string' ? p.message : '插件执行失败',
        };
    this.settle(p.callId, result);
    return { accepted: true };
  }

  onRuntimeState(ghostId: string, state: GhostRuntimeState): void {
    const prev = this.lastRuntimeStates.get(ghostId);
    this.lastRuntimeStates.set(ghostId, state);
    if (state === 'running') return;
    if (state === 'starting') {
      if (prev === undefined || prev === 'off' || prev === 'crashed' || prev === 'fused') {
        this.taintedSharedGuestRuntimes.delete(ghostId);
        this.runtimeGenerations.set(ghostId, (this.runtimeGenerations.get(ghostId) ?? 0) + 1);
      }
      return;
    }
    const terminal = state !== 'stopping';
    if (terminal) {
      this.taintedSharedGuestRuntimes.delete(ghostId);
      if (prev !== state) {
        this.runtimeGenerations.set(ghostId, (this.runtimeGenerations.get(ghostId) ?? 0) + 1);
      }
    }
    const isCrash = state === 'crashed' || state === 'fused';
    for (const [callId, entry] of [...this.pending]) {
      if (entry.ghostId !== ghostId) continue;
      this.settle(
        callId,
        isCrash
          ? { ok: false, errorCode: 'GHOST_CRASHED', message: '插件执行中崩溃' }
          : { ok: false, errorCode: 'GHOST_ASLEEP', message: '插件执行中被停用' },
        isCrash ? 'failed' : 'cancelled',
        undefined,
        !terminal,
      );
    }
    if (terminal) this.taintedSharedGuestRuntimes.delete(ghostId);
  }

  private settle(
    callId: string, result: GhostToolCallResult,
    outcome: PluginUsageOutcome = result.ok ? 'succeeded' : 'failed',
    deliveryErrorCode?: SafeTransportErrorCode,
    preserveRuntimeTaint = true,
  ): void {
    const entry = this.pending.get(callId);
    if (!entry) return;
    this.pending.delete(callId);
    if (preserveRuntimeTaint && this.isGuestCall(entry)) {
      this.recordTaintedRuntime(entry.ghostId, entry.ownerScopeSnapshot, entry.runtimeGen);
    }
    this.deps.onActivity?.(entry.ghostId);
    this.noteUsageOutcome(entry, outcome);
    (this.deps.clearTimeoutFn ?? clearTimeout)(entry.timer);
    entry.detachAbort?.();
    entry.lifetime.abort();
    if (deliveryErrorCode) {
      this.deps.log?.warn('ghost tool call delivery failed', { code: deliveryErrorCode });
    } else {
      this.deps.log?.info('ghost tool call completed', {
        ghostId: entry.ghostId,
        tool: entry.tool,
        callId,
        ok: result.ok,
        ...(result.ok ? {} : { errorCode: result.errorCode }),
        totalMs: Date.now() - entry.startedAt,
      });
    }
    entry.resolve(result);
  }

  private noteUsageOutcome(entry: PendingCall, outcome: PluginUsageOutcome): void {
    entry.usageOutcome = outcome;
    if (entry.usageAccepted) this.observeUsage(() => entry.usage?.settled(outcome));
  }

  private observeUsage(fn: () => void): void {
    try { fn(); } catch { this.deps.log?.warn('plugin usage observer unavailable'); }
  }

  private ownerScopeUsable(ghostId: string, captured: unknown): boolean {
    if (isGhostOwnerScopeUsable(this.deps.ownerScope, captured)) return true;
    this.deps.ownerScope?.onInvalidated?.(ghostId);
    return false;
  }

  private ownerBoundaryResult(): GhostToolCallResult {
    return {
      ok: false,
      errorCode: 'GHOST_ASLEEP',
      message: 'Plugin owner boundary changed before dispatch; retry after the active session settles.',
    };
  }
}
