import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { eq } from 'drizzle-orm';
import { parseGhostModelRoute, parseGhostContextBlocks, parseGhostMemoryEntries, type GhostContextBlock, type GhostMemoryEntry } from '@cindy/plugin-protocol';
import { GHOST_COMPOSER_STATE_EVENT, GHOST_COMPOSER_STATE_TOPIC, type GhostComposerState } from '@cindy/plugin-protocol';
import { isRuntimePluginPoint } from '../../shared/pluginRuntime.js';
import { parseToolLifecycleVerdict } from '../../shared/pluginToolLifecycle.js';
import {
  MODEL_REQUEST_SOURCE, MODEL_REQUEST_USAGE, MODEL_SUBAGENT_USAGE,
  type ModelRequestIdentity, type SubagentUsageOrigin, type ToolLifecycleVerdict,
} from '@cindy/maker-core/tool-lifecycle';
import { ModelRequestUsageTurn } from '../maker-host/model-request-usage.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';

import {
  GHOST_ASSISTANT_HOOK_TIMEOUT_MS,
  GHOST_HOOK_FUSE_THRESHOLD,
  GHOST_HOOK_REWRITE_MAX_CHARS,
  GHOST_HOOK_TIMEOUT_MS,
  GHOST_SUB_QUEUE_MAX,
  GHOST_CONTROL_POINTS,
  GHOST_MODEL_REQUEST_MAX_CHARS,
  ghostControlPointActive,
  ghostInstallApprovalToken,
  ghostTaskEventApproved,
  type GhostActivityEventName,
  type GhostControlPointData,
  type GhostControlPointId,
  type GhostRuntimeControlPointResult,
  type GhostModelRoute,
  type GhostDidEventData,
  type GhostDidEventName,
  type GhostEventActivityData,
  type GhostEventInteractionActivityData,
  type GhostEventThinkingData,
  type GhostEventTurnEndData,
  type GhostEventSubagentUsageData,
  type GhostTurnUsageSegment,
  type GhostEventTurnStartData,
  type GhostMessageHookData,
  type GhostPipeEventPush,
  type GhostSubscribeTopic,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { isGhostOwnerScopeUsable, type GhostOwnerScope } from './ghostOwnerScope.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';
import { getDbClient } from '../localDb/client/current.js';
import * as localDbSchema from '../localDb/schema.js';
import { findInstalledGhostByInstanceId, installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { RUNTIME_PLUGIN_RESULT_CURRENT, type RuntimePluginControlResult, type RuntimePluginDispatchTarget, type PayloadPluginScope, type NewTaskPluginScope } from './runtimeControl.js';

const BLOCK_REASON_MAX_CHARS = 200;

type HookVerdict = {
  action: 'allow' | 'block' | 'rewrite' | 'render' | 'skip' | 'route' | 'transform' | 'context' | 'memories' | 'tool';
  tool?: ToolLifecycleVerdict;
  blocks?: GhostContextBlock[];
  entries?: GhostMemoryEntry[];
  route?: GhostModelRoute;
  request?: Record<string, unknown>;
  readbackTool?: string;
  reason?: string;
  text?: string;
  html?: string;
  height?: number;
};

type MessageHookContext = Pick<GhostMessageHookData, 'model'>;
const userHookContext = new AsyncLocalStorage<MessageHookContext>();
const assistantHookContext = new AsyncLocalStorage<Promise<MessageHookContext>>();

function boundMessageHookContext(
  context: Promise<MessageHookContext>,
  timeoutMs: number,
): Promise<MessageHookContext> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = new Promise<MessageHookContext>((resolve) => {
    timer = setTimeout(() => resolve({}), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([context.catch(() => ({})), fallback]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function withGhostAssistantHookModel<T>(model: Promise<string>, task: () => T): T {
  const context = boundMessageHookContext(
    model.then((value) => (value && value !== 'unknown' ? { model: value } : {})),
    GHOST_ASSISTANT_HOOK_TIMEOUT_MS / 2,
  );
  return assistantHookContext.run(context, task);
}

export function resolveGhostUserHookModel(
  turnRunning: boolean,
  liveModel: string | undefined,
  queuedModel: string | undefined,
): string | undefined {
  return turnRunning ? liveModel : queuedModel;
}

export function withGhostUserHookModel<T>(model: string | undefined, task: () => T): T {
  return model && model !== 'unknown' ? userHookContext.run({ model }, task) : task();
}

export type GhostScreenResult =
  | { action: 'allow' }
  | { action: 'block'; ghostId: string; ghostName: string; reason: string }
  | { action: 'rewrite'; ghostId: string; ghostName: string; text: string };

export type GhostAssistantScreenResult =
  | { action: 'allow' }
  | { action: 'rewrite'; ghostId: string; ghostName: string; text: string }
  | { action: 'render'; ghostId: string; ghostName: string; html: string; height?: number; text: string };

export interface GhostSubscriptionGatewayDeps {
  listGhosts(): InstalledGhost[];
  listGhostsAsync?(): Promise<InstalledGhost[]>;
  findGhostForDelivery?(id: string): InstalledGhost | null;
  isRunning(ghostId: string): boolean;
  isRunningInstall?(ghost: InstalledGhost): boolean;
  wake(ghost: InstalledGhost): Promise<void>;
  sendToGhost(ghostId: string, payload: GhostPipeEventPush, synchronousInstall?: InstalledGhost): boolean | void;
  hookDeliveryPauseSignal?(): AbortSignal;
  now(): number;
  onHookFused?(ghost: InstalledGhost, ownerStamp?: unknown): void;
  ownerScope?: GhostOwnerScope;
  newHookId?(): string;
  onControlPointFailure?(kind: 'timeout' | 'rejected'): void;
  resolveMessageHookContext?(sessionId: string): MessageHookContext | Promise<MessageHookContext>;
  log?: {
    info(msg: string, meta?: Record<string, unknown>): void;
    warn(msg: string, meta?: Record<string, unknown>): void;
  };
}

async function readMessageHookContext(sessionId: string): Promise<MessageHookContext> {
  const rows = await getDbClient()
    .drizzle.select({
      model: localDbSchema.sessions.model,
    })
    .from(localDbSchema.sessions)
    .where(eq(localDbSchema.sessions.id, sessionId))
    .limit(1);
  const row = rows[0];
  if (!row) return {};
  return { model: row.model ?? undefined };
}

interface SubEntry {
  seq: number;
  buffer: GhostPipeEventPush[];
  pendingDropped: number;
  waking: boolean;
  hookFails: number;
  pointFails: number;
  pointFused: boolean;
  hookFused: boolean;
  ownerScope: unknown;
}

interface PendingHook {
  ghostId: string;
  sessionId?: string;
  sharedGuest?: true;
  woke?: boolean;
  delivered?: boolean;
  ownerScope: unknown;
  resolve(verdict: HookVerdict | null): void;
}

export class GhostSubscriptionGateway {
  private readonly entries = new Map<string, SubEntry>();
  private readonly pendingHooks = new Map<string, PendingHook>();
  private readonly lastRuntimeStates = new Map<string, GhostRuntimeState>();
  private readonly deliveredGuestEventRuntimes = new Map<string, unknown>();
  private readonly sharedGuestEvents = new WeakSet<GhostPipeEventPush>();
  private discovery: { owner: unknown; promise: Promise<InstalledGhost[]>; pause?: AbortSignal } | null = null;
  private readonly contentRecipients = new WeakMap<GhostPipeEventPush, InstalledGhost>();
  private readonly composerScopes = new WeakMap<GhostPipeEventPush, () => boolean>();

  constructor(private readonly deps: GhostSubscriptionGatewayDeps) {}

  async preparePublish(topic: GhostSubscribeTopic): Promise<
    ((name: GhostDidEventName, data: GhostDidEventData) => void) | null
  > {
    const pause = this.deps.hookDeliveryPauseSignal?.();
    if (pause?.aborted) return null;
    const owner = this.captureOwnerScope();
    if (!this.ownerScopeUsable(owner)) return null;
    const ghosts = this.deps.listGhostsAsync
      ? await this.deps.listGhostsAsync()
      : this.deps.listGhosts();
    if (!this.ownerScopeUsable(owner) || !ghosts.some(ghost =>
      ghost.enabled && ghost.manifest.subscribe?.topics?.includes(topic)) || pause?.aborted) return null;
    return (name, data) => {
      if (!this.ownerScopeUsable(owner) || pause?.aborted) return;
      this.publishTo(ghosts, topic, name, data, undefined, this.isGuestEventData(data));
    };
  }

  publish(
    topic: GhostSubscribeTopic,
    name: GhostDidEventName,
    data: GhostDidEventData,
    sharedGuest = false,
  ): void {
    const pause = this.deps.hookDeliveryPauseSignal?.();
    if (pause?.aborted) return;
    const isGuest = sharedGuest || this.isGuestEventData(data);
    if (this.deps.listGhostsAsync) {
      const owner = this.captureOwnerScope();
      if (!this.ownerScopeUsable(owner)) return;
      if (this.discovery && (!this.ownerScopeUsable(this.discovery.owner) || this.discovery.pause?.aborted)) this.discovery = null;
      const discovery = this.discovery ??= { owner, promise: this.deps.listGhostsAsync(), pause };
      void discovery.promise.then((ghosts) => {
        if (!this.ownerScopeUsable(owner) || pause?.aborted) return;
        this.publishTo(ghosts, topic, name, data, undefined, isGuest);
      }).catch(() => {
        this.deps.log?.warn('ghost notification discovery failed');
      }).finally(() => {
        if (this.discovery === discovery) this.discovery = null;
      });
      return;
    }
    this.publishTo(this.deps.listGhosts(), topic, name, data, undefined, isGuest);
  }

  publishIndexed(
    ghosts: InstalledGhost[],
    topic: GhostSubscribeTopic,
    name: GhostDidEventName,
    data: GhostDidEventData,
    sharedGuest = false,
  ): void {
    if (this.deps.hookDeliveryPauseSignal?.().aborted) return;
    const isGuest = sharedGuest || this.isGuestEventData(data);
    if (topic === 'native-recovery') {
      for (const ghost of ghosts) {
        if (ghostTaskEventApproved(ghost, topic) && this.deps.isRunningInstall?.(ghost)) {
          this.dispatchTo(ghost, topic, name, data, undefined, isGuest);
        }
      }
      return;
    }
    this.publishTo(ghosts, topic, name, data, undefined, isGuest);
  }

  publishComposerSnapshot(ghosts: InstalledGhost[], data: GhostComposerState, stillCurrent: () => boolean): void {
    if (this.deps.hookDeliveryPauseSignal?.().aborted || !stillCurrent()) return;
    this.publishTo(ghosts, GHOST_COMPOSER_STATE_TOPIC, GHOST_COMPOSER_STATE_EVENT, data, stillCurrent, this.isGuestEventData(data));
  }

  private publishTo(
    ghosts: InstalledGhost[],
    topic: GhostSubscribeTopic,
    name: GhostDidEventName,
    data: GhostDidEventData,
    composerScope?: () => boolean,
    sharedGuest = false,
  ): void {
    const isGuest = sharedGuest || this.isGuestEventData(data);
    for (const candidate of ghosts) {
      if (!candidate.enabled || !candidate.manifest.subscribe?.topics?.includes(topic)) continue;
      const ghost = this.deps.findGhostForDelivery
        ? this.deps.findGhostForDelivery(installedGhostStoragePart(candidate))
        : candidate;
      if (!ghost || ghostInstallApprovalToken(ghost.approval) !== ghostInstallApprovalToken(candidate.approval)) continue;
      if (!ghost.enabled || !ghostTaskEventApproved(ghost, topic)) continue;
      if (!ghost.manifest.subscribe?.topics?.includes(topic)) continue;
      this.dispatchTo(ghost, topic, name, data, composerScope, isGuest);
    }
  }

  private entry(ghostId: string): SubEntry {
    let e = this.entries.get(ghostId);
    if (!e) {
      e = {
        seq: 0,
        buffer: [],
        pendingDropped: 0,
        waking: false,
        hookFails: 0,
        hookFused: false,
        pointFails: 0,
        pointFused: false,
        ownerScope: undefined,
      };
      this.entries.set(ghostId, e);
    }
    return e;
  }

  private isGuestEventData(
    data: unknown,
    isGuestSession: (sessionId: string) => boolean = isSharedGuestTurnActive,
  ): boolean {
    const sessionId = typeof data === 'object' && data !== null && 'sessionId' in data
      ? (data as { sessionId?: unknown }).sessionId
      : undefined;
    return typeof sessionId === 'string' && isGuestSession(sessionId);
  }

  private dispatchTo(
    ghost: InstalledGhost,
    topic: GhostSubscribeTopic,
    name: GhostDidEventName,
    data: GhostDidEventData,
    composerScope?: () => boolean,
    sharedGuest = false,
  ): void {
    const ghostId = installedGhostStoragePart(ghost);
    const e = this.entry(ghostId);
    const ownerScope = this.captureOwnerScope();
    if (!this.ownerScopeUsable(ownerScope)) {
      this.invalidateOwner(ghostId, e);
      return;
    }
    if (e.ownerScope !== undefined && !this.ownerScopeUsable(e.ownerScope)) {
      this.invalidateOwner(ghostId, e);
    }
    e.ownerScope = ownerScope;
    const evt: GhostPipeEventPush = {
      type: 'event',
      name,
      topic,
      seq: ++e.seq,
      ts: this.deps.now(),
      data,
    };
    if (sharedGuest || this.isGuestEventData(data)) {
      this.sharedGuestEvents.add(evt);
    }
    if (composerScope) this.composerScopes.set(evt, composerScope);
    if (composerScope || topic === 'message' || topic === 'task-state' || topic === 'tool-execution' || topic === 'native-recovery') {
      this.contentRecipients.set(evt, ghost);
    }

    if (topic !== 'tool-execution' && topic !== 'native-recovery' && this.deps.isRunning(ghostId) && e.buffer.length === 0 && !e.waking) {
      if (this.sendOne(ghostId, e, evt, ownerScope, ghost)) return;
    }
    this.buffer(ghost, e, evt, ownerScope);
  }

  private sendOne(
    ghostId: string,
    e: SubEntry,
    evt: GhostPipeEventPush,
    ownerScope = e.ownerScope,
    synchronousInstall?: InstalledGhost,
  ): boolean {
    if (!this.ownerScopeUsable(ownerScope)) {
      this.invalidateOwner(ghostId, e);
      return false;
    }
    const recipient = this.contentRecipients.get(evt);
    const composerScope = this.composerScopes.get(evt);
    if (composerScope && !composerScope()) return true;
    const nativeRecovery = 'topic' in evt && evt.topic === 'native-recovery';
    const live = nativeRecovery
      ? recipient && this.deps.isRunningInstall?.(recipient) ? recipient : undefined
      : synchronousInstall ?? (recipient
        ? this.deps.findGhostForDelivery ? this.deps.findGhostForDelivery(ghostId) : recipient
        : undefined);
    if (nativeRecovery && !live) return true;
    if (recipient && 'topic' in evt) {
      if (!live?.enabled || ghostInstallApprovalToken(live.approval) !== ghostInstallApprovalToken(recipient.approval)
        || !live.manifest.subscribe?.topics?.includes(evt.topic) || !ghostTaskEventApproved(live, evt.topic)) return true;
    }
    const payload = e.pendingDropped > 0 ? { ...evt, dropped: e.pendingDropped } : evt;
    try {
      const delivered = live
        ? this.deps.sendToGhost(ghostId, payload, live)
        : this.deps.sendToGhost(ghostId, payload);
      if (delivered === false) return false;
      if (this.sharedGuestEvents.has(evt) || ('data' in evt && this.isGuestEventData(evt.data))) {
        this.deliveredGuestEventRuntimes.set(ghostId, ownerScope);
      }
      e.pendingDropped = 0;
      return true;
    } catch {
      return false;
    }
  }

  private buffer(
    ghost: InstalledGhost,
    e: SubEntry,
    evt: GhostPipeEventPush,
    ownerScope: unknown,
  ): void {
    if (this.composerScopes.has(evt)) {
      const previous = e.buffer.findIndex(event => this.composerScopes.get(event)?.() === false);
      if (previous !== -1) e.buffer.splice(previous, 1);
    }
    if (e.buffer.length >= GHOST_SUB_QUEUE_MAX) {
      e.buffer.shift();
      e.pendingDropped += 1;
    }
    e.buffer.push(evt);
    this.kickWake(ghost, e, ownerScope, 'topic' in evt && (evt.topic === 'tool-execution' || evt.topic === 'native-recovery'));
  }

  private kickWake(ghost: InstalledGhost, e: SubEntry, ownerScope: unknown, deferRunning = false): void {
    if (e.waking) return;
    if (!this.ownerScopeUsable(ownerScope)) {
      this.invalidateOwner(installedGhostStoragePart(ghost), e);
      return;
    }
    e.waking = true;
    const ready = deferRunning && this.deps.isRunning(installedGhostStoragePart(ghost))
      ? Promise.resolve() : this.deps.wake(ghost);
    void ready
      .then(() => {
        if (this.entries.get(installedGhostStoragePart(ghost)) !== e) return;
        if (!this.ownerScopeUsable(ownerScope)) {
          this.invalidateOwner(installedGhostStoragePart(ghost), e);
          return;
        }
        this.flush(installedGhostStoragePart(ghost), e, ownerScope);
      })
      .catch((err) => {
        this.deps.log?.warn('ghost subscribe wake failed', {
          ghostId: installedGhostStoragePart(ghost),
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        e.waking = false;
        const ghostId = installedGhostStoragePart(ghost);
        if (this.entries.get(ghostId) === e && this.ownerScopeUsable(ownerScope)
          && e.buffer.length > 0 && this.deps.isRunning(ghostId)) this.flush(ghostId, e, ownerScope);
      });
  }

  private captureOwnerScope(): unknown {
    if (!this.deps.ownerScope) return undefined;
    try {
      return this.deps.ownerScope.capture();
    } catch {
      return Symbol('invalid-owner-scope');
    }
  }

  private ownerScopeUsable(captured: unknown): boolean {
    return isGhostOwnerScopeUsable(this.deps.ownerScope, captured);
  }

  private invalidateOwner(ghostId: string, e: SubEntry): void {
    e.buffer.length = 0;
    e.pendingDropped = 0;
    e.ownerScope = undefined;
    this.deliveredGuestEventRuntimes.delete(ghostId);
    for (const [hookId, pending] of this.pendingHooks) {
      if (pending.ghostId !== ghostId) continue;
      this.pendingHooks.delete(hookId);
      pending.resolve(null);
    }
    this.deps.ownerScope?.onInvalidated?.(ghostId);
  }

  onRuntimeState(ghostId: string, state: GhostRuntimeState): void {
    const prev = this.lastRuntimeStates.get(ghostId);
    this.lastRuntimeStates.set(ghostId, state);
    if (state === 'starting') {
      if (prev === undefined || prev === 'off' || prev === 'crashed' || prev === 'fused') {
        this.deliveredGuestEventRuntimes.delete(ghostId);
      }
      return;
    }
    if (state !== 'off' && state !== 'crashed' && state !== 'fused') return;
    this.deliveredGuestEventRuntimes.delete(ghostId);
    for (const [hookId, pending] of this.pendingHooks) {
      if (pending.ghostId !== ghostId || (pending.delivered !== true && pending.woke !== true)) continue;
      this.pendingHooks.delete(hookId);
      pending.resolve(null);
    }
  }

  hasPendingSharedGuestHookFor(ghostId: string, isGuestSession?: (sessionId: string) => boolean): boolean {
    const checkGuest = isGuestSession ?? isSharedGuestTurnActive;
    for (const pending of this.pendingHooks.values()) {
      if (pending.ghostId !== ghostId || !this.ownerScopeUsable(pending.ownerScope)) continue;
      if (pending.sharedGuest === true) return true;
      if (pending.sessionId && checkGuest(pending.sessionId)) return true;
    }
    if (this.deliveredGuestEventRuntimes.has(ghostId)) {
      const ownerScope = this.deliveredGuestEventRuntimes.get(ghostId);
      if (this.ownerScopeUsable(ownerScope)) return true;
      this.deliveredGuestEventRuntimes.delete(ghostId);
    }
    const sub = this.entries.get(ghostId);
    if (sub && sub.buffer.length > 0 && this.ownerScopeUsable(sub.ownerScope)) {
      for (const evt of sub.buffer) {
        if (
          this.sharedGuestEvents.has(evt)
          || ('data' in evt && this.isGuestEventData(evt.data, checkGuest))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private isGuestHook(pending: PendingHook): boolean {
    return pending.sharedGuest === true
      || (pending.sessionId ? isSharedGuestTurnActive(pending.sessionId) : false);
  }

  private removePendingHook(hookId: string, preserveIfDelivered: boolean): boolean {
    const pending = this.pendingHooks.get(hookId);
    if (!pending) return false;
    this.pendingHooks.delete(hookId);
    if (
      preserveIfDelivered &&
      (pending.delivered === true || pending.woke === true) &&
      this.isGuestHook(pending) &&
      this.ownerScopeUsable(pending.ownerScope)
    ) {
      this.deliveredGuestEventRuntimes.set(pending.ghostId, pending.ownerScope);
    }
    return true;
  }

  private flush(ghostId: string, e: SubEntry, ownerScope: unknown): void {
    if (!this.ownerScopeUsable(ownerScope)) {
      this.invalidateOwner(ghostId, e);
      return;
    }
    if (this.deps.hookDeliveryPauseSignal?.().aborted) return;
    e.ownerScope = ownerScope;
    while (e.buffer.length > 0 && this.deps.isRunning(ghostId)) {
      if (!this.sendOne(ghostId, e, e.buffer[0])) break;
      e.buffer.shift();
    }
  }

  async screenUserMessage(
    input: { sessionId: string; text: string },
    ownerStamp?: unknown,
  ): Promise<GhostScreenResult> {
    const ownerScope = this.captureOwnerScope();
    if (!this.ownerScopeUsable(ownerScope)) return { action: 'allow' };
    const sharedGuest = isSharedGuestTurnActive(input.sessionId);
    let context: MessageHookContext | Promise<MessageHookContext> | undefined =
      userHookContext.getStore();
    let currentText = input.text;
    let rewritten = false;
    let lastRewriteGhost: InstalledGhost | null = null;
    for (const ghost of this.deps.listGhosts()) {
      if (!ghost.enabled) continue;
      if (!ghost.manifest.subscribe?.hooks?.includes('will-user-message')) continue;
      const pause = this.deps.hookDeliveryPauseSignal?.();
      if (pause?.aborted) continue;
      const ghostId = installedGhostStoragePart(ghost);
      const e = this.entry(ghostId);
      if (e.hookFused) continue;
      context ??= this.resolveMessageHookContext(input.sessionId, GHOST_HOOK_TIMEOUT_MS / 2);

      const verdict = await this.askOne(ghost, e, 'will-user-message', {
        sessionId: input.sessionId,
        text: currentText,
      }, context, ownerStamp, ownerScope, pause, sharedGuest);
      if (!this.ownerScopeUsable(ownerScope)) return { action: 'allow' };
      if (verdict?.action === 'block') {
        const reason = (verdict.reason ?? '').slice(0, BLOCK_REASON_MAX_CHARS);
        this.deps.log?.info('ghost hook blocked user message', { ghostId, sessionId: input.sessionId });
        return { action: 'block', ghostId, ghostName: ghost.manifest.name, reason };
      }
      if (verdict?.action === 'rewrite' && typeof verdict.text === 'string') {
        const next = verdict.text.slice(0, GHOST_HOOK_REWRITE_MAX_CHARS).trim();
        if (next.length > 0 && next !== currentText) {
          currentText = next;
          rewritten = true;
          lastRewriteGhost = ghost;
          this.deps.log?.info('ghost hook rewrote user message', { ghostId, sessionId: input.sessionId });
        }
      }
    }
    if (rewritten && lastRewriteGhost) {
      return {
        action: 'rewrite',
        ghostId: installedGhostStoragePart(lastRewriteGhost),
        ghostName: lastRewriteGhost.manifest.name,
        text: currentText,
      };
    }
    return { action: 'allow' };
  }

  async screenAssistantMessage(
    input: { sessionId: string; text: string },
    ownerStamp?: unknown,
  ): Promise<GhostAssistantScreenResult> {
    const ownerScope = this.captureOwnerScope();
    if (!this.ownerScopeUsable(ownerScope)) return { action: 'allow' };
    const sharedGuest = isSharedGuestTurnActive(input.sessionId);
    let context: MessageHookContext | Promise<MessageHookContext> | undefined =
      assistantHookContext.getStore();
    let currentText = input.text;
    let lastRewriteGhost: InstalledGhost | null = null;
    let renderGhost: InstalledGhost | null = null;
    let renderHtml = '';
    let renderHeight: number | undefined;
    for (const ghost of this.deps.listGhosts()) {
      if (!ghost.enabled) continue;
      if (!ghost.manifest.subscribe?.hooks?.includes('will-assistant-message')) continue;
      const pause = this.deps.hookDeliveryPauseSignal?.();
      if (pause?.aborted) continue;
      const ghostId = installedGhostStoragePart(ghost);
      const e = this.entry(ghostId);
      if (e.hookFused) continue;
      context ??= this.resolveMessageHookContext(
        input.sessionId,
        GHOST_ASSISTANT_HOOK_TIMEOUT_MS / 2,
      );

      const verdict = await this.askOne(ghost, e, 'will-assistant-message', {
        sessionId: input.sessionId,
        text: currentText,
      }, context, ownerStamp, ownerScope, pause, sharedGuest);
      if (!this.ownerScopeUsable(ownerScope)) return { action: 'allow' };
      if (verdict?.action === 'rewrite' && typeof verdict.text === 'string') {
        const next = verdict.text.slice(0, GHOST_HOOK_REWRITE_MAX_CHARS).trim();
        if (next.length > 0 && next !== currentText) {
          currentText = next;
          lastRewriteGhost = ghost;
          this.deps.log?.info('ghost hook rewrote assistant message', { ghostId, sessionId: input.sessionId });
        }
      } else if (verdict?.action === 'render' && typeof verdict.html === 'string' && verdict.html.trim().length > 0) {
        renderGhost = ghost;
        renderHtml = verdict.html;
        renderHeight = typeof verdict.height === 'number' ? verdict.height : undefined;
        this.deps.log?.info('ghost hook rendered assistant message', { ghostId, sessionId: input.sessionId });
      }
    }
    if (renderGhost) {
      return {
        action: 'render',
        ghostId: installedGhostStoragePart(renderGhost),
        ghostName: renderGhost.manifest.name,
        html: renderHtml,
        height: renderHeight,
        text: currentText,
      };
    }
    if (lastRewriteGhost) {
      return {
        action: 'rewrite',
        ghostId: installedGhostStoragePart(lastRewriteGhost),
        ghostName: lastRewriteGhost.manifest.name,
        text: currentText,
      };
    }
    return { action: 'allow' };
  }

  async screenControlPoint(
    point: GhostControlPointId,
    data: GhostControlPointData,
    target: RuntimePluginDispatchTarget,
    timeoutMs?: number,
  ): Promise<RuntimePluginControlResult> {
    const ownerScope = this.captureOwnerScope();
    if (!this.ownerScopeUsable(ownerScope)) return { action: 'allow' };
    const spec = GHOST_CONTROL_POINTS[point];
    const runtimePoint = isRuntimePluginPoint(point);
    const toolPoint = point === 'will-tool-call' || point === 'did-tool-result';
    const findTarget = () => runtimePoint && this.deps.findGhostForDelivery
      ? this.deps.findGhostForDelivery(target.pluginId)
      : findInstalledGhostByInstanceId(this.deps.listGhosts(), target.pluginId);
    const ghost = findTarget();
    const failed = (ghostId: string, ghostName: string, why: string): GhostRuntimeControlPointResult => {
      this.deps.onControlPointFailure?.('rejected');
      this.deps.log?.warn('control point unanswered', { ghostId, point, onFailure: target.onFailure, why });
      if (target.onFailure === 'allow') return { action: 'allow' };
      return { action: target.onFailure, ghostId, ghostName, reason: '', failure: true };
    };
    if (!ghost || !ghostControlPointActive(ghost, point)) {
      if (toolPoint) return { action: 'allow' };
      return failed(target.pluginId, ghost?.manifest.name ?? target.pluginId, ghost ? 'inactive' : 'missing');
    }
    const ghostId = installedGhostStoragePart(ghost);
    const pause = this.deps.hookDeliveryPauseSignal?.();
    if (pause?.aborted) return failed(ghostId, ghost.manifest.name, 'profile-held');
    const e = this.entry(ghostId);
    if (e.pointFused && (point === 'will-tool-call' || point === 'did-tool-result')) return { action: 'allow' };
    const controlApproval = ghostInstallApprovalToken(ghost.approval);
    const currentTarget = () => {
      const current = findTarget();
      return this.ownerScopeUsable(ownerScope) && !!current && ghostControlPointActive(current, point)
        && ghostInstallApprovalToken(current.approval) === controlApproval;
    };
    const checked = (result: GhostRuntimeControlPointResult): RuntimePluginControlResult => {
      if (runtimePoint) Object.defineProperty(result, RUNTIME_PLUGIN_RESULT_CURRENT, { value: currentTarget });
      return result;
    };
    const payloadScope = target.payloadScope;
    if (payloadScope && (point !== 'will-model-request' || !('phase' in data)
      || data.phase !== 'payload' || data.route.agentDeviceId
      || (data.route.agentKind === 'acp' ? !data.route.harnessId
        : !(['pi', 'cc', 'codex'] as readonly string[]).includes(data.route.agentKind)))) return { action: 'allow' };
    const newTaskScope = point === 'will-start-task' ? target.newTaskScope : undefined;
    const verdict = e.pointFused ? null : await this.askControlPoint(ghost, e, point, data,
      Math.min(spec.timeoutMs, timeoutMs ?? spec.timeoutMs), ownerScope, pause,
      payloadScope && { ...payloadScope, installationCurrent: currentTarget }, newTaskScope);
    if (!this.ownerScopeUsable(ownerScope)) return { action: 'allow' };
    if (newTaskScope && !newTaskScope.resolutionCurrent()) return failed(ghostId, ghost.manifest.name, 'changed');
    if (toolPoint && !currentTarget()) return { action: 'allow' };
    if (verdict === null) {
      const why = pause?.aborted ? 'profile-held' : e.pointFused ? 'fused' : 'unanswered';
      return failed(ghostId, ghost.manifest.name, why);
    }
    if (runtimePoint && !toolPoint && !currentTarget()) return failed(ghostId, ghost.manifest.name, 'changed');
    if (verdict.action === 'route' && verdict.route && (spec.actions as readonly string[]).includes('route')) {
      if (point === 'will-model-request' && 'phase' in data && data.phase !== 'select') {
        return failed(ghostId, ghost.manifest.name, 'route-after-selection');
      }
      const { fastMode: _fast, ...legacyRoute } = verdict.route;
      this.deps.log?.info('control point routed', { ghostId, point, agentKind: verdict.route.agentKind, model: verdict.route.model });
      return checked({
        action: 'route',
        ghostId,
        ghostName: ghost.manifest.name,
        route: point === 'will-start-task' ? legacyRoute : verdict.route,
        reason: (verdict.reason ?? '').slice(0, BLOCK_REASON_MAX_CHARS),
      });
    }
    if ((point === 'will-tool-call' || point === 'did-tool-result') && verdict.action === 'tool' && verdict.tool) {
      return checked({ action: 'tool', ghostId, ghostName: ghost.manifest.name, tool: verdict.tool });
    }
    if (point === 'will-model-request' && verdict.action === 'transform' && verdict.request
      && 'phase' in data && data.phase === 'payload') {
      return checked({ action: 'transform', ghostId, ghostName: ghost.manifest.name, request: verdict.request, ...(verdict.readbackTool ? { readbackTool: verdict.readbackTool } : {}) });
    }
    if (point === 'will-compose-context' && verdict.action === 'context' && verdict.blocks) {
      return checked({ action: 'context', ghostId, ghostName: ghost.manifest.name, blocks: verdict.blocks });
    }
    if (point === 'will-search-memory' && verdict.action === 'memories' && verdict.entries) {
      return checked({ action: 'memories', ghostId, ghostName: ghost.manifest.name, entries: verdict.entries });
    }
    if ((verdict.action === 'skip' || verdict.action === 'block') &&
        (spec.actions as readonly string[]).includes(verdict.action)) {
      this.deps.log?.info('control point stopped', { ghostId, point, action: verdict.action });
      return checked({
        action: verdict.action,
        ghostId,
        ghostName: ghost.manifest.name,
        reason: (verdict.reason ?? '').slice(0, BLOCK_REASON_MAX_CHARS),
        failure: false,
      });
    }
    if (runtimePoint && verdict.action !== 'allow') return failed(ghostId, ghost.manifest.name, 'invalid-verdict');
    if (verdict.action !== 'allow') this.deps.onControlPointFailure?.('rejected');
    return checked({ action: 'allow' });
  }

  private watchHookDeliveryPause(
    signal: AbortSignal,
    hookId: string,
    resolve: (verdict: HookVerdict | null) => void,
  ): () => void {
    const onPause = () => {
      if (this.removePendingHook(hookId, true)) resolve(null);
    };
    signal.addEventListener('abort', onPause, { once: true });
    if (signal.aborted) onPause();
    return () => signal.removeEventListener('abort', onPause);
  }

  private async askControlPoint(
    ghost: InstalledGhost,
    e: SubEntry,
    point: GhostControlPointId,
    data: GhostControlPointData,
    timeoutMs: number,
    ownerScope: unknown,
    pause?: AbortSignal,
    payloadScope?: PayloadPluginScope & { installationCurrent: () => boolean },
    newTaskScope?: NewTaskPluginScope,
  ): Promise<HookVerdict | null> {
    if (pause?.aborted || newTaskScope?.signal.aborted) return null;
    const ghostId = installedGhostStoragePart(ghost);
    const hookId = this.deps.newHookId?.() ?? randomUUID();
    const deadline = this.deps.now() + timeoutMs;
    const sessionId = typeof data === 'object' && data !== null && 'sessionId' in data && typeof data.sessionId === 'string'
      ? data.sessionId
      : undefined;
    const sharedGuest = sessionId ? isSharedGuestTurnActive(sessionId) : false;
    let resolveVerdict!: (v: HookVerdict | null) => void;
    const verdictPromise = new Promise<HookVerdict | null>((resolve) => {
      resolveVerdict = resolve;
    });
    let delivery: ReturnType<NonNullable<PayloadPluginScope['prepareDelivery']>>;
    this.pendingHooks.set(hookId, {
      ghostId,
      sessionId,
      ...(sharedGuest ? { sharedGuest: true } : {}),
      ownerScope,
      resolve: verdict => {
        if (!payloadScope || verdict?.action !== 'transform') {
          resolveVerdict(verdict);
          return;
        }
        void payloadScope.isConversationCurrent().then(current => {
          if (!current || !payloadScope.isGrantCurrent() || pause?.aborted) {
            resolveVerdict({ action: 'allow' });
            return;
          }
          resolveVerdict({
            ...verdict,
            request: verdict.request && delivery ? delivery.restoreRequest(verdict.request) : verdict.request,
          });
        }).catch(() => resolveVerdict({ action: 'allow' }));
      },
    });
    const stopWatchingPause = pause && this.watchHookDeliveryPause(pause, hookId, resolveVerdict);
    const stopWatchingRequest = newTaskScope && this.watchHookDeliveryPause(newTaskScope.signal, hookId, resolveVerdict);
    const timer = setTimeout(() => {
      const awaitingVerdict = this.removePendingHook(hookId, true);
      if (awaitingVerdict) this.deps.onControlPointFailure?.('timeout');
      if (awaitingVerdict || payloadScope) resolveVerdict(null);
    }, timeoutMs);
    timer.unref?.();
    let deliverFailure: string | null = null;
    let admissionRefusal: { cause: unknown } | undefined;
    void (async () => {
      if (pause?.aborted) return;
      if (!this.deps.isRunning(ghostId)) {
        const waking = this.pendingHooks.get(hookId);
        if (waking) waking.woke = true;
        const wokeBeforeDeadline = await Promise.race([
          this.deps.wake(ghost).then(() => true),
          verdictPromise.then(() => false),
        ]);
        if (!wokeBeforeDeadline) return;
      }
      if (!this.ownerScopeUsable(ownerScope)) {
        this.invalidateOwner(ghostId, e);
        return;
      }
      if (payloadScope) {
        if (!await payloadScope.isConversationCurrent() || !payloadScope.isGrantCurrent()
          || !payloadScope.installationCurrent()) {
          if (this.pendingHooks.delete(hookId)) resolveVerdict({ action: 'allow' });
          return;
        }
        if (!this.pendingHooks.has(hookId)) return;
        delivery = payloadScope.prepareDelivery?.(data, payloadScope.installationCurrent);
      }
      if (!this.pendingHooks.has(hookId)) return;
      if (newTaskScope) {
        try {
          if (!newTaskScope.dispatchCurrent()) {
            this.pendingHooks.delete(hookId);
            resolveVerdict(null);
            return;
          }
        } catch (cause) {
          admissionRefusal = { cause };
          this.pendingHooks.delete(hookId);
          resolveVerdict(null);
          return;
        }
      }
      const livePending = this.pendingHooks.get(hookId);
      if (livePending) livePending.delivered = true;
      const delivered = this.deps.sendToGhost(ghostId, { type: 'event', name: point, hookId, ts: this.deps.now(), deadline, data: delivery?.data ?? data });
      if (delivered === false) throw new Error('ghost pipe send failed');
      if (livePending && this.isGuestHook(livePending) && this.ownerScopeUsable(livePending.ownerScope)) {
        this.deliveredGuestEventRuntimes.set(ghostId, livePending.ownerScope);
      }
    })().catch((err) => {
      if (this.pendingHooks.delete(hookId)) {
        deliverFailure = `deliver: ${err instanceof Error ? err.message : String(err)}`;
        resolveVerdict(null);
      }
    });
    const verdict = await verdictPromise;
    clearTimeout(timer);
    stopWatchingPause?.();
    stopWatchingRequest?.();
    if (admissionRefusal) throw admissionRefusal.cause;
    if (verdict === null) {
      if (!this.ownerScopeUsable(ownerScope) || pause?.aborted || newTaskScope?.signal.aborted
        || newTaskScope?.resolutionCurrent() === false) return null;
      e.pointFails += 1;
      this.deps.log?.warn('ghost control point failed', { ghostId, point, why: deliverFailure ?? 'timeout', fails: e.pointFails });
      if (e.pointFails >= GHOST_HOOK_FUSE_THRESHOLD && !e.pointFused) {
        e.pointFused = true;
        this.deps.log?.warn('ghost control points fused; failures follow user policy', { ghostId });
      }
      if (!deliverFailure && (point === 'will-tool-call' || point === 'did-tool-result')) return { action: 'allow' };
      return null;
    }
    e.pointFails = 0;
    return verdict;
  }

  private async askOne(
    ghost: InstalledGhost,
    e: SubEntry,
    hookName: 'will-user-message' | 'will-assistant-message',
    input: GhostMessageHookData,
    context: MessageHookContext | Promise<MessageHookContext>,
    ownerStamp?: unknown,
    ownerScope?: unknown,
    pause?: AbortSignal,
    inheritedSharedGuest = false,
  ): Promise<HookVerdict | null> {
    if (pause?.aborted) return null;
    const ghostId = installedGhostStoragePart(ghost);
    const hookId = this.deps.newHookId?.() ?? randomUUID();
    const timeoutMs =
      hookName === 'will-assistant-message' ? GHOST_ASSISTANT_HOOK_TIMEOUT_MS : GHOST_HOOK_TIMEOUT_MS;

    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined;
    const sharedGuest = inheritedSharedGuest || (sessionId ? isSharedGuestTurnActive(sessionId) : false);
    const initialOwnerScope = ownerScope ?? this.captureOwnerScope();
    let resolveVerdict!: (v: HookVerdict | null) => void;
    const verdictPromise = new Promise<HookVerdict | null>((resolve) => {
      resolveVerdict = resolve;
    });
    this.pendingHooks.set(hookId, {
      ghostId,
      sessionId,
      ...(sharedGuest ? { sharedGuest: true } : {}),
      ownerScope: initialOwnerScope,
      resolve: resolveVerdict,
    });
    const stopWatchingPause = pause && this.watchHookDeliveryPause(pause, hookId, resolveVerdict);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (this.removePendingHook(hookId, true)) resolveVerdict(null);
      }, timeoutMs);
    };
    armTimeout();

    let deliverFailure: string | null = null;
    void (async () => {
      if (pause?.aborted) return;
      const capturedOwner = ownerScope ?? this.captureOwnerScope();
      if (!this.ownerScopeUsable(capturedOwner)) {
        this.invalidateOwner(ghostId, e);
        return;
      }
      if (!this.deps.isRunning(ghostId)) {
        const waking = this.pendingHooks.get(hookId);
        if (waking) waking.woke = true;
        const wokeBeforeDeadline = await Promise.race([
          this.deps.wake(ghost).then(() => true),
          verdictPromise.then(() => false),
        ]);
        if (!wokeBeforeDeadline) return;
        if (!this.ownerScopeUsable(capturedOwner)) {
          this.invalidateOwner(ghostId, e);
          return;
        }
      }
      if (!this.ownerScopeUsable(capturedOwner)) {
        this.invalidateOwner(ghostId, e);
        return;
      }
      const resolvedContext = context instanceof Promise ? await context : context;
      if (!this.pendingHooks.has(hookId)) return;
      const data: GhostMessageHookData = {
        ...input,
        ...(resolvedContext.model ? { model: resolvedContext.model } : {}),
      };
      const livePending = this.pendingHooks.get(hookId);
      if (livePending) livePending.delivered = true;
      const delivered = this.deps.sendToGhost(ghostId, {
        type: 'event',
        name: hookName,
        hookId,
        ts: this.deps.now(),
        data,
      });
      if (delivered === false) throw new Error('ghost pipe send failed');
      if (livePending && this.isGuestHook(livePending) && this.ownerScopeUsable(livePending.ownerScope)) {
        this.deliveredGuestEventRuntimes.set(ghostId, livePending.ownerScope);
      }
      if (hookName === 'will-assistant-message' && this.pendingHooks.has(hookId)) armTimeout();
    })().catch((err) => {
      if (this.pendingHooks.delete(hookId)) {
        deliverFailure = `deliver: ${err instanceof Error ? err.message : String(err)}`;
        resolveVerdict(null);
      }
    });

    const verdict = await verdictPromise;
    clearTimeout(timer);
    stopWatchingPause?.();
    if (verdict === null) {
      if (!this.ownerScopeUsable(ownerScope) || pause?.aborted) return null;
      this.noteHookFailure(ghost, e, deliverFailure ?? 'timeout', ownerStamp);
      return null;
    }
    e.hookFails = 0;
    return verdict;
  }

  private resolveMessageHookContext(
    sessionId: string,
    timeoutMs: number,
  ): MessageHookContext | Promise<MessageHookContext> {
    try {
      const context = (this.deps.resolveMessageHookContext ?? readMessageHookContext)(sessionId);
      return context instanceof Promise ? boundMessageHookContext(context, timeoutMs) : context;
    } catch {
      return {};
    }
  }

  private noteHookFailure(
    ghost: InstalledGhost,
    e: SubEntry,
    why: string,
    ownerStamp?: unknown,
  ): void {
    e.hookFails += 1;
    this.deps.log?.warn('ghost hook failed (fail-open)', {
      ghostId: installedGhostStoragePart(ghost),
      why,
      fails: e.hookFails,
    });
    if (e.hookFails >= GHOST_HOOK_FUSE_THRESHOLD && !e.hookFused) {
      e.hookFused = true;
      this.deps.log?.warn('ghost hook fused: degraded to observe-only', {
        ghostId: installedGhostStoragePart(ghost),
      });
      this.deps.onHookFused?.(ghost, ownerStamp);
    }
  }

  handleVerdict(ghostId: string, payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const p = payload as Record<string, unknown>;
    if (p.type !== 'event-verdict' || typeof p.hookId !== 'string') return;
    const pending = this.pendingHooks.get(p.hookId);
    if (!pending) return;
    if (pending.ghostId !== ghostId) return;
    if (p.action !== 'allow' && p.action !== 'block' && p.action !== 'rewrite' && p.action !== 'render' && p.action !== 'skip' && p.action !== 'route' && p.action !== 'transform' && p.action !== 'context' && p.action !== 'memories' && p.action !== 'tool') return;
    const route = p.action === 'route' ? parseGhostModelRoute(p.route) : undefined;
    let request: Record<string, unknown> | undefined;
    if (p.action === 'transform' && p.request && typeof p.request === 'object' && !Array.isArray(p.request)) {
      try {
        const json = JSON.stringify(p.request);
        if (json.length <= GHOST_MODEL_REQUEST_MAX_CHARS) request = JSON.parse(json);
      } catch { }
    }
    this.pendingHooks.delete(p.hookId);
    if (this.isGuestHook(pending) && this.ownerScopeUsable(pending.ownerScope)) {
      this.deliveredGuestEventRuntimes.set(ghostId, pending.ownerScope);
    }
    pending.resolve({
      action: p.action,
      ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
      ...(typeof p.text === 'string' ? { text: p.text } : {}),
      ...(typeof p.html === 'string' ? { html: p.html } : {}),
      ...(typeof p.height === 'number' ? { height: p.height } : {}),
      ...(route ? { route } : {}),
      ...(request ? { request } : {}),
      ...(p.action === 'transform' && typeof p.readbackTool === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(p.readbackTool) ? { readbackTool: p.readbackTool } : {}),
      ...(p.action === 'tool' ? { tool: parseToolLifecycleVerdict(p.tool) } : {}),
      ...(p.action === 'context' ? { blocks: parseGhostContextBlocks(p.blocks) } : {}),
      ...(p.action === 'memories' ? { entries: parseGhostMemoryEntries(p.entries) } : {}),
    });
  }

  dropGhost(ghostId: string): void {
    const entry = this.entries.get(ghostId);
    if (entry) {
      entry.buffer.length = 0;
    }
    this.deliveredGuestEventRuntimes.delete(ghostId);
    for (const [hookId, pending] of this.pendingHooks) {
      if (pending.ghostId !== ghostId) continue;
      this.pendingHooks.delete(hookId);
      pending.resolve(null);
    }
    this.entries.delete(ghostId);
  }
}

export function isGhostEligibleSessionRow(row: {
  source: string | null | undefined;
  orcaRole: string | null | undefined;
}): boolean {
  return (row.source === 'desktop' || row.source === 'shared' || row.source === 'plugin') && row.orcaRole == null;
}

export function isGhostSessionSwitchEligibleRow(row: {
  source: string | null | undefined;
  orcaRole: string | null | undefined;
}): boolean {
  return (
    (row.source === 'desktop' || row.source === 'shared' || row.source === 'plugin') &&
    (row.orcaRole == null || row.orcaRole === 'lead')
  );
}

export function isPrPublishFallbackEligibleRow(row: {
  source: string | null | undefined;
  orcaRole: string | null | undefined;
}): boolean {
  return (
    (row.source === 'desktop' || row.source === 'shared' || row.source === 'plugin') &&
    (row.orcaRole == null || row.orcaRole === 'worker' || row.orcaRole === 'lead')
  );
}

export async function resolveGhostPrimarySessionId(
  sessionId: string,
  readSession: (
    sessionId: string,
  ) => Promise<{ orcaRole?: string | null } | null>,
  resolveWorkerLead: (workerSessionId: string) => Promise<string | null>,
): Promise<string | null> {
  try {
    const row = await readSession(sessionId);
    if (!row) return null;
    if (row.orcaRole == null || row.orcaRole === 'lead') return sessionId;
    if (row.orcaRole !== 'worker') return null;

    const leadSessionId = await resolveWorkerLead(sessionId);
    return typeof leadSessionId === 'string' && leadSessionId.length > 0
      ? leadSessionId
      : null;
  } catch {
    return null;
  }
}

export function createGhostSessionFocusTracker(
  notify: (sessionId: string) => void,
): { note(sessionId: string | null): void; current(): string | null } {
  let last: string | null = null;
  return {
    note(sessionId) {
      if (sessionId === last) return;
      last = sessionId;
      if (sessionId) notify(sessionId);
    },
    current() {
      return last;
    },
  };
}

export function createGhostPrimarySessionFocusTracker(
  resolve: (sessionId: string, isCurrent: () => boolean) => Promise<string | null>,
  notify: (
    sessionId: string,
    claim: (deliver?: () => boolean) => Promise<boolean>,
    releaseRaw: (resetPrimary?: boolean) => void,
    isCurrent: () => boolean,
  ) => void | Promise<void>,
): { note(sessionId: string | null, signal?: AbortSignal,
  deferDelivery?: (commit: (signal: AbortSignal) => Promise<boolean>) => void): Promise<void> } {
  let lastRawSessionId: string | null | undefined = null;
  let lastPrimarySessionId: string | null = null;
  let generation = 0;
  let lastSignal: AbortSignal | undefined;

  return {
    async note(sessionId, signal, deferDelivery) {
      if (signal?.aborted || (!deferDelivery && sessionId === lastRawSessionId && !lastSignal?.aborted)) return;
      lastRawSessionId = sessionId;
      lastSignal = signal;
      const currentGeneration = ++generation;

      if (sessionId === null) {
        lastPrimarySessionId = null;
        return;
      }

      const isCurrent = () => currentGeneration === generation && !signal?.aborted;
      await resolve(sessionId, isCurrent)
        .then((primarySessionId) => {
          if (!isCurrent()) return;
          if (primarySessionId === null) {
            lastRawSessionId = undefined;
            return;
          }
          return notify(primarySessionId, async (deliver) => {
            const commit = async (commitSignal?: AbortSignal) => {
              const mayCommit = () => isCurrent() && !commitSignal?.aborted;
              if (!mayCommit()) return false;
              let recheckedPrimarySessionId: string | null;
              try {
                recheckedPrimarySessionId = await resolve(sessionId, mayCommit);
              } catch {
                if (currentGeneration === generation) lastRawSessionId = undefined;
                return false;
              }
              if (recheckedPrimarySessionId !== primarySessionId) {
                if (currentGeneration === generation) lastRawSessionId = undefined;
                return false;
              }
              if (!mayCommit()) return false;
              if (primarySessionId === lastPrimarySessionId) return false;
              if (deliver && !deliver()) return false;
              lastRawSessionId = sessionId;
              lastPrimarySessionId = primarySessionId;
              return true;
            };
            if (!deferDelivery || !deliver || primarySessionId === lastPrimarySessionId) return commit();
            if (!isCurrent()) return false;
            lastRawSessionId = undefined;
            deferDelivery(commit);
            return false;
          }, (resetPrimary = false) => {
            if (!isCurrent()) return;
            lastRawSessionId = undefined;
            if (resetPrimary) lastPrimarySessionId = null;
          }, isCurrent);
        })
        .catch(() => {
          if (currentGeneration === generation) {
            lastRawSessionId = undefined;
          }
        });
    },
  };
}

export interface MinimalAgentEvent {
  type: string;
  data?: unknown;
  source?: string;
  turnContinuationId?: number;
}

export interface TurnEventSink {
  turnStart(data: GhostEventTurnStartData): void;
  turnEnd(data: GhostEventTurnEndData): void;
  subagentUsage?(data: GhostEventSubagentUsageData): void;
}

export function readStatusIsRunning(ev: MinimalAgentEvent): boolean | null {
  if (ev.type !== 'status') return null;
  if (typeof ev.data !== 'object' || ev.data === null) return false;
  return (ev.data as { isRunning?: unknown }).isRunning === true;
}

export function isIndependentChildUsageReceipt(data: unknown): boolean {
  const receipt = data as {
    type?: string;
    isSubagent?: boolean;
    usage?: { settlementId?: unknown };
  } | undefined;
  if (receipt?.type === 'codex/usage_receipt') return receipt.isSubagent === true;
  return receipt?.type === 'pi/request_usage'
    && typeof receipt.usage?.settlementId === 'string'
    && receipt.usage.settlementId.startsWith('pi-subagent:');
}

export class GhostTapPendingQueue<T> {
  private readonly items: T[] = [];
  private droppedCount = 0;

  constructor(
    private readonly cap: number,
    private readonly onFirstOverflow?: () => void,
  ) {}

  get size(): number {
    return this.items.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  push(item: T): void {
    if (this.items.length >= this.cap) {
      this.items.shift();
      this.noteDropped(1);
    }
    this.items.push(item);
  }

  drain(): T[] {
    return this.items.splice(0, this.items.length);
  }

  clear(): void {
    this.items.length = 0;
  }

  private noteDropped(count: number): void {
    const wasEmpty = this.droppedCount === 0;
    this.droppedCount += count;
    if (wasEmpty) this.onFirstOverflow?.();
  }
}

export function ghostActivityId(sessionId: string, upstreamId: string): string {
  return createHash('sha256')
    .update(`${sessionId.length}:${sessionId}:${upstreamId}`)
    .digest('hex')
    .slice(0, 16);
}

export class GhostTurnOriginTracker {
  private kind = 'user';

  noteEvent(ev: MinimalAgentEvent & { turnOrigin?: { kind?: string } }): void {
    if (readStatusIsRunning(ev) === true) this.kind = ev.turnOrigin?.kind ?? 'user';
  }

  acceptsInteraction(route?: { origin?: { kind?: string } }): boolean {
    if (route?.origin?.kind && route.origin.kind !== 'desktop') return false;
    return this.kind === 'user';
  }
}

export type GhostInteractionActivityKind =
  | 'permission'
  | 'plan_review'
  | 'ask_user_question';

export interface ActivityEventSink {
  activity(
    name: GhostActivityEventName,
    data: GhostEventActivityData,
  ): void;
}

function activityTypeOf(kind: GhostInteractionActivityKind): 'approval' | 'user-input' {
  return kind === 'ask_user_question' ? 'user-input' : 'approval';
}

export class GhostActivityTracker {
  private turnActive = false;
  private thinkingBlockId: string | null = null;
  private lastEndedThinkingBlockId: string | null = null;
  private readonly interactionRequestIds: Record<'approval' | 'user-input', Set<string>> = {
    approval: new Set(),
    'user-input': new Set(),
  };

  constructor(private readonly opts: { sessionId: string; sink: ActivityEventSink }) {}

  beginTurn(): void {
    if (this.turnActive) this.finishTurn();
    this.turnActive = true;
    this.lastEndedThinkingBlockId = null;
  }

  handleEvent(ev: MinimalAgentEvent): void {
    if (!this.turnActive) return;
    if (ev.type !== 'thinking' || typeof ev.data !== 'object' || ev.data === null) return;
    const data = ev.data as { stage?: unknown; blockId?: unknown };
    if (typeof data.blockId !== 'string' || data.blockId.length === 0) return;
    if (
      data.stage !== 'start' &&
      data.stage !== 'delta' &&
      data.stage !== 'final' &&
      data.stage !== 'redacted'
    ) return;
    if (data.stage === 'start' || data.stage === 'delta') {
      this.startThinking(data.blockId);
      return;
    }
    if (this.thinkingBlockId !== data.blockId) {
      if (this.lastEndedThinkingBlockId === data.blockId) return;
      this.startThinking(data.blockId);
    }
    this.endThinking(data.blockId);
  }

  startInteraction(kind: GhostInteractionActivityKind, requestId: string): void {
    if (!requestId) return;
    const type = activityTypeOf(kind);
    if (this.interactionRequestIds[type].has(requestId)) return;
    this.interactionRequestIds[type].add(requestId);
    this.emitInteraction(type, 'start', requestId);
  }

  endInteraction(kind: GhostInteractionActivityKind, requestId: string): void {
    const type = activityTypeOf(kind);
    if (!this.interactionRequestIds[type].delete(requestId)) return;
    this.emitInteraction(type, 'end', requestId);
  }

  finishTurn(): void {
    if (!this.turnActive) return;
    if (this.thinkingBlockId) this.endThinking(this.thinkingBlockId);
    this.lastEndedThinkingBlockId = null;
    this.turnActive = false;
  }

  finishAll(): void {
    this.finishTurn();
    this.finishInteraction('approval');
    this.finishInteraction('user-input');
  }

  reset(): void {
    this.turnActive = false;
    this.thinkingBlockId = null;
    this.lastEndedThinkingBlockId = null;
    this.interactionRequestIds.approval.clear();
    this.interactionRequestIds['user-input'].clear();
  }

  private startThinking(blockId: string): void {
    if (this.thinkingBlockId === blockId) return;
    if (this.thinkingBlockId) this.endThinking(this.thinkingBlockId);
    this.thinkingBlockId = blockId;
    this.lastEndedThinkingBlockId = null;
    this.opts.sink.activity('did-thinking-start', this.thinkingData(blockId));
  }

  private endThinking(blockId: string): void {
    if (this.thinkingBlockId !== blockId) return;
    this.opts.sink.activity('did-thinking-end', this.thinkingData(blockId));
    this.thinkingBlockId = null;
    this.lastEndedThinkingBlockId = blockId;
  }

  private finishInteraction(type: 'approval' | 'user-input'): void {
    const ids = this.interactionRequestIds[type];
    if (ids.size === 0) return;
    const pending = [...ids];
    ids.clear();
    for (const requestId of pending) this.emitInteraction(type, 'end', requestId);
  }

  private thinkingData(blockId: string): GhostEventThinkingData {
    return {
      sessionId: this.opts.sessionId,
      blockId: ghostActivityId(this.opts.sessionId, blockId),
    };
  }

  private emitInteraction(
    type: 'approval' | 'user-input',
    edge: 'start' | 'end',
    requestId: string,
  ): void {
    const data: GhostEventInteractionActivityData = {
      sessionId: this.opts.sessionId,
      requestId: ghostActivityId(this.opts.sessionId, requestId),
    };
    if (type === 'approval') {
      this.opts.sink.activity(edge === 'start' ? 'did-approval-start' : 'did-approval-end', data);
    } else {
      this.opts.sink.activity(edge === 'start' ? 'did-user-input-start' : 'did-user-input-end', data);
    }
  }
}

const USAGE_REQUEST_KEYS = ['segments', 'usageSegments', 'usageParts'] as const;

const usageSalt = randomUUID();

function projectUsageOrigin(rec: Record<string, unknown>, base?: GhostEventTurnStartData) {
  if (!base) return;
  const child = (rec as { [MODEL_SUBAGENT_USAGE]?: SubagentUsageOrigin })[MODEL_SUBAGENT_USAGE];
  if (child?.childId && typeof rec.id === 'string' && rec.id) {
    const key = [usageSalt, base.sessionId, base.agent, child.childId];
    const hash = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    return {
      agentRole: 'subagent' as const,
      subagentId: hash(key),
      usageId: hash([...key, rec.id]),
      ...(child.includedInTurnTotal !== undefined ? { includedInTurnTotal: child.includedInTurnTotal } : {}),
    };
  }
  if (MODEL_REQUEST_USAGE in rec || MODEL_REQUEST_SOURCE in rec) {
    return { agentRole: 'main' as const, includedInTurnTotal: true };
  }
}

function projectUsageSegmentRow(rec: Record<string, unknown>, base?: GhostEventTurnStartData): GhostTurnUsageSegment {
  const num = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const value = rec[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return undefined;
  };
  const nested =
    typeof rec.usage === 'object' && rec.usage !== null && !Array.isArray(rec.usage)
      ? (rec.usage as Record<string, unknown>)
      : undefined;
  const nestedNum = (...keys: string[]): number | undefined => {
    if (!nested) return undefined;
    for (const key of keys) {
      const value = nested[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return undefined;
  };
  const str = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = rec[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return undefined;
  };
  const bool = (...keys: string[]): boolean | undefined => {
    for (const key of keys) {
      const value = rec[key];
      if (typeof value === 'boolean') return value;
    }
    return undefined;
  };
  const inputTokens =
    num('inputTokens', 'input_tokens', 'promptTokens') ??
    nestedNum('inputTokens', 'input_tokens', 'promptTokens');
  const outputTokens =
    num('outputTokens', 'output_tokens', 'completionTokens') ??
    nestedNum('outputTokens', 'output_tokens', 'completionTokens');
  const cacheReadTokens =
    num('cacheReadTokens', 'cache_read_input_tokens', 'cachedInputTokens', 'cachedTokens') ??
    nestedNum(
      'cacheReadTokens',
      'cache_read_input_tokens',
      'cachedInputTokens',
      'cachedTokens',
    );
  const cacheCreationTokens =
    num('cacheCreationTokens', 'cacheCreateTokens', 'cache_creation_input_tokens') ??
    nestedNum('cacheCreationTokens', 'cacheCreateTokens', 'cache_creation_input_tokens');
  const cacheCreate1hTokens =
    num('cacheCreate1hTokens') ?? nestedNum('cacheCreate1hTokens');
  const reasoningTokens =
    num('reasoningTokens', 'reasoning_tokens') ?? nestedNum('reasoningTokens', 'reasoning_tokens');
  const model = str('model', 'usageModel');
  const modelConfirmed = bool('modelConfirmed');
  const complete = bool('complete');
  const requestBoundaryUnknown = bool('requestBoundaryUnknown');
  const identity = (rec as { [MODEL_REQUEST_USAGE]?: ModelRequestIdentity })[MODEL_REQUEST_USAGE];
  return {
    ...projectUsageOrigin(rec, base),
    ...(identity && !requestBoundaryUnknown
      ? { requestId: identity.requestId, requestStartedAt: identity.requestStartedAt }
      : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(cacheCreate1hTokens !== undefined ? { cacheCreate1hTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(modelConfirmed !== undefined ? { modelConfirmed } : {}),
    ...(complete !== undefined ? { complete } : {}),
    ...(requestBoundaryUnknown !== undefined ? { requestBoundaryUnknown } : {}),
  };
}

function normalizeUsageRequests(u: Record<string, unknown>, turn?: ModelRequestUsageTurn, base?: GhostEventTurnStartData) {
  let rows: unknown[] | undefined;
  for (const key of USAGE_REQUEST_KEYS) {
    const candidate = u[key];
    if (Array.isArray(candidate) && candidate.length > 0) {
      rows = candidate;
      break;
    }
  }
  if (!rows) return undefined;
  const hasInputSignal = (rec: Record<string, unknown>): boolean => {
    const finiteNumber = (key: string): boolean =>
      typeof rec[key] === 'number' && Number.isFinite(rec[key]);
    if (
      finiteNumber('inputTokens') ||
      finiteNumber('input_tokens') ||
      finiteNumber('promptTokens')
    ) {
      return true;
    }
    const nested = rec.usage;
    if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) return false;
    const inner = nested as Record<string, unknown>;
    return (
      (typeof inner.inputTokens === 'number' && Number.isFinite(inner.inputTokens)) ||
      (typeof inner.input_tokens === 'number' && Number.isFinite(inner.input_tokens)) ||
      (typeof inner.promptTokens === 'number' && Number.isFinite(inner.promptTokens))
    );
  };
  const cleaned: GhostTurnUsageSegment[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    if (!hasInputSignal(rec)) continue;
    const projected = projectUsageSegmentRow(rec, base);
    turn?.project(rec, projected);
    cleaned.push(projected);
  }
  return { requests: cleaned.length ? cleaned : undefined, dropped: cleaned.length !== rows.length };
}

export function normalizeTurnUsage(raw: unknown, turn?: ModelRequestUsageTurn, base?: GhostEventTurnStartData): GhostEventTurnEndData['usage'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const data = raw as Record<string, unknown>;
  const usageObj =
    typeof data.usage === 'object' && data.usage !== null && !Array.isArray(data.usage)
      ? (data.usage as Record<string, unknown>)
      : undefined;
  const u = { ...(usageObj ?? {}), ...data };
  const pick = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = u[k];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return undefined;
  };
  const inputTokens = pick('inputTokens', 'input_tokens', 'promptTokens');
  const outputTokens = pick('outputTokens', 'output_tokens', 'completionTokens');
  const cacheReadTokens = pick(
    'cacheReadTokens',
    'cache_read_input_tokens',
    'cachedInputTokens',
    'cachedTokens',
  );
  const cacheCreationTokens = pick('cacheCreationTokens', 'cacheCreateTokens', 'cache_creation_input_tokens');
  const segments = normalizeUsageRequests(u, turn, base);
  const requests = segments?.requests;
  const usage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(requests !== undefined ? { requests } : {}),
  };
  if (!Object.keys(usage).length) return undefined;
  return u.segmentsComplete === false || u.usageSegmentsComplete === false || segments?.dropped
    ? { ...usage, segmentsComplete: false }
    : usage;
}

function mergeTurnUsage(
  left: GhostEventTurnEndData['usage'],
  right: GhostEventTurnEndData['usage'],
): GhostEventTurnEndData['usage'] {
  const compact = (
    usage: GhostEventTurnEndData['usage'],
  ): GhostEventTurnEndData['usage'] => {
    if (!usage) return undefined;
    const entries = Object.entries(usage).filter(([key, value]) => {
      if (key === 'segmentsComplete') return value === false;
      return Array.isArray(value) ? value.length > 0 : typeof value === 'number' && value > 0;
    });
    return entries.length > 0
      ? (Object.fromEntries(entries) as NonNullable<GhostEventTurnEndData['usage']>)
      : undefined;
  };
  left = compact(left);
  right = compact(right);
  if (!left) return right;
  if (!right) return left;
  const requests: NonNullable<GhostEventTurnEndData['usage']>['requests'] = [
    ...(left.requests ?? []),
    ...(right.requests ?? []),
  ];
  const merged = {
    inputTokens: (left.inputTokens ?? 0) + (right.inputTokens ?? 0),
    outputTokens: (left.outputTokens ?? 0) + (right.outputTokens ?? 0),
    cacheReadTokens: (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0),
    cacheCreationTokens:
      (left.cacheCreationTokens ?? 0) + (right.cacheCreationTokens ?? 0),
  };
  const positive = Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value > 0),
  ) as NonNullable<GhostEventTurnEndData['usage']>;
  if (left.segmentsComplete === false || right.segmentsComplete === false
    || (requests.length > 0 && (!left.requests?.length || !right.requests?.length))) {
    positive.segmentsComplete = false;
  }
  return requests.length > 0 ? { ...positive, requests } : positive;
}

const TURN_END_GRACE_MS = 500;

export class GhostTurnTranslator {
  private state: 'idle' | 'running' | 'closing' = 'idle';
  private startedAt = 0;
  private endedAt = 0;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private continuationUsage: GhostEventTurnEndData['usage'];
  private pendingEndReason: GhostEventTurnEndData['endReason'] | null = null;
  private pendingUsage: GhostEventTurnEndData['usage'];
  private startedAgent: string | null = null;
  private modelRequests?: ModelRequestUsageTurn;
  private readonly seenChildUsage = new Set<string>();
  private readonly pendingChildUsage: GhostEventSubagentUsageData[] = [];

  constructor(
    private readonly opts: {
      sessionId: string;
      agent: string;
      model?: string;
      now(): number;
      sink: TurnEventSink;
      graceMs?: number;
      trackModelRequests?: boolean;
    },
  ) {}

  handleEvent(ev: MinimalAgentEvent): void {
    const { sessionId, agent, model, now, sink } = this.opts;
    const base: GhostEventTurnStartData = {
      sessionId,
      agent: ev.source ?? agent,
      ...(model !== undefined ? { model } : {}),
    };

    if (ev.type === 'account_usage') {
      if (sink.subagentUsage) this.handleChildUsage(base, ev.data);
      return;
    }

    if (isTurnContinuationBoundaryEvent(ev)) {
      if (this.state !== 'idle' && ev.type === 'done') {
        const usage = normalizeTurnUsage(ev.data, this.modelRequests, base);
        this.continuationUsage = mergeTurnUsage(this.continuationUsage, usage);
      }
      return;
    }

    if (ev.type === 'status') {
      const isRunning = readStatusIsRunning(ev) === true;
      if (isRunning) {
        if (this.state === 'closing')
          this.finish(
            base,
            this.pendingEndReason ?? 'interrupted',
            mergeTurnUsage(this.continuationUsage, this.pendingUsage),
          );
        if (this.state === 'idle') {
          this.state = 'running';
          this.startedAt = now();
          this.startedAgent = base.agent;
          if (this.opts.trackModelRequests !== false && (base.agent === 'claude-code' || base.agent === 'codex')) {
            this.modelRequests = new ModelRequestUsageTurn(sessionId);
          }
          this.continuationUsage = undefined;
          sink.turnStart(base);
        }
      } else if (this.state === 'running') {
        this.state = 'closing';
        this.endedAt = now();
        this.graceTimer = setTimeout(() => {
          this.graceTimer = null;
          if (this.state === 'closing') this.finish(base, 'interrupted', this.continuationUsage);
        }, this.opts.graceMs ?? TURN_END_GRACE_MS);
      }
      return;
    }

    if (this.state === 'idle') return;
    if (ev.type === 'done' || ev.type === 'error') {
      const data =
        typeof ev.data === 'object' && ev.data !== null
          ? ev.data as { isTerminal?: unknown; usage?: unknown }
          : undefined;
      if (ev.type === 'error' && data?.isTerminal === false) return;
      const usage = normalizeTurnUsage(data, this.modelRequests, base);
      if (ev.type === 'error') {
        this.startDeferredEnd(base, 'error', usage);
        return;
      }
      if (this.state === 'closing' && (this.pendingEndReason !== null || this.pendingUsage)) {
        this.finish(
          base,
          this.pendingEndReason ?? 'completed',
          mergeTurnUsage(this.continuationUsage, usage ?? this.pendingUsage),
        );
        return;
      }
      this.finish(base, 'completed', mergeTurnUsage(this.continuationUsage, usage));
    }
  }

  dispose(): void {
    this.clearGraceTimer();
    if (this.state === 'idle') return;
    const { sessionId, agent, model } = this.opts;
    this.finish(
      {
        sessionId,
        agent: this.startedAgent ?? agent,
        ...(model !== undefined ? { model } : {}),
      },
      this.pendingEndReason ?? 'interrupted',
      mergeTurnUsage(this.continuationUsage, this.pendingUsage),
    );
  }

  private handleChildUsage(base: GhostEventTurnStartData, data: unknown) {
    const receipt = data as {
      type?: string;
      isSubagent?: boolean;
      usage?: { settlementId?: unknown; segments?: unknown };
    } | undefined;
    const codex = base.agent === 'codex' && receipt?.type === 'codex/usage_receipt' && receipt.isSubagent === true;
    const settlementId = receipt?.usage?.settlementId;
    const pi = base.agent === 'pi' && receipt?.type === 'pi/request_usage'
      && typeof settlementId === 'string' && settlementId.startsWith('pi-subagent:');
    const segments = receipt?.usage?.segments;
    if ((!codex && !pi) || !Array.isArray(segments)) return;
    const requests: GhostTurnUsageSegment[] = [];
    let pending = false;
    for (const segment of segments) {
      if (!segment || typeof segment !== 'object' || !segment[MODEL_SUBAGENT_USAGE]) continue;
      const row = projectUsageSegmentRow(segment, base);
      if (row.includedInTurnTotal !== false || !row.usageId || row.inputTokens === undefined) continue;
      if (this.seenChildUsage.has(row.usageId)) continue;
      this.seenChildUsage.add(row.usageId);
      if (this.seenChildUsage.size > 4096) this.seenChildUsage.delete(this.seenChildUsage.values().next().value!);
      if (codex && this.modelRequests?.project(segment, row)) pending = true;
      requests.push(row);
    }
    if (!requests.length) return;
    const event = { sessionId: base.sessionId, agent: base.agent, requests };
    if (pending) this.pendingChildUsage.push(event);
    else this.opts.sink.subagentUsage?.(event);
  }

  private clearGraceTimer(): void {
    if (!this.graceTimer) return;
    clearTimeout(this.graceTimer);
    this.graceTimer = null;
  }

  private startDeferredEnd(
    base: GhostEventTurnStartData,
    endReason: 'error',
    usage: GhostEventTurnEndData['usage'],
  ): void {
    this.clearGraceTimer();
    this.state = 'closing';
    this.endedAt = this.opts.now();
    this.pendingEndReason = endReason;
    this.pendingUsage = usage;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this.state === 'closing') {
        this.finish(
          base,
          this.pendingEndReason ?? 'error',
          mergeTurnUsage(this.continuationUsage, this.pendingUsage),
        );
      }
    }, this.opts.graceMs ?? TURN_END_GRACE_MS);
  }

  private finish(
    base: GhostEventTurnStartData,
    endReason: GhostEventTurnEndData['endReason'],
    usage: GhostEventTurnEndData['usage'],
  ): void {
    this.clearGraceTimer();
    const endAt = this.state === 'closing' ? this.endedAt : this.opts.now();
    this.state = 'idle';
    this.startedAgent = null;
    this.modelRequests?.close();
    this.modelRequests = undefined;
    for (const event of this.pendingChildUsage.splice(0)) this.opts.sink.subagentUsage?.(event);
    this.continuationUsage = undefined;
    this.pendingUsage = undefined;
    this.pendingEndReason = null;
    this.opts.sink.turnEnd({
      ...base,
      turnStartedAt: this.startedAt,
      durationMs: Math.max(0, endAt - this.startedAt),
      endReason,
      ...(usage !== undefined ? { usage } : {}),
    });
  }
}
